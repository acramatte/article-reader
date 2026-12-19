import { test } from "node:test";
import assert from "node:assert/strict";
import { PlaybackBookmark, BOOKMARK_KEY } from "../public/streaming-state.js";
import { MAX_TEXT_CHARS } from "../tts-catalog.mjs";

const record = {
  title: "A narration",
  byline: "Author",
  sourceUrl: "https://example.com/story",
  text: "Some article text to resume later.",
  voice: "jane",
  speed: 1.2,
  chunkIndex: 2,
  positionSeconds: 6.25,
};

function fixture() {
  const items = new Map();
  let writes = 0;
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => { writes++; items.set(key, value); },
    removeItem: (key) => items.delete(key),
  };
  let time = 10_000;
  const bookmark = new PlaybackBookmark({ storage: () => storage, now: () => time });
  return { bookmark, storage, writes: () => writes, advance: (ms) => { time += ms; } };
}

test("bookmark survives a new page instance, throttles ticks and saves pause immediately", () => {
  const f = fixture();
  f.bookmark.save(record);
  assert.equal(f.writes(), 1);
  f.bookmark.save({ ...record, positionSeconds: 7 });
  assert.equal(f.writes(), 1);
  f.advance(5000);
  f.bookmark.save({ ...record, positionSeconds: 8 });
  f.bookmark.save({ ...record, positionSeconds: 8.25 }, true);
  assert.equal(f.writes(), 3);
  const loaded = new PlaybackBookmark({ storage: () => f.storage }).load();
  assert.equal(loaded.title, record.title);
  assert.equal(loaded.text, record.text);
  assert.equal(loaded.voice, record.voice);
  assert.equal(loaded.speed, record.speed);
  assert.equal(loaded.chunkIndex, record.chunkIndex);
  assert.equal(loaded.positionSeconds, 8.25);
  f.bookmark.clear();
  assert.equal(f.bookmark.load(), null);
});

test("invalid bookmarks are removed before they can restore state", () => {
  for (const value of [
    "not json",
    "null",
    JSON.stringify({ ...record, sourceUrl: "javascript:alert(1)" }),
    JSON.stringify({ ...record, sourceUrl: "https://user:pass@example.com/" }),
    JSON.stringify({ ...record, text: "   " }),
    JSON.stringify({ ...record, speed: 3 }),
    JSON.stringify({ ...record, chunkIndex: -1 }),
    JSON.stringify({ ...record, chunkIndex: 1.5 }),
    JSON.stringify({ ...record, positionSeconds: -1 }),
    JSON.stringify({ ...record, positionSeconds: "6" }),
    JSON.stringify({ ...record, title: "x".repeat(201) }),
  ]) {
    const f = fixture();
    f.storage.setItem(BOOKMARK_KEY, value);
    assert.equal(f.bookmark.load(), null);
    assert.equal(f.storage.getItem(BOOKMARK_KEY), null);
    assert.ok(f.bookmark.warning);
  }
});

test("unavailable browser storage is explicit but does not prevent playback", () => {
  const bookmark = new PlaybackBookmark({ storage: () => { throw new Error("Storage blocked"); } });
  assert.equal(bookmark.load(), null);
  assert.doesNotThrow(() => bookmark.save(record, true));
  assert.doesNotThrow(() => bookmark.clear());
  assert.match(bookmark.warning, /unavailable/);
});

test("bookmark accepts MAX_TEXT_CHARS and rejects MAX_TEXT_CHARS + 1", () => {
  const f = fixture();
  const atLimit = { ...record, text: "a".repeat(MAX_TEXT_CHARS) };
  f.bookmark.save(atLimit, true);
  assert.equal(f.bookmark.load()?.text.length, MAX_TEXT_CHARS);

  const overLimit = { ...record, text: "a".repeat(MAX_TEXT_CHARS + 1) };
  f.bookmark.clear();
  f.bookmark.save(overLimit, true);
  assert.equal(f.storage.getItem(BOOKMARK_KEY), null);

  f.storage.setItem(BOOKMARK_KEY, JSON.stringify({ ...overLimit, savedAt: Date.now() }));
  assert.equal(f.bookmark.load(), null);
  assert.equal(f.storage.getItem(BOOKMARK_KEY), null);
  assert.ok(f.bookmark.warning);
});

