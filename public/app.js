let currentTurnId = null;
const pendingTurns = {};

const talkBtn = document.getElementById("talk");
const cancelBtn = document.getElementById("cancel");
const statusEl = document.getElementById("status");
const transcriptEl = document.getElementById("transcript");

let ws = null;
let audioContext = null;
let recorderNode = null;
let playerNode = null;
let mediaStream = null;
let sourceNode = null;

const TARGET_RATE = 16000;
const FRAME_MS = 20;

function logEvent(text) {
  const d = document.createElement("div");
  d.className = "bubble";
  d.textContent = text;
  transcriptEl.appendChild(d);
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

function getWsUrl() {
  const loc = window.location;
  return `${loc.protocol === "https:" ? "wss:" : "ws:"}//${loc.host}/ws`;
}

async function ensureWs() {
  if (ws && ws.readyState === WebSocket.OPEN) return;
  ws = new WebSocket(getWsUrl());
  ws.binaryType = "arraybuffer";

  ws.onopen = () => {
    statusEl.textContent = "Connected";
    logEvent("WebSocket connected");
  };
  
  ws.onclose = () => {
    statusEl.textContent = "Disconnected";
    logEvent("WebSocket closed");
  };
  
  ws.onerror = (e) => {
    statusEl.textContent = "Connection error";
    logEvent("WebSocket error: " + e.type);
    console.error("WebSocket error:", e);
  };
  
  ws.onmessage = onWsMessage;

  await new Promise((res, rej) => {
    const timeout = setTimeout(() => rej(new Error("Connection timeout")), 10000);
    ws.addEventListener("open", () => {
      clearTimeout(timeout);
      res();
    }, { once: true });
    ws.addEventListener("error", () => {
      clearTimeout(timeout);
      rej(new Error("Connection failed"));
    }, { once: true });
  });
}

async function initAudio() {
  if (audioContext) return;
  
  audioContext = new (window.AudioContext || window.webkitAudioContext)({
    sampleRate: 48000 // Use default sample rate, we'll resample
  });
  
  try {
    await audioContext.audioWorklet.addModule("/recorder-processor.js");
    await audioContext.audioWorklet.addModule("/player-processor.js");

    playerNode = new AudioWorkletNode(audioContext, "player-processor", {
      processorOptions: { outputSampleRate: 24000 }, // Gemini outputs 24kHz
    });
    playerNode.connect(audioContext.destination);
    
    logEvent("Audio system initialized");
  } catch (err) {
    console.error("Audio worklet error:", err);
    logEvent("Audio initialization failed: " + err.message);
    throw err;
  }
}

function resampleTo16kHz(audioData, originalSampleRate) {
  if (originalSampleRate === TARGET_RATE) return audioData;
  
  const ratio = originalSampleRate / TARGET_RATE;
  const newLength = Math.round(audioData.length / ratio);
  const result = new Float32Array(newLength);
  
  for (let i = 0; i < newLength; i++) {
    const srcIndex = i * ratio;
    const srcIndexFloor = Math.floor(srcIndex);
    const srcIndexCeil = Math.min(srcIndexFloor + 1, audioData.length - 1);
    const fraction = srcIndex - srcIndexFloor;
    
    result[i] = audioData[srcIndexFloor] * (1 - fraction) + audioData[srcIndexCeil] * fraction;
  }
  
  return result;
}

function float32To16BitPCM(float32Array) {
  const buffer = new ArrayBuffer(float32Array.length * 2);
  const view = new DataView(buffer);
  let offset = 0;
  
  for (let i = 0; i < float32Array.length; i++, offset += 2) {
    let s = Math.max(-1, Math.min(1, float32Array[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  
  return buffer;
}

async function startRecording() {
  try {
    await ensureWs();
    await initAudio();

    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        sampleRate: TARGET_RATE
      },
    });
    
    await audioContext.resume();

    sourceNode = audioContext.createMediaStreamSource(mediaStream);
    recorderNode = new AudioWorkletNode(audioContext, "recorder-processor", {
      processorOptions: { 
        targetSampleRate: TARGET_RATE, 
        frameMs: FRAME_MS 
      },
    });

    recorderNode.port.onmessage = (evt) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          // Get audio data from the worklet
          const audioData = evt.data.audioData || evt.data;
          const sampleRate = evt.data.sampleRate || TARGET_RATE;
          
          // Ensure we have Float32Array
          const float32Data = new Float32Array(audioData);
          
          // Convert to PCM16 format expected by Gemini
          const pcmBuffer = float32To16BitPCM(float32Data);
          
          // Send as binary data
          ws.send(pcmBuffer);
          
        } catch (err) {
          console.error("Audio processing error:", err);
        }
      }
    };

    sourceNode.connect(recorderNode);

    currentTurnId = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    statusEl.textContent = "🎤 Recording...";
    logEvent(`Started recording (Turn ID: ${currentTurnId})`);
    
  } catch (err) {
    console.error("Recording error:", err);
    statusEl.textContent = "❌ Microphone error";
    logEvent("Microphone error: " + (err.message || err));
    throw err;
  }
}

