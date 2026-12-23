// Runs on the audio rendering thread. Captures the microphone continuously,
// resamples to 16 kHz mono and posts 20 ms Int16 frames (320 samples) to the page.
// The page decides whether a frame is transmitted (only while push-to-talk is held).
class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.frameSamples = 320; // 20 ms at 16 kHz
    this.out = new Int16Array(this.frameSamples);
    this.outPos = 0;
    this.leftover = new Float32Array(0);
    this.inPos = 0; // fractional read offset inside `leftover`
  }

  process(inputs) {
    const input = inputs[0];
    const channel = input && input[0];
    if (!channel || channel.length === 0) return true;

    const merged = new Float32Array(this.leftover.length + channel.length);
    merged.set(this.leftover, 0);
    merged.set(channel, this.leftover.length);

    const step = sampleRate / this.targetRate;
    let pos = this.inPos;

    while (pos + 1 < merged.length) {
      const i = Math.floor(pos);
      const frac = pos - i;
      const sample = merged[i] + (merged[i + 1] - merged[i]) * frac;
      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
      this.out[this.outPos++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

      if (this.outPos >= this.frameSamples) {
        const frame = this.out;
        this.port.postMessage(frame.buffer, [frame.buffer]);
        this.out = new Int16Array(this.frameSamples);
        this.outPos = 0;
      }
      pos += step;
    }

    const keepFrom = Math.min(Math.floor(pos), merged.length);
    this.leftover = merged.slice(keepFrom);
    this.inPos = pos - keepFrom;

    // Output stays silent: the worklet is connected through a zero-gain node so
    // the browser keeps pulling audio through it.
    return true;
  }
}

registerProcessor('voice-capture', VoiceCaptureProcessor);
