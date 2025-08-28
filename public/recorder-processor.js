class RecorderProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetSampleRate = options.processorOptions.targetSampleRate || 16000;
    this.frameMs = options.processorOptions.frameMs || 20;
    this.frameSize = Math.floor(this.targetSampleRate * this.frameMs / 1000);
    this.buffer = [];
    this.inputSampleRate = 48000; // Default, will be updated
    this.resampleRatio = this.inputSampleRate / this.targetSampleRate;
    console.log(`RecorderProcessor initialized: target=${this.targetSampleRate}Hz, frame=${this.frameMs}ms, frameSize=${this.frameSize}`);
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
    const input = inputs[0];
    
    if (input && input.length > 0) {
      const inputData = input[0]; // First channel
      
      // Update sample rate if needed
      if (this.inputSampleRate !== sampleRate) {
        this.inputSampleRate = sampleRate;
        this.resampleRatio = this.inputSampleRate / this.targetSampleRate;
      }
      
      // Resample to target rate
      const resampledData = this.resample(inputData, this.inputSampleRate, this.targetSampleRate);
      
      // Add to buffer
      for (let i = 0; i < resampledData.length; i++) {
        this.buffer.push(resampledData[i]);
      }
      
      // Send frames when we have enough data
      while (this.buffer.length >= this.frameSize) {
        const frame = this.buffer.splice(0, this.frameSize);
        this.port.postMessage({
          audioData: frame,
          sampleRate: this.targetSampleRate,
          frameSize: this.frameSize
        });
      }
    }
    
    return true;
  }
}

registerProcessor('recorder-processor', RecorderProcessor);