function stopRecording() {
  try {
    // Send activity end signal
    if (ws && ws.readyState === WebSocket.OPEN && currentTurnId) {
      const t0 = Date.now();
      ws.send(JSON.stringify({ type: "activityEnd", turnId: currentTurnId, timestamp: t0 }));
      pendingTurns[currentTurnId] = { t0, receivedFirst: false };
      logEvent("Sent activity end signal");
    }

    // Clean up media stream
    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => {
        track.stop();
        logEvent(`Stopped ${track.kind} track`);
      });
      mediaStream = null;
    }

    // Clean up audio nodes
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch (e) {
        console.warn("Source node disconnect error:", e);
      }
      sourceNode = null;
    }
    
    if (recorderNode) {
      try {
        recorderNode.port.postMessage({ type: "stop" });
        recorderNode.disconnect();
      } catch (e) {
        console.warn("Recorder node cleanup error:", e);
      }
      recorderNode = null;
    }

    statusEl.textContent = "⏸️ Processing...";
    logEvent("Stopped recording, waiting for response...");
    
  } catch (err) {
    console.error("Stop recording error:", err);
    statusEl.textContent = "❌ Error";
  } finally {
    currentTurnId = null;
  }
}

function sendCancel() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "cancel", timestamp: Date.now() }));
    if (playerNode) {
      playerNode.port.postMessage({ type: "clear" });
    }
    statusEl.textContent = "❌ Cancelled";
    logEvent("🚫 Cancelled current interaction");
  }
}

function onWsMessage(evt) {
  try {
    if (typeof evt.data === "string") {
      let parsed;
      try {
        parsed = JSON.parse(evt.data);
      } catch (parseError) {
        console.warn("Failed to parse message:", evt.data);
        return;
      }

      // Handle different message types from Gemini Live API
      if (parsed.type === "gemini" && parsed.payload) {
        const payload = parsed.payload;
        
        // Handle setup complete
        if (payload.setupComplete) {
          logEvent("✅ Gemini Live API setup complete");
          statusEl.textContent = "Ready";
        }
        
        // Handle server content (text responses)
        if (payload.serverContent) {
          if (payload.serverContent.modelTurn) {
            const turn = payload.serverContent.modelTurn;
            if (turn.parts) {
              turn.parts.forEach(part => {
                if (part.text) {
                  logEvent("🤖 Assistant: " + part.text);
                }
              });
            }
          }
          
          // Check if turn is complete
          if (payload.serverContent.turnComplete) {
            statusEl.textContent = "✅ Response complete";
            logEvent("Turn completed");
          }
        }
        
        // Handle interruptions
        if (payload.serverContent && payload.serverContent.interrupted) {
          if (playerNode) {
            playerNode.port.postMessage({ type: "clear" });
          }
          logEvent("🚫 Assistant was interrupted");
          statusEl.textContent = "Interrupted";
        }
        
        // Handle tool calls if any
        if (payload.toolCall) {
          logEvent("🔧 Tool call: " + JSON.stringify(payload.toolCall));
        }
      }
      
      return;
    }

    // Handle binary audio data
    if (evt.data instanceof ArrayBuffer && playerNode) {
      try {
        // Convert 24kHz audio from Gemini to playback format
        const audioBuffer = evt.data.slice(); // Clone the buffer
        playerNode.port.postMessage({ 
          type: "audio", 
          audio: audioBuffer,
          sampleRate: 24000 
        }, [audioBuffer]);
        
        statusEl.textContent = "🔊 Playing response";
        
      } catch (audioError) {
        console.error("Audio playback error:", audioError);
        // Fallback without transferable
        playerNode.port.postMessage({ 
          type: "audio", 
          audio: evt.data,
          sampleRate: 24000 
        });
      }
    }
    
  } catch (err) {
    console.error("Message handling error:", err);
    logEvent("Message handling error: " + err.message);
  }
}

// UI event handlers
let isRecording = false;
let pointerDown = false;

talkBtn.addEventListener("pointerdown", async (e) => {
  e.preventDefault();
  
  if (pointerDown || isRecording) return;
  pointerDown = true;
  isRecording = true;

  // Cancel any ongoing playback
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "cancel" }));
    if (playerNode) {
      playerNode.port.postMessage({ type: "clear" });
    }
    logEvent("🛑 Cancelled previous interaction");
  }

  try {
    await startRecording();
    talkBtn.style.background = "#dc2626"; // Red while recording
    talkBtn.textContent = "🔴 Recording... Release to stop";
  } catch (err) {
    isRecording = false;
    pointerDown = false;
    talkBtn.style.background = "#0b74de";
    talkBtn.textContent = "🎤 Hold to Talk";
  }
});

// Handle all pointer end events
["pointerup", "pointercancel", "pointerleave", "pointerout"].forEach((eventType) => {
  talkBtn.addEventListener(eventType, (e) => {
    if (!pointerDown) return;
    
    e.preventDefault();
    pointerDown = false;
    isRecording = false;
    
    stopRecording();
    
    // Reset button appearance
    talkBtn.style.background = "#0b74de";
    talkBtn.textContent = "🎤 Hold to Talk";
  });
});

// Handle touch events for mobile
talkBtn.addEventListener("touchstart", (e) => {
  e.preventDefault();
  talkBtn.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1 }));
}, { passive: false });

talkBtn.addEventListener("touchend", (e) => {
  e.preventDefault();
  talkBtn.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
}, { passive: false });

// Cancel button
cancelBtn.addEventListener("click", (e) => {
  e.preventDefault();
  sendCancel();
  
  // Reset recording state
  isRecording = false;
  pointerDown = false;
  talkBtn.style.background = "#0b74de";
  talkBtn.textContent = "🎤 Hold to Talk";
});

// Handle page visibility changes
document.addEventListener("visibilitychange", () => {
  if (document.hidden && isRecording) {
    stopRecording();
    isRecording = false;
    pointerDown = false;
    talkBtn.style.background = "#0b74de";
    talkBtn.textContent = "🎤 Hold to Talk";
  }
});

// Initialize on page load
window.addEventListener("load", () => {
  logEvent("🚀 Revolt Voice Assistant ready");
  statusEl.textContent = "Ready to connect";
});