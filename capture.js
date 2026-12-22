// This class owns browser resources, never persistent storage or shot decisions.
export class AudioCapture {
  constructor(env = globalThis) {
    this.env = env;
    this.run = null;
  }

  async start(options = {}) {
    if (this.finishing) throw new Error('Previous capture is still finishing.');
    if (this.run) throw new Error('Capture is already running.');
    const e = this.env;
    if (options.diagnostic && !e.MediaRecorder) throw new Error('Diagnostic recording is unsupported. Uncheck diagnostic consent and try an ordinary session.');
    if (!e.navigator?.mediaDevices?.getUserMedia || !e.AudioContext || !e.AudioWorkletNode) {
      throw new Error('Microphone / AudioWorklet unavailable. Use a supported browser on HTTPS or localhost.');
    }
    const run = { options, context: new e.AudioContext(), listeners: [] };
    this.run = run;
    try {
      // Resume synchronously inside the button gesture, before awaiting permission.
      // Convert rejection immediately so a pending permission prompt cannot cause an unhandled rejection.
      const resumed = Promise.resolve(run.context.resume()).then(() => null, error => error);
      run.stream = await e.navigator.mediaDevices.getUserMedia({
        audio: { channelCount: { ideal: 1 }, echoCancellation: { ideal: false }, noiseSuppression: { ideal: false }, autoGainControl: { ideal: false } },
        video: false,
      });
      if (run.cancelled) {
        run.stream.getTracks().forEach(track => this.safely(run, () => track.stop()));
        return null;
      }
      const resumeError = await resumed;
      if (run.cancelled) return null;
      if (resumeError) throw resumeError;
      await run.context.audioWorklet.addModule('./audio-worklet.js');
      if (run.cancelled) return null;
      const tracks = run.stream.getAudioTracks();
      if (!tracks.length || tracks.some(track => track.muted || track.readyState === 'ended')) throw new Error('Microphone is muted, ended, or unavailable.');
      run.originMs = run.context.currentTime * 1000;
      options.onReady?.({ sampleRate: run.context.sampleRate });
      if (run.cancelled) return null;
      run.node = new e.AudioWorkletNode(run.context, 'archery-features');
      run.source = run.context.createMediaStreamSource(run.stream);
      run.lastFrameAt = this.now();
      run.node.port.onmessage = ({ data }) => {
        if (!run.cancelled && data.type === 'frame') {
          run.lastFrameAt = this.now();
          try { options.onFrame?.(data.features, data.timeMs - run.originMs); }
          catch { this.interrupt(run, 'Audio processing failed. Recalibrate or restart.'); }
        }
      };
      for (const track of run.stream.getAudioTracks()) {
        this.listen(run, track, 'ended', () => this.interrupt(run, 'Microphone disconnected.'));
        this.listen(run, track, 'mute', () => this.interrupt(run, 'Microphone muted.'));
      }
      this.listen(run, run.context, 'statechange', () => {
        if (run.context.state !== 'running') this.interrupt(run, 'Audio suspended or closed.');
      });
      this.listen(run, run.node, 'processorerror', () => this.interrupt(run, 'Audio processor stopped.'));
      run.heartbeat = e.setInterval(() => {
        if (this.now() - run.lastFrameAt > 4000) this.interrupt(run, 'No microphone frames received for 4 seconds.');
      }, 1000);
      run.source.connect(run.node);
      run.node.connect(run.context.destination);
      if (options.diagnostic) this.startRecorder(run);
      this.acquireWakeLock(run);
      return { sampleRate: run.context.sampleRate };
    } catch (error) {
      if (run.cancelled) return null;
      await this.stop();
      throw error;
    }
  }

  now() { return this.env.now?.() ?? this.env.performance.now(); }

