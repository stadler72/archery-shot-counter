import { ShotDetector, createProfile, isValidProfile } from './detector.js';
import { SessionModel } from './session.js';
import { AudioCapture } from './capture.js';

export function createApp({ document = globalThis.document, window = globalThis, storage, capture = new AudioCapture(window), now = () => Date.now() } = {}) {
  if (storage === undefined) { try { storage = window.localStorage; } catch { storage = null; } }
  const model = new SessionModel(storage, isValidProfile);
  const $ = id => document.getElementById(id);
  let phase = 'idle';
  let status = model.profile ? 'Ready. Start when you are ready to shoot.' : 'Calibrate before starting.';
  let detector;
  let calibration;
  let sampleRate;
  let generation = 0;
  let activeDiagnostic = null;
  let savedDiagnostic = null;
  let audioUrl = null;
  let jsonUrl = null;
  const duration = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

  function render() {
    const busy = phase !== 'idle';
    $('count').textContent = String(model.count);
    $('status').textContent = status;
    $('storageStatus').textContent = model.storageWarning;
    $('start').disabled = busy || !isValidProfile(model.profile);
    $('stop').disabled = !busy || phase === 'stopping';
    $('reset').disabled = busy;
    $('diagnostic').disabled = busy;
    $('diagnostics').hidden = !savedDiagnostic;
    $('calibrate').disabled = busy;
    $('calibrate').textContent = model.profile ? 'Recalibrate' : 'Calibrate';
    $('endSize').disabled = busy;
    $('endSize').value = String(model.endSize);
    $('profileStatus').textContent = model.profile ? `Saved profile · ${model.profile.sampleRate} Hz · ${model.profile.sampleCount} calibration candidates` : 'No profile saved.';
    $('progress').hidden = !['ambient', 'candidates'].includes(phase);
    $('calibrationReview').hidden = phase !== 'review';
    $('elapsed').textContent = duration(model.active ? now() - model.startedAt : model.history[0]?.durationMs || 0);
    $('history').replaceChildren(...model.history.map(row => {
      const item = document.createElement('li');
      item.textContent = `${new Date(row.date).toLocaleString()} — ${duration(row.durationMs)} — ${row.count} detected shots${row.outcome === 'interrupted' ? ' — interrupted' : ''}`;
      return item;
    }));
  }

  async function begin(mode = 'session') {
    if ((phase !== 'idle' && !(phase === 'review' && mode === 'calibration')) || (mode === 'session' && !isValidProfile(model.profile))) return;
    if (savedDiagnostic) {
      if (!window.confirm('Discard the previous diagnostic capture? Download both audio and JSON first if you want to keep them.')) return;
      clearDiagnostics();
    }
    const diagnostic = $('diagnostic').checked === true;
    $('diagnostic').checked = false;
    activeDiagnostic = diagnostic ? {
      version: 1, mode, date: new Date(now()).toISOString(),
      profile: mode === 'session' ? JSON.parse(JSON.stringify(model.profile)) : null,
      endSize: model.endSize, candidates: [], sampleRate: null,
      confidenceMeaning: 'Detector similarity score, not a statistical probability of a shot.',
      timeReference: 'Capture-relative AudioContext milliseconds; subtract recordingStartOffsetMs to align with recorded audio. Encoder latency is not measured.',
    } : null;
    const token = ++generation;
    phase = 'starting'; status = 'Requesting microphone…'; render();
    try {
      await capture.start({
        diagnostic,
        onReady: info => {
          if (token !== generation) return;
          sampleRate = info.sampleRate;
          if (activeDiagnostic) activeDiagnostic.sampleRate = sampleRate;
          if (mode === 'calibration') {
            calibration = { energy: 0, frames: 0, events: [], noiseRms: 0.001 };
            phase = 'ambient'; status = 'Ambient baseline: remain quiet for 5 seconds. Do not shoot yet.';
            $('progress').value = 0;
          } else {
            if (model.profile.sampleRate !== sampleRate) {
              model.setProfile(null);
              throw new Error('Microphone sample rate changed. Recalibrate before starting.');
            }
            detector = new ShotDetector({ sampleRate, profile: model.profile, noiseRms: model.profile.noiseRms });
            model.start(now()); phase = 'listening'; status = 'Listening. Counting profile-matched candidates.';
          }
          if (activeDiagnostic) activeDiagnostic.startedAt = now();
          render();
        },
        onFrame: (features, timeMs) => {
          if (token !== generation) return;
          if (phase === 'ambient') {
            calibration.energy += features.rms ** 2;
            calibration.frames++;
            $('progress').value = Math.min(5, timeMs / 1000);
            if (timeMs >= 5000) {
              calibration.noiseRms = Math.sqrt(calibration.energy / calibration.frames);
              detector = new ShotDetector({ sampleRate, noiseRms: calibration.noiseRms });
              phase = 'candidates';
              status = 'Shoot about five arrows safely. Provisional candidates: 0 / 5. Stop to cancel.';
              $('progress').value = 0;
              render();
            }
            return;
          }
          if (!['listening', 'candidates'].includes(phase)) return;
          const event = detector.pushFrame(features, timeMs);
          if (event && activeDiagnostic) activeDiagnostic.candidates.push({ ...event, bands: [...event.bands] });
          if (event && phase === 'candidates' && event.accepted) {
            calibration.events.push(event);
            $('progress').value = calibration.events.length;
            status = `Provisional candidates: ${calibration.events.length} / 5. These are not yet confirmed arrows.`;
            if (calibration.events.length === 5) {
              $('candidates').replaceChildren(...calibration.events.map(candidate => {
                const item = document.createElement('li');
                item.textContent = `${(candidate.timeMs / 1000).toFixed(1)} seconds after capture start`;
                return item;
              }));
              void stop('Five provisional candidates captured. Confirm they match your five releases, or retry.', false, 'review');
            } else render();
          } else if (phase === 'listening') {
            if (event) model.candidate(event);
            $('count').textContent = String(model.count);
            $('elapsed').textContent = duration(now() - model.startedAt);
          }
          if (activeDiagnostic?.candidates.length >= 10000) void stop('Interrupted: diagnostic candidate limit (10,000) reached.', true);
        },
        onStatus: text => { if (token === generation || (phase === 'stopping' && token === generation - 1)) $('wakeStatus').textContent = text; },
        onInterrupt: reason => { if (token === generation) void stop(`Interrupted: ${reason}`, true); },
      });
    } catch (error) {
      if (token === generation) await stop(`Could not start: ${error.message}`, true);
    }
  }

  async function stop(reason = null, interrupted = false, nextPhase = 'idle') {
    if (phase === 'idle' || phase === 'stopping') return;
    reason ??= model.active ? 'Stopped. Session added to local history.' : 'Capture stopped. No counting session was saved; the previous calibration is unchanged.';
    ++generation;
    phase = 'stopping';
    $('wakeStatus').textContent = 'Not listening. Screen wake lock is no longer maintained.';
    // Synchronous snapshot: pagehide must not wait for recorder/context promises.
    const stoppedAt = now();
    const diagnosticCount = model.active ? model.count : null;
    model.stop(stoppedAt, interrupted ? 'interrupted' : 'stopped');
    status = reason; render();
    let recording;
    try { recording = await capture.stop(); }
    catch (error) { status = `${reason} Cleanup failed: ${error.message}. Check the browser microphone indicator.`; }
    if (activeDiagnostic) {
      savedDiagnostic = { ...activeDiagnostic, count: diagnosticCount, outcome: interrupted ? 'interrupted' : 'stopped', stopReason: reason,
        durationMs: activeDiagnostic.startedAt === undefined ? 0 : Math.max(0, stoppedAt - activeDiagnostic.startedAt),
        recordingStartOffsetMs: recording?.recordingStartOffsetMs ?? null,
        recordingComplete: recording?.complete ?? false,
        warning: recording?.warning || (recording ? '' : 'No diagnostic audio was produced.'),
        noiseRms: activeDiagnostic.mode === 'calibration' ? calibration?.noiseRms : model.profile?.noiseRms,
      };
      activeDiagnostic = null;
      $('actualCount').value = '';
      $('conditions').value = '';
      $('diagnosticWarning').textContent = savedDiagnostic.warning || 'Unsaved diagnostic capture. Download both files before discarding or leaving.';
      if (recording?.audio?.size) {
        audioUrl = window.URL.createObjectURL(recording.audio);
        $('exportAudio').href = audioUrl;
        const extension = recording.audio.type.includes('mp4') ? 'm4a' : recording.audio.type.includes('ogg') ? 'ogg' : 'webm';
        $('exportAudio').download = `${fileName()}.${extension}`;
        $('exportAudio').hidden = false;
      }
      refreshJson();
    }
    phase = nextPhase; render();
  }

  function fileName() { return `archery-${savedDiagnostic.mode}-${savedDiagnostic.date.replace(/[:.]/g, '-')}`; }

  function refreshJson() {
    if (!savedDiagnostic) return;
    if (jsonUrl) window.URL.revokeObjectURL(jsonUrl);
    const actual = $('actualCount').value.trim();
    const actualShotCount = actual !== '' && Number.isInteger(Number(actual)) && Number(actual) >= 0 && Number(actual) <= 100000 ? Number(actual) : null;
    const data = { ...savedDiagnostic, actualShotCount, conditions: $('conditions').value.slice(0, 2000) };
    jsonUrl = window.URL.createObjectURL(new window.Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    $('exportJson').href = jsonUrl;
    $('exportJson').download = `${fileName()}.json`;
    $('exportJson').hidden = false;
  }

  function clearDiagnostics() {
    if (audioUrl) window.URL.revokeObjectURL(audioUrl);
    if (jsonUrl) window.URL.revokeObjectURL(jsonUrl);
    audioUrl = jsonUrl = null;
    savedDiagnostic = null;
    for (const id of ['exportAudio', 'exportJson']) { $(id).removeAttribute('href'); $(id).hidden = true; }
    render();
  }

  $('start').addEventListener('click', () => begin());
  $('calibrate').addEventListener('click', () => begin('calibration'));
  $('acceptCalibration').addEventListener('click', () => {
    if (phase !== 'review') return;
    try {
      model.setProfile(createProfile(calibration.events, calibration.noiseRms, sampleRate));
      if (savedDiagnostic?.mode === 'calibration') {
        savedDiagnostic.confirmedCalibrationProfile = model.profile;
        refreshJson();
      }
      phase = 'idle'; status = 'Calibration saved. Start a separate session to evaluate detection.';
    } catch (error) { status = `Calibration could not be saved: ${error.message}. Retry calibration.`; }
    render();
  });
  $('retryCalibration').addEventListener('click', () => {
    if (phase !== 'review') return;
    return begin('calibration');
  });
  $('endSize').addEventListener('change', () => {
    if (phase === 'idle' && !model.setEndSize(Number($('endSize').value))) status = 'Use a whole-number end size from 1 to 100.';
    render();
  });
  $('stop').addEventListener('click', () => stop());
  $('reset').addEventListener('click', () => { if (phase === 'idle') { model.reset(); render(); } });
  $('actualCount').addEventListener('input', refreshJson);
  $('conditions').addEventListener('input', refreshJson);
  $('discardDiagnostics').addEventListener('click', () => {
    if (savedDiagnostic && window.confirm('Discard unsaved diagnostic audio and JSON? This cannot be undone.')) clearDiagnostics();
  });
  window.addEventListener('beforeunload', event => {
    if (activeDiagnostic || savedDiagnostic) { event.preventDefault(); event.returnValue = ''; }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && phase !== 'review') void stop('Interrupted: page hidden. Listening stopped. Return here and press Start to resume in a new session.', true);
  });
  window.addEventListener('pagehide', () => { if (phase !== 'review') void stop('Interrupted: page left. Listening stopped.', true); });
  window.navigator?.serviceWorker?.register('./sw.js', { scope: './' }).catch(() => {});
  $('diagnostic').checked = false;
  render();
  return { model, capture, begin, stop, get phase() { return phase; } };
}

if (typeof document !== 'undefined') createApp();
