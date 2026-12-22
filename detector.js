// Local-only acoustic measurements. These are not a validated bow classifier.
const BAND_EDGES_HZ = [250, 1000, 3000, 8000];
const finitePcm = (value) => Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;

// Hamming-windowed, one-sided power spectrum; zero-pad non-power-of-two blocks.
// Nonzero window endpoints keep boundary impulses measurable without overlap.
function spectralBands(samples, sampleRate) {
  let size = 2;
  while (size < samples.length) size *= 2;
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  for (let i = 0; i < samples.length; i += 1) {
    const window = samples.length > 2 ? 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (samples.length - 1)) : 1;
    real[i] = finitePcm(samples[i]) * window;
  }
  for (let i = 1, j = 0; i < size; i += 1) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [real[i], real[j]] = [real[j], real[i]];
  }
  for (let width = 2; width <= size; width *= 2) {
    const angle = -2 * Math.PI / width;
    const stepReal = Math.cos(angle);
    const stepImag = Math.sin(angle);
    for (let start = 0; start < size; start += width) {
      let wr = 1;
      let wi = 0;
      for (let k = 0; k < width / 2; k += 1) {
        const a = start + k;
        const b = a + width / 2;
        const tr = wr * real[b] - wi * imag[b];
        const ti = wr * imag[b] + wi * real[b];
        real[b] = real[a] - tr;
        imag[b] = imag[a] - ti;
        real[a] += tr;
        imag[a] += ti;
        [wr, wi] = [wr * stepReal - wi * stepImag, wr * stepImag + wi * stepReal];
      }
    }
  }
  const bands = [0, 0, 0, 0, 0];
  for (let bin = 0; bin <= size / 2; bin += 1) {
    const hz = bin * sampleRate / size;
    let band = 0;
    while (band < BAND_EDGES_HZ.length && hz >= BAND_EDGES_HZ[band]) band += 1;
    const weight = bin === 0 || bin === size / 2 ? 1 : 2;
    bands[band] += weight * (real[bin] ** 2 + imag[bin] ** 2);
  }
  const total = bands.reduce((sum, value) => sum + value, 0);
  return total > 0 ? bands.map((value) => value / total) : bands;
}
export function extractFeatures(samples, sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError('Invalid sampleRate');
  const length = samples.length;
  let energy = 0;
  let peak = 0;
  let crossings = 0;
  let previous = 0;
  for (let i = 0; i < length; i += 1) {
    const value = finitePcm(samples[i]);
    energy += value * value;
    peak = Math.max(peak, Math.abs(value));
    if (value * previous < 0) crossings += 1;
    previous = value;
  }
  const rms = length ? Math.min(peak, Math.sqrt(energy / length)) : 0;
  return {
    rms, peak, crest: rms ? peak / rms : 0,
    zcr: length > 1 ? crossings / (length - 1) : 0,
    bands: rms > 0 ? spectralBands(samples, sampleRate) : [0, 0, 0, 0, 0],
  };
}

function preliminaryReason(event, noiseRms) {
  if (event.durationMs < 5 || event.durationMs > 450) return 'duration-out-of-range';
  if (event.peak < Math.max(noiseRms * 8, 0.006)) return 'weak-peak';
  if (event.onset < 2) return 'weak-onset';
  if (event.crest < 1.5) return 'weak-crest';
  if (event.bands.slice(1).reduce((sum, value) => sum + value, 0) < 0.08) return 'frequency-mismatch';
  return null;
}

const PROFILE_FLOORS = { durationMs: 1.25, rms: 1.5, peak: 1.5, crest: 0.75, zcr: 0.1, onset: 2 };
const PROFILE_FIELDS = Object.keys(PROFILE_FLOORS);
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const difference = (value, center, key) => key === 'zcr' ? Math.abs(value - center) : Math.abs(Math.log2(value / center));

