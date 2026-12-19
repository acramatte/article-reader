export const BOOKMARK_KEY = "reader.browser.resume.v1";

const MAX_TEXT = 100_000;
const valid = (record) => {
  if (!record || typeof record !== "object") return false;
  if (typeof record.title !== "string" || record.title.length > 200) return false;
  if (typeof record.byline !== "string" || record.byline.length > 500) return false;
  if (typeof record.sourceUrl !== "string" || record.sourceUrl.length > 2048) return false;
  if (record.sourceUrl) {
    try {
      const parsed = new URL(record.sourceUrl);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return false;
    } catch {
      return false;
    }
  }
  if (typeof record.text !== "string" || !record.text.trim() || record.text.length > MAX_TEXT) return false;
  if (typeof record.voice !== "string" || !record.voice || record.voice.length > 64) return false;
  if (typeof record.speed !== "number" || !Number.isFinite(record.speed) || record.speed < 0.5 || record.speed > 2) return false;
  if (!Number.isInteger(record.chunkIndex) || record.chunkIndex < 0) return false;
  if (typeof record.positionSeconds !== "number" || !Number.isFinite(record.positionSeconds) || record.positionSeconds < 0) return false;
  return true;
};

// Local reading recovery record for client-side narration (no server session required).
export class PlaybackBookmark {
  constructor({ storage = () => localStorage, now = Date.now } = {}) {
    Object.assign(this, { storage, now, warning: null, lastSavedAt: -Infinity });
  }

  load() {
    try {
      const value = this.storage().getItem(BOOKMARK_KEY);
      if (!value) return null;
      let record;
      try { record = JSON.parse(value); } catch { /* Invalid local data is removed below. */ }
      if (valid(record)) return record;
      this.clear();
      this.warning = "Saved playback details were invalid and have been removed.";
    } catch (error) {
      this.warning = `Playback recovery storage unavailable: ${error.message}`;
    }
    return null;
  }

  save(record, force = false) {
    if (!valid(record) || (!force && this.now() - this.lastSavedAt < 5000)) return;
    try {
      const savedAt = this.now();
      this.storage().setItem(BOOKMARK_KEY, JSON.stringify({ ...record, savedAt }));
      this.lastSavedAt = savedAt;
    } catch (error) {
      this.warning = `Playback recovery storage unavailable: ${error.message}`;
    }
  }

  clear() {
    try { this.storage().removeItem(BOOKMARK_KEY); }
    catch (error) { this.warning = `Playback recovery storage unavailable: ${error.message}`; }
    this.lastSavedAt = -Infinity;
  }
}
