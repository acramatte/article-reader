import { test } from "node:test";
import assert from "node:assert/strict";
import { ArticleHistory, HISTORY_KEY } from "../public/article-history.js";

const article = (n) => ({ url: `https://example.com/${n}`, title: `Article ${n}`, byline: "Author", text: `Text of article ${n}.` });

function fixture({ quota = Infinity, limit } = {}) {
  const items = new Map();
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      if (value.length > quota) throw new DOMException("full", "QuotaExceededError");
      items.set(key, value);
    },
    removeItem: (key) => items.delete(key),
  };
  let time = 1_000;
  const history = new ArticleHistory({ storage: () => storage, now: () => time++, limit });
  return { history, items };
}

test("lists fetched articles newest first and survives a new instance", () => {
  const { history, items } = fixture();
  history.remember(article(1));
  history.remember(article(2));
  const reloaded = new ArticleHistory({ storage: () => ({ getItem: (key) => items.get(key) ?? null }) });
  assert.deepEqual(reloaded.list().map((entry) => entry.title), ["Article 2", "Article 1"]);
  assert.equal(reloaded.get("https://example.com/1").text, "Text of article 1.");
});

test("fetching the same URL again moves it to the top instead of duplicating it", () => {
  const { history } = fixture();
  history.remember(article(1));
  history.remember(article(2));
  const entries = history.remember({ ...article(1), title: "Article 1, updated" });
  assert.deepEqual(entries.map((entry) => entry.title), ["Article 1, updated", "Article 2"]);
  assert.ok(entries[0].fetchedAt > entries[1].fetchedAt);
});

test("keeps at most the limit, dropping the oldest", () => {
  const { history } = fixture({ limit: 3 });
  for (const n of [1, 2, 3, 4]) history.remember(article(n));
  assert.deepEqual(history.list().map((entry) => entry.title), ["Article 4", "Article 3", "Article 2"]);
});

test("when storage is full the oldest entries make room for the new one", () => {
  const one = JSON.stringify([{ ...article(1), fetchedAt: 1000 }]).length;
  const { history } = fixture({ quota: one * 2 + 10 });
  for (const n of [1, 2, 3]) history.remember(article(n));
  assert.deepEqual(history.list().map((entry) => entry.title), ["Article 3", "Article 2"]);
});

test("remove and clear forget entries", () => {
  const { history, items } = fixture();
  for (const n of [1, 2, 3]) history.remember(article(n));
  assert.deepEqual(history.remove("https://example.com/2").map((entry) => entry.title), ["Article 3", "Article 1"]);
  assert.deepEqual(history.clear(), []);
  assert.equal(items.has(HISTORY_KEY), false);
  assert.deepEqual(history.list(), []);
});

test("ignores corrupt or unsafe stored data and refuses invalid entries", () => {
  const { history, items } = fixture();
  items.set(HISTORY_KEY, "{not json");
  assert.deepEqual(history.list(), []);
  items.set(HISTORY_KEY, JSON.stringify([{ ...article(1), fetchedAt: 1 }, { ...article(2), url: "javascript:alert(1)", fetchedAt: 2 }, "junk"]));
  assert.deepEqual(history.list().map((entry) => entry.title), ["Article 1"]);
  assert.deepEqual(history.remember({ ...article(3), text: "   " }).map((entry) => entry.title), ["Article 1"]);
  assert.deepEqual(history.remember({ ...article(4), url: "https://user:pw@example.com/" }).map((entry) => entry.title), ["Article 1"]);
});

test("unavailable storage reads as an empty history and never throws", () => {
  const history = new ArticleHistory({ storage: () => { throw new Error("blocked"); } });
  assert.deepEqual(history.list(), []);
  assert.deepEqual(history.remember(article(1)), []);
  assert.deepEqual(history.clear(), []);
});

test("an entry passed back with its fetch date keeps it while moving to the top", () => {
  const { history } = fixture();
  history.remember(article(1));
  history.remember(article(2));
  const [, first] = history.list();
  const entries = history.remember(first);
  assert.equal(entries[0].url, "https://example.com/1");
  assert.equal(entries[0].fetchedAt, first.fetchedAt);
});

test("list() keeps only string URLs, the first entry per URL and at most the limit", () => {
  const { history, items } = fixture({ limit: 3 });
  const stored = (n, extra = {}) => ({ ...article(n), fetchedAt: n, ...extra });
  items.set(HISTORY_KEY, JSON.stringify([stored(1, { url: ["https://example.com/1"] }), stored(2), stored(2, { title: "Duplicate" }), stored(3), stored(4), stored(5)]));
  assert.deepEqual(history.list().map((entry) => entry.title), ["Article 2", "Article 3", "Article 4"]);
});
