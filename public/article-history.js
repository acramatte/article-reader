export const HISTORY_KEY = "reader.history.v1";
export const HISTORY_LIMIT = 20;

const MAX_TEXT = 100_000;
const valid = (entry) => {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.title !== "string" || entry.title.length > 200) return false;
  if (typeof entry.byline !== "string" || entry.byline.length > 500) return false;
  if (typeof entry.text !== "string" || !entry.text.trim() || entry.text.length > MAX_TEXT) return false;
  if (!Number.isFinite(entry.fetchedAt)) return false;
  try {
    const parsed = new URL(entry.url);
    return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
};

// Articles this browser has extracted, newest first, keyed by URL. They stay in localStorage only,
// with their text, so reopening one needs no new fetch. When storage is full the oldest go first.
export class ArticleHistory {
  constructor({ storage = () => localStorage, now = Date.now, limit = HISTORY_LIMIT } = {}) {
    Object.assign(this, { storage, now, limit });
  }

  list() {
    try {
      const entries = JSON.parse(this.storage().getItem(HISTORY_KEY) ?? "[]");
      return Array.isArray(entries) ? entries.filter(valid) : [];
    } catch {
      return [];
    }
  }

  get(url) {
    return this.list().find((entry) => entry.url === url) ?? null;
  }

  remember({ url, title, byline, text }) {
    const entry = { url, title: title.slice(0, 200), byline: byline.slice(0, 500), text, fetchedAt: this.now() };
    if (!valid(entry)) return this.list();
    return this.#save([entry, ...this.list().filter((other) => other.url !== url)].slice(0, this.limit));
  }

  remove(url) {
    return this.#save(this.list().filter((entry) => entry.url !== url));
  }

  clear() {
    try { this.storage().removeItem(HISTORY_KEY); } catch { /* Storage unavailable: nothing to clear. */ }
    return [];
  }

  // Drops the oldest entries until the rest fit; keeps the previous list if even one does not.
  #save(entries) {
    for (let kept = entries.length; kept > 0; kept--) {
      try {
        this.storage().setItem(HISTORY_KEY, JSON.stringify(entries.slice(0, kept)));
        return entries.slice(0, kept);
      } catch { /* Quota exceeded or storage unavailable: try with fewer. */ }
    }
    if (entries.length === 0) return this.clear();
    return this.list();
  }
}
