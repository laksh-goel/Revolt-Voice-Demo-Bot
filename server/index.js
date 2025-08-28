require("dotenv").config();
const express = require("express");
const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
// Try different models in order of preference
const AVAILABLE_MODELS = [
  "models/gemini-2.5-flash-preview-native-audio-dialog",
  "models/gemini-live-2.5-flash-preview", 
  "models/gemini-2.0-flash-live-001",
  "models/gemini-2.5-flash-exp-native-audio-thinking-dialog",
  "gemini-2.5-flash-preview-native-audio-dialog",
  "gemini-live-2.5-flash-preview",
  "gemini-2.0-flash-live-001",
  "gemini-2.5-flash-exp-native-audio-thinking-dialog"
];

const GEMINI_MODEL = process.env.GEMINI_MODEL || AVAILABLE_MODELS[0];

if (!GEMINI_API_KEY) {
  console.error("ERROR: GEMINI_API_KEY not set in .env");
  process.exit(1);
}

const GEMINI_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const app = express();
app.use(express.static("public"));

const server = http.createServer(app);
const wss = new WebSocket.Server({
  server,
  path: "/ws",
  perMessageDeflate: false,
});

// Function to list available models
async function listAvailableModels() {
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_API_KEY}`
    );
    const data = await response.json();
    console.log("Available models:");
    data.models?.forEach(model => {
      console.log(`- ${model.name} (${model.displayName})`);
      if (model.supportedGenerationMethods?.includes('generateContent')) {
        console.log(`  Supports: ${model.supportedGenerationMethods.join(', ')}`);
      }
    });
    return data.models || [];
  } catch (err) {
    console.error("Error fetching models:", err.message);
    return [];
  }
}

// Function to find a working model
function findWorkingModel(availableModels) {
  const liveApiModels = availableModels.filter(model => 
    model.name.includes('live') || 
    model.name.includes('native-audio') ||
    model.supportedGenerationMethods?.includes('bidiGenerateContent')
  );
  
  console.log("Live API compatible models found:", liveApiModels.map(m => m.name));
  
  // Try to find a match with our preferred models
  for (const preferredModel of AVAILABLE_MODELS) {
    const cleanPreferred = preferredModel.replace('models/', '');
    const found = liveApiModels.find(model => 
      model.name.includes(cleanPreferred) || 
      model.name.endsWith(cleanPreferred)
    );
    if (found) {
      console.log(`Using model: ${found.name}`);
      return found.name.replace('models/', '');
    }
  }
  
  // If no match found, return the first live model if any
  if (liveApiModels.length > 0) {
    const modelName = liveApiModels[0].name.replace('models/', '');
    console.log(`Using fallback model: ${modelName}`);
    return modelName;
  }
  
  return null;
}

// Initialize and find working model
let WORKING_MODEL = null;

async function initializeApp() {
  console.log("Checking available models...");
  const availableModels = await listAvailableModels();
  
  if (process.env.GEMINI_MODEL) {
    WORKING_MODEL = process.env.GEMINI_MODEL;
    console.log(`Using specified model from .env: ${WORKING_MODEL}`);
  } else {
    WORKING_MODEL = findWorkingModel(availableModels);
    if (!WORKING_MODEL) {
      console.error("No Live API compatible models found. Available models:");
      availableModels.forEach(model => console.log(`- ${model.name}`));
      console.error("\nPlease check:");
      console.error("1. Your API key has access to Live API models");
      console.error("2. You're in a supported region");
      console.error("3. Live API access is enabled for your account");
      process.exit(1);
    }
  }
}

// per-client Gemini WS
function createGeminiWs(clientWs) {
  const geminiWs = new WebSocket(GEMINI_WS_URL, {
    perMessageDeflate: false,
    headers: { "x-goog-api-key": GEMINI_API_KEY },
  });

  geminiWs.on("open", () => {
    console.log("Connected to Gemini Live API");

    // Setup message - try different configurations
    const setupMsg = {
      setup: {
        model: WORKING_MODEL,
        generationConfig: { 
          responseModalities: ["AUDIO", "TEXT"]
        },
        systemInstruction: {
          parts: [{ text: 'You are "Rev Assistant" for Revolt Motors. You are helpful, friendly, and knowledgeable about electric motorcycles and sustainable transportation. Provide concise, helpful responses.' }],
        },
      },
    };
    
    console.log(`Sending setup with model: ${WORKING_MODEL}`);
    geminiWs.send(JSON.stringify(setupMsg));
  });

  geminiWs.on("message", (msg, isBinary) => {
    try {
      if (isBinary) {
        clientWs.send(msg, { binary: true });
      } else {
        const parsed = JSON.parse(msg.toString());
        console.log("Received from Gemini:", JSON.stringify(parsed, null, 2));
        clientWs.send(JSON.stringify({ type: "gemini", payload: parsed }));
      }
    } catch (err) {
      console.error("Gemini parse error:", err);
    }
  });

  geminiWs.on("error", (err) => {
    console.error("Gemini WS error:", err);
  });

  geminiWs.on("close", (code, reason) => {
    console.log("Gemini WS closed", code, reason && reason.toString());
    if (code === 1008) {
      console.error("\n🚨 MODEL ERROR - Suggestions:");
      console.error("1. Try a different model in your .env file:");
      console.error("   GEMINI_MODEL=gemini-2.5-flash-preview-native-audio-dialog");
      console.error("2. Check if Live API is available in your region");
      console.error("3. Verify your API key has Live API access");
    }
  });

  return geminiWs;
}

wss.on("connection", (clientWs) => {
  console.log("Client connected");
  clientWs._socket?.setNoDelay(true);

  clientWs.clientState = { geminiWs: null };
  clientWs.clientState.geminiWs = createGeminiWs(clientWs);

  clientWs.on("message", (msg, isBinary) => {
    const geminiWs = clientWs.clientState.geminiWs;
    if (!geminiWs || geminiWs.readyState !== WebSocket.OPEN) return;

    let payload;

    if (isBinary) {
      // Handle binary audio data - send as base64 with proper format
      try {
        const b64 = Buffer.from(msg).toString("base64");
        payload = JSON.stringify({ 
          realtimeInput: { 
            mediaChunks: [{
              mimeType: "audio/pcm;rate=16000",
              data: b64
            }]
          } 
        });
        console.log(`Sending audio chunk: ${msg.byteLength} bytes`);
      } catch (err) {
        console.error("Error processing binary audio:", err);
        return;
      }
    } else {
      let data;
      try {
        data = JSON.parse(msg.toString());
      } catch {
        console.warn("Failed to parse message:", msg.toString().substring(0, 100));
        return;
      }

      if (data) {
        if (data.type === "text") {
          payload = JSON.stringify({
            clientContent: {
              turns: [{ content: [{ text: data.text }] }],
              turnComplete: true,
            },
          });
        } else if (data.type === "activityEnd") {
          payload = JSON.stringify({ 
            realtimeInput: { 
              activityEnd: {} 
            } 
          });
          console.log("Sending activity end signal");
        } else if (data.type === "cancel") {
          payload = JSON.stringify({
            clientContent: { 
              turns: [], 
              turnComplete: true 
            },
          });
          console.log("Sending cancel signal");
        }
      }
    }

    if (payload) {
      try {
        geminiWs.send(payload);
      } catch (err) {
        console.error("Error sending to Gemini:", err);
      }
    }
  });

  clientWs.on("close", () => {
    console.log("Client disconnected");
    try {
      clientWs.clientState.geminiWs.close();
    } catch {}
  });

  clientWs.on("error", (err) => {
    console.error("Client WS error:", err);
  });
});

// Initialize the app and start server
initializeApp().then(() => {
  server.listen(PORT, () => {
    console.log(`Server listening on http://localhost:${PORT}`);
    console.log(`Using model: ${WORKING_MODEL}`);
  });
}).catch(err => {
  console.error("Failed to initialize:", err);
  process.exit(1);
});