  startRecorder(run) {
    const recorder = run.recorder = new this.env.MediaRecorder(run.stream);
    run.chunks = [];
    run.bytes = 0;
    run.complete = true;
    run.warning = '';
    run.recordingStartOffsetMs = run.context.currentTime * 1000 - run.originMs;
    run.recorderDone = new Promise(resolve => {
      const data = event => {
        if (!event.data?.size) return;
        if (run.bytes + event.data.size > 32 * 1024 * 1024) {
          run.complete = false;
          run.warning = '32 MiB diagnostic limit reached; recording truncated and capture stopped.';
          this.interrupt(run, run.warning);
          return;
        }
        run.chunks.push(event.data);
        run.bytes += event.data.size;
        if (run.bytes >= 32 * 1024 * 1024) {
          run.warning = '32 MiB diagnostic limit reached; capture stopped.';
          this.interrupt(run, run.warning);
        }
      };
      const finish = () => {
        if (run.recorderFinished) return;
        run.recorderFinished = true;
        this.env.clearTimeout(run.flushTimeout);
        recorder.removeEventListener('dataavailable', data);
        recorder.removeEventListener('stop', finish);
        recorder.removeEventListener('error', error);
        resolve({
          audio: new this.env.Blob(run.chunks, { type: recorder.mimeType }),
          sampleRate: run.context.sampleRate,
          recordingStartOffsetMs: run.recordingStartOffsetMs,
          complete: run.complete,
          warning: run.warning,
        });
        run.chunks = [];
      };
      const error = () => {
        run.complete = false;
        run.warning = 'Diagnostic recorder failed; audio may be incomplete.';
        this.interrupt(run, run.warning);
      };
      run.finishRecorder = finish;
      recorder.addEventListener('dataavailable', data);
      recorder.addEventListener('stop', finish);
      recorder.addEventListener('error', error);
    });
    recorder.start(1000);
    run.durationCap = this.env.setTimeout(() => {
      run.warning = '10 minute diagnostic limit reached; capture stopped.';
      this.interrupt(run, run.warning);
    }, 600000);
  }

  listen(run, target, event, fn) {
    target.addEventListener(event, fn);
    run.listeners.push(() => target.removeEventListener(event, fn));
  }

  interrupt(run, reason) {
    if (run.cancelled || run.interrupted) return;
    run.interrupted = true;
    try { run.options.onInterrupt?.(reason); }
    finally { if (this.run === run) void this.stop(); }
  }

  acquireWakeLock(run) {
    const { options } = run;
    if (this.env.navigator.wakeLock) {
      Promise.resolve().then(() => this.env.navigator.wakeLock.request('screen')).then(async lock => {
        if (run.cancelled) { await this.safely(run, () => lock.release()); return; }
        run.lock = lock;
        options.onStatus?.('Screen wake lock active.');
        lock.addEventListener('release', () => {
          if (!run.cancelled) options.onStatus?.('Screen wake lock released. Keep the screen on; locking stops listening.');
        });
      }).catch(() => {
        if (!run.cancelled) options.onStatus?.('Screen wake lock rejected. Keep the screen on.');
      });
    } else options.onStatus?.('Screen wake lock unsupported. Keep the screen on.');
  }

  safely(run, action) {
    const warn = () => run.options.onStatus?.('A resource cleanup failed. Check the browser microphone indicator.');
    try {
      const result = action();
      if (result?.catch) return result.catch(warn);
      return result;
    } catch { warn(); }
  }

  async stop() {
    const run = this.run;
    if (!run) return this.finishing || null;
    run.cancelled = true;
    this.run = null;
    // Keep start blocked until the final dataavailable and stop events arrive.
    this.finishing = run.recorderDone || Promise.resolve(null);
    this.env.clearInterval(run.heartbeat);
    this.env.clearTimeout(run.durationCap);
    run.listeners.forEach(remove => this.safely(run, remove));
    if (run.recorder && !run.recorderFinished) {
      run.flushTimeout = this.env.setTimeout(() => {
        run.complete = false;
        run.warning = `${run.warning} Final recording data did not arrive; audio is incomplete.`.trim();
        run.finishRecorder();
      }, 2000);
      this.safely(run, () => { if (run.recorder.state !== 'inactive') run.recorder.stop(); });
    }
    run.stream?.getTracks().forEach(track => this.safely(run, () => track.stop()));
    if (run.node) {
      run.node.port.onmessage = null;
      this.safely(run, () => run.node.port.close());
      this.safely(run, () => run.node.disconnect());
    }
    this.safely(run, () => run.source?.disconnect());
    await Promise.all([
      this.safely(run, () => run.context.close()),
      this.safely(run, () => run.lock?.release()),
    ]);
    const result = await this.finishing;
    this.finishing = null;
    return result;
  }
}
