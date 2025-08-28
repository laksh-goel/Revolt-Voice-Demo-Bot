class PlayerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.audioQueue = [];
    this.playing = false;
    this.inputSampleRate = options.processorOptions.outputSampleRate || 24000;
    this.outputSampleRate = sampleRate;
    this.resampleRatio = this.inputSampleRate / this.outputSampleRate;
    
    console.log(`PlayerProcessor initialized: input=${this.inputSampleRate}Hz, output=${this.outputSampleRate}Hz`);
    
    this.port.onmessage = (event) => {
      const { type, audio, sampleRate: inputRate } = event.data;
      
      if (type === 'audio' && audio) {
        try {
          // Convert Int16Array or ArrayBuffer to Float32Array
          let audioData;
          if (audio instanceof ArrayBuffer) {
            const int16Array = new Int16Array(audio);
            audioData = new Float32Array(int16Array.length);
            for (let i = 0; i < int16Array.length; i++) {
              audioData[i] = int16Array[i] / 32768.0; // Convert to -1 to 1 range
            }
          } else if (audio instanceof Int16Array) {
            audioData = new Float32Array(audio.length);
            for (let i = 0; i < audio.length; i++) {
              audioData[i] = audio[i] / 32768.0;
            }
          } else {
            audioData = new Float32Array(audio);
          }
          
          // Resample if necessary (Gemini outputs 24kHz, browser usually expects 48kHz)
          const actualInputRate = inputRate || this.inputSampleRate;
          if (actualInputRate !== this.outputSampleRate) {
            audioData = this.resample(audioData, actualInputRate, this.outputSampleRate);
          }
          
          // Add to queue
          for (let i = 0; i < audioData.length; i++) {
            this.audioQueue.push(audioData[i]);
          }
          
          this.playing = true;
          
        } catch (error) {
          console.error('Error processing audio in PlayerProcessor:', error);
        }
      } else if (type === 'clear') {
        this.audioQueue = [];
        this.playing = false;
      }
    };
  }

  // Simple linear interpolation resampling
  resample(inputBuffer, inputSampleRate, outputSampleRate) {
    if (inputSampleRate === outputSampleRate) {
      return inputBuffer;
    }
    
    const ratio = inputSampleRate / outputSampleRate;
    const outputLength = Math.floor(inputBuffer.length / ratio);
    const output = new Float32Array(outputLength);
    
    for (let i = 0; i < outputLength; i++) {
      const srcIndex = i * ratio;
      const srcIndexFloor = Math.floor(srcIndex);
      const srcIndexCeil = Math.min(srcIndexFloor + 1, inputBuffer.length - 1);
      const fraction = srcIndex - srcIndexFloor;
      
      output[i] = inputBuffer[srcIndexFloor] * (1 - fraction) + 
                  inputBuffer[srcIndexCeil] * fraction;
    }
    
    return output;
  }

  process(inputs, outputs, parameters) {
    const output = outputs[0];
    
    if (output && output.length > 0) {
      const outputData = output[0]; // First channel
      const needed = outputData.length;
      
      if (this.audioQueue.length >= needed) {
        // Fill output with queued audio
        for (let i = 0; i < needed; i++) {
          outputData[i] = this.audioQueue.shift();
        }
      } else if (this.audioQueue.length > 0) {
        // Partially fill and pad with silence
        let i = 0;
        while (i < needed && this.audioQueue.length > 0) {
          outputData[i] = this.audioQueue.shift();
          i++;
        }
        // Fill remaining with silence
        while (i < needed) {
          outputData[i] = 0;
          i++;
        }
        this.playing = false;
      } else {
        // Silence
        outputData.fill(0);
        this.playing = false;
      }
    }
    
    return true;
  }
}

registerProcessor('player-processor', PlayerProcessor);