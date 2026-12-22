const STORAGE_KEY = 'archery-counter-v1';

export class SessionModel {
  constructor(storage, validProfile = () => false) {
    this.storage = storage;
    this.validProfile = validProfile;
    this.endSize = 3;
    this.history = [];
    this.profile = null;
    this.count = 0;
    this.active = false;
    this.storageWarning = '';
    try {
      const raw = storage?.getItem(STORAGE_KEY);
      if (raw?.length > 150000) throw new Error('Oversized storage');
      const saved = JSON.parse(raw || 'null');
      if (saved) {
        if (this.validEndSize(saved.endSize)) this.endSize = saved.endSize;
        if (this.validProfile(saved.profile)) this.profile = saved.profile;
        if (Array.isArray(saved.history)) this.history = saved.history.filter(row =>
          row && typeof row.date === 'string' && row.date.length <= 30 && Number.isFinite(Date.parse(row.date)) &&
          Number.isFinite(row.durationMs) && row.durationMs >= 0 && Number.isSafeInteger(row.count) && row.count >= 0 &&
          ['stopped', 'interrupted'].includes(row.outcome)
        ).slice(0, 100).map(({ date, durationMs, count, outcome }) => ({ date, durationMs, count, outcome }));
      }
    } catch {
      this.storageWarning = 'Local storage could not be read. Using defaults.';
    }
  }

  persist() {
    try {
      if (!this.storage) throw new Error('No storage');
      this.storage.setItem(STORAGE_KEY, JSON.stringify({ endSize: this.endSize, profile: this.profile, history: this.history }));
      this.storageWarning = '';
    } catch {
      this.storageWarning = 'Changes are not saved: local storage is unavailable or full.';
    }
  }

  validEndSize(value) {
    return Number.isInteger(value) && value >= 1 && value <= 100;
  }

  setEndSize(value) {
    if (!this.validEndSize(value)) return false;
    this.endSize = value;
    this.persist();
    return true;
  }

  setProfile(profile) {
    if (profile !== null && !this.validProfile(profile)) return false;
    this.profile = profile;
    this.persist();
    return true;
  }

  start(now) {
    this.count = 0;
    this.startedAt = now;
    this.active = true;
  }

  candidate(event) {
    if (this.active && event.accepted === true) this.count += 1;
  }

  stop(now, outcome = 'stopped') {
    if (!this.active) return;
    this.active = false;
    this.history.unshift({ date: new Date(this.startedAt).toISOString(), durationMs: Math.max(0, now - this.startedAt), count: this.count, outcome });
    this.history.length = Math.min(this.history.length, 100);
    this.persist();
  }

  reset() {
    if (this.active) return false;
    this.count = 0;
    return true;
  }
}