const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const validRate = (value) => inRange(value, 8000, 192000);
const validNoise = (value) => inRange(value, 0, 1);
function validBands(bands, allowSilence = false) {
  if (!Array.isArray(bands) || bands.length !== 5 || !bands.every((value) => inRange(value, 0, 1))) return false;
  const total = bands.reduce((sum, value) => sum + value, 0);
  return Math.abs(total - 1) < 1e-6 || (allowSilence && total === 0);
}
function validFeatures(features) {
  return Boolean(features && inRange(features.rms, 0, 1) && inRange(features.peak, features.rms, 1)
    && inRange(features.crest, 0, 1e6) && inRange(features.zcr, 0, 1) && validBands(features.bands, features.rms === 0));
}
function validEvent(event) {
  return validFeatures(event) && inRange(event.durationMs, 5, 450) && inRange(event.onset, 2, 1e6);
}

export function createProfile(events, noiseRms, sampleRate) {
  if (!validNoise(noiseRms)) throw new RangeError('Invalid noiseRms');
  if (!validRate(sampleRate)) throw new RangeError('Invalid sampleRate');
  const credible = (Array.isArray(events) ? events : []).filter((event) => validEvent(event) && event.accepted === true && !preliminaryReason(event, noiseRms));
  if (credible.length < 5) throw new RangeError('At least five credible calibration candidates are required');
  const center = {};
  const tolerance = {};
  for (const key of PROFILE_FIELDS) {
    center[key] = median(credible.map((event) => event[key]));
    const mad = median(credible.map((event) => difference(event[key], center[key], key)));
    tolerance[key] = Math.min(PROFILE_FLOORS[key] * 3, Math.max(PROFILE_FLOORS[key], 3 * mad));
  }
  center.bands = BAND_EDGES_HZ.concat(Infinity).map((_, i) => median(credible.map((event) => event.bands[i])));
  const bandTotal = center.bands.reduce((sum, value) => sum + value, 0);
  center.bands = center.bands.map((value) => value / bandTotal);
  tolerance.bands = center.bands.map((value, i) => Math.min(0.45, Math.max(0.18, 3 * median(credible.map((event) => Math.abs(event.bands[i] - value))))));
  const profile = { version: 1, sampleRate, noiseRms, sampleCount: credible.length, bandEdgesHz: [...BAND_EDGES_HZ], center, tolerance };
  if (!isValidProfile(profile)) throw new RangeError('Calibration candidates need a consistent shared signature');
  return profile;
}

export function isValidProfile(profile) {
  if (!profile || profile.version !== 1 || !validRate(profile.sampleRate) || !validNoise(profile.noiseRms)
    || !Number.isSafeInteger(profile.sampleCount) || profile.sampleCount < 5
    || !validEvent(profile.center) || preliminaryReason(profile.center, profile.noiseRms)
    || !profile.tolerance || !Array.isArray(profile.bandEdgesHz)
    || profile.bandEdgesHz.length !== BAND_EDGES_HZ.length
    || !profile.bandEdgesHz.every((edge, i) => edge === BAND_EDGES_HZ[i])) return false;
  return PROFILE_FIELDS.every((key) => inRange(profile.tolerance[key], PROFILE_FLOORS[key], PROFILE_FLOORS[key] * 3))
    && Array.isArray(profile.tolerance.bands) && profile.tolerance.bands.length === 5
    && profile.tolerance.bands.every((value) => inRange(value, 0.18, 0.45));
}

// A similarity score only, never a probability of a real shot.
function matchProfile(event, profile) {
  const distances = PROFILE_FIELDS.map((key) => difference(event[key], profile.center[key], key) / profile.tolerance[key]);
  const weights = [1, 0.4, 0.4, 1, 0.8, 0.5];
  let spectralDistance = 0;
  event.bands.forEach((value, i) => {
    const delta = Math.abs(value - profile.center.bands[i]);
    spectralDistance += delta / 2;
    distances.push(delta / profile.tolerance.bands[i]);
    weights.push(1.3);
  });
  const meanSquare = distances.reduce((sum, value, i) => sum + value ** 2 * weights[i], 0) / weights.reduce((sum, value) => sum + value, 0);
  const confidence = Math.exp(-meanSquare / 2);
  return { confidence, matches: confidence >= 0.55 && Math.max(...distances) <= 3 && spectralDistance <= 0.45 };
}

