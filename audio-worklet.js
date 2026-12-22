import { extractFeatures } from './detector.js';

class ArcheryFeaturesProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(1024);
    this.used = 0;
  }

  process(inputs, outputs) {
    // Explicitly zero every output, including extra ports/channels.
    for (const output of outputs) for (const channel of output) channel.fill(0);
    const channels = inputs[0] ?? [];
    // Use the actual render block size. Only a completely disconnected graph
    // without any input/output buffers needs the conventional 128-frame fallback.
    const blockSize = channels[0]?.length ?? outputs[0]?.[0]?.length ?? 128;
    for (let i = 0; i < blockSize; i += 1) {
      let mono = 0;
      for (const channel of channels) mono += Number.isFinite(channel[i]) ? channel[i] : 0;
      this.samples[this.used++] = channels.length ? mono / channels.length : 0;
      if (this.used === this.samples.length) {
        this.port.postMessage({
          type: 'frame',
          features: extractFeatures(this.samples, sampleRate),
          timeMs: (currentFrame + i + 1) / sampleRate * 1000,
        });
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor('archery-features', ArcheryFeaturesProcessor);