export class ShotDetector {
  constructor({ sampleRate, noiseRms = 0.001, profile = null, refractoryMs = 1400 }) {
    if (!validRate(sampleRate)) throw new RangeError('Invalid sampleRate');
    if (!validNoise(noiseRms)) throw new RangeError('Invalid noiseRms');
    if (!inRange(refractoryMs, 0, 60000)) throw new RangeError('Invalid refractoryMs');
    if (profile !== null && !isValidProfile(profile)) throw new TypeError('Invalid profile');
    this.lastTimeMs = -Infinity;
    this.sampleRate = sampleRate;
    this.frameMs = 1024 / sampleRate * 1000;
    this.noiseRms = noiseRms;
    this.profile = profile;
    this.refractoryMs = refractoryMs;
    this.lastAcceptedMs = -Infinity;
    this.previousRms = noiseRms;
    this.candidate = null;
    this.waitingForQuiet = false;
  }

  pushFrame(features, timeMs) {
    if (!validFeatures(features) || !Number.isFinite(timeMs) || timeMs < 0 || timeMs <= this.lastTimeMs) return null;
    this.lastTimeMs = timeMs;
    if (this.waitingForQuiet) {
      this.previousRms = features.rms;
      if (features.rms >= Math.max(this.noiseRms * 2, 0.00125)) this.lastLoudMs = timeMs;
      if (timeMs - this.lastLoudMs >= 60) this.waitingForQuiet = false;
      return null;
    }
    const above = features.rms >= Math.max(this.noiseRms * (this.candidate ? 2 : 4), this.candidate ? 0.00125 : 0.0025);
    if (!this.candidate && above) {
      this.candidate = {
        timeMs: timeMs - this.frameMs,
        durationMs: this.frameMs,
        ...features, bands: [...features.bands],
        onset: features.rms / Math.max(this.previousRms, this.noiseRms, 1e-6),
      };
      this.lastLoudMs = timeMs;
      this.energy = features.rms ** 2;
    } else if (this.candidate && above) {
      this.lastLoudMs = timeMs;
      const candidate = this.candidate;
      const energy = features.rms ** 2;
      const total = this.energy + energy;
      candidate.bands = candidate.bands.map((value, i) => (value * this.energy + features.bands[i] * energy) / total);
      candidate.zcr = (candidate.zcr * this.energy + features.zcr * energy) / total;
      candidate.rms = Math.max(candidate.rms, features.rms);
      candidate.peak = Math.max(candidate.peak, features.peak);
      candidate.crest = Math.max(candidate.crest, features.crest);
      candidate.durationMs = timeMs - candidate.timeMs;
      this.energy = total;
    }
    this.previousRms = features.rms;
    if (this.candidate && (timeMs - this.lastLoudMs >= 60 || this.candidate.durationMs >= 650)) {
      let reason = this.candidate.timeMs - this.lastAcceptedMs < this.refractoryMs
        ? 'refractory' : preliminaryReason(this.candidate, this.noiseRms);
      let confidence = 0;
      if (!reason && this.profile) {
        if (this.profile.sampleRate !== this.sampleRate) reason = 'sample-rate-mismatch';
        else {
          const match = matchProfile(this.candidate, this.profile);
          confidence = match.confidence;
          if (!match.matches) reason = 'profile-mismatch';
        }
      }
      const accepted = reason === null;
      const event = { ...this.candidate, accepted, confidence, reason: reason ?? (this.profile ? 'profile-match' : 'calibration-candidate') };
      if (accepted) this.lastAcceptedMs = event.timeMs;
      this.waitingForQuiet = this.candidate.durationMs >= 650;
      this.candidate = null;
      return event;
    }
    return null;
  }
}
