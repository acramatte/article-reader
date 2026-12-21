import { test, expect } from "./csp-fixture.mjs";
import { mockNarration, storedJson } from "./narration-fixture.mjs";

const HISTORY_KEY = "reader.history.v1";
const ARTICLES = {
  "https://example.com/tide-pools": { title: "The Secret Life of Tide Pools", byline: "By Mara Okafor", text: "Tide pools are tiny oceans left behind twice a day. Anemones close up to keep from drying out." },
  "https://example.org/slow-bread": { title: "Why Slow Bread Tastes Better", byline: "By Jonas Feld", text: "A long, cold rise gives yeast and bacteria time to build flavour. The crumb opens and the crust browns deeper." },
};

// DEMO=1 slows every action down so the recorded video is watchable.
test.use({ video: "on", ...(process.env.DEMO ? { launchOptions: { slowMo: 350 } } : {}) });

const shot = (page, name) => page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: true });
const titles = (page) => page.locator("#history-list .history-title");

async function fetchArticle(page, url) {
  await page.locator("#url").fill(url);
  await page.locator("#read-url").click();
  await expect(page.locator("#article-title")).toHaveText(ARTICLES[url].title);
  await expect(page.locator("#status")).toHaveText("Playing");
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
}

test("fetched articles are listed in a local history that reopens them without fetching again (UI-only)", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  const fixture = await mockNarration(page);
  const fetched = [];
  await page.route("**/api/article", (route) => {
    const { url } = route.request().postDataJSON();
    fetched.push(url);
    return route.fulfill({ json: { ...ARTICLES[url], url } });
  });

  await page.goto("/");
  await expect(page.locator("#history")).toBeHidden();
  await shot(page, "1-landing-no-history");

  await fetchArticle(page, "https://example.com/tide-pools");
  // The history collapses while an article is open, and is locked while one is being read.
  await expect(page.locator("#history")).toBeVisible();
  await expect(page.locator("#history")).not.toHaveAttribute("open");
  await fetchArticle(page, "https://example.org/slow-bread");

  // Client-side only: a reload still lists both, newest first, with their text in localStorage.
  await page.reload();
  await expect(page.locator("#history")).toHaveAttribute("open");
  await expect(titles(page)).toHaveText(["Why Slow Bread Tastes Better", "The Secret Life of Tide Pools"]);
  await expect(page.locator("#history-list .history-meta").first()).toContainText("example.org · ");
  const stored = await storedJson(page, HISTORY_KEY);
  expect(stored.map((entry) => [entry.url, entry.text])).toEqual([
    ["https://example.org/slow-bread", ARTICLES["https://example.org/slow-bread"].text],
    ["https://example.com/tide-pools", ARTICLES["https://example.com/tide-pools"].text],
  ]);
  await shot(page, "2-landing-with-history");

  // Reopening narrates the stored text and shows its title and link; the page is not fetched again.
  await expect(page.locator("#read-url")).toBeEnabled();
  await page.getByRole("button", { name: /^The Secret Life of Tide Pools/ }).click();
  await expect(page.locator("#article-title")).toHaveText("The Secret Life of Tide Pools");
  await expect(page.locator("#byline")).toHaveText("By Mara Okafor");
  await expect(page.locator("#source")).toHaveAttribute("href", "https://example.com/tide-pools");
  await expect(page.locator("#url")).toHaveValue("https://example.com/tide-pools");
  await expect(page.locator("#status")).toHaveText("Playing");
  expect(fixture.requests.at(-1)).toMatchObject({ text: ARTICLES["https://example.com/tide-pools"].text, voice: "jane", speed: 1 });
  expect(fetched).toEqual(["https://example.com/tide-pools", "https://example.org/slow-bread"]);
  await page.locator("#history-summary").click();
  await expect(page.locator("#history-list .history-open").first()).toBeDisabled();
  await shot(page, "3-reopened-from-history");
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
  // Reopened entries move to the top.
  await expect(titles(page)).toHaveText(["The Secret Life of Tide Pools", "Why Slow Bread Tastes Better"]);

  await page.getByRole("button", { name: "Remove “Why Slow Bread Tastes Better” from history" }).click();
  await expect(titles(page)).toHaveText(["The Secret Life of Tide Pools"]);
  await shot(page, "4-after-remove");
  await page.locator("#history-clear").click();
  await expect(page.locator("#history")).toBeHidden();
  await page.reload();
  await expect(page.locator("#history")).toBeHidden();
  expect(await page.evaluate((key) => localStorage.getItem(key), HISTORY_KEY)).toBeNull();
});

test("history fits a phone screen (UI-only)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockNarration(page);
  await page.addInitScript(([key, articles]) => {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, JSON.stringify(Object.entries(articles).map(([url, article], i) => ({ url, ...article, fetchedAt: Date.UTC(2026, 11, 19 - i) }))));
  }, [HISTORY_KEY, ARTICLES]);
  await page.goto("/");
  await expect(titles(page)).toHaveCount(2);
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(scrollWidth).toBeLessThanOrEqual(390);
  for (const button of await page.locator("#history-list button").all()) {
    expect((await button.boundingBox()).height).toBeGreaterThanOrEqual(44);
  }
  await shot(page, "5-mobile-history");
});

// Regressions found by adversarial review of PR #43.
const SEEDED = [
  { url: "https://example.com/a", title: "Alpha", byline: "By A", text: "Alpha text to read aloud. Second sentence.", fetchedAt: Date.UTC(2026, 10, 3) },
  { url: "https://example.com/b", title: "Bravo", byline: "By B", text: "Bravo text to read aloud. Second sentence.", fetchedAt: Date.UTC(2026, 10, 2) },
  { url: "https://example.com/c", title: "Charlie", byline: "By C", text: "Charlie text to read aloud. Second sentence.", fetchedAt: Date.UTC(2026, 10, 1) },
];
// Seeds once per tab, so a reload sees what the page itself stored.
const seed = (page, entries) => page.addInitScript(([key, value]) => {
  if (!sessionStorage.getItem("seeded")) { localStorage.setItem(key, value); sessionStorage.setItem("seeded", "1"); }
}, [HISTORY_KEY, JSON.stringify(entries)]);

test("history entries are disabled like Read until voices load, then open (UI-only)", async ({ page }) => {
  const fixture = await mockNarration(page);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/config", async (route) => { await gate; await route.fallback(); });
  await seed(page, SEEDED.slice(0, 1));
  await page.goto("/");
  const open = page.locator("#history-list .history-open");
  await expect(open).toHaveCount(1);
  await expect(page.locator("#read-url")).toBeDisabled();
  await expect(open).toBeDisabled();
  // Forgetting an entry needs no voices.
  await expect(page.locator("#history-list .history-remove")).toBeEnabled();
  release();
  await expect(open).toBeEnabled();
  await open.click();
  await expect(page.locator("#status")).toHaveText("Playing");
  expect(fixture.requests).toHaveLength(1);
});

test("history entries stay disabled when voices fail to load (UI-only)", async ({ page }) => {
  await mockNarration(page);
  await page.route("**/api/config", (route) => route.fulfill({ status: 500, json: { error: "down" } }));
  await seed(page, SEEDED.slice(0, 1));
  await page.goto("/");
  await expect(page.locator("#settings-summary")).toHaveText("Voices unavailable");
  await expect(page.locator("#history-list .history-open")).toBeDisabled();
});

test("opening a history entry from the keyboard moves focus to Stop (UI-only)", async ({ page }) => {
  await mockNarration(page);
  await seed(page, SEEDED.slice(0, 1));
  await page.goto("/");
  await expect(page.locator("#read-url")).toBeEnabled();
  await page.locator("#history-list .history-open").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#status")).toHaveText("Playing");
  await expect(page.locator("#stop")).toBeFocused();
});

test("double-clicking an entry's × removes only that entry (UI-only)", async ({ page }) => {
  await mockNarration(page);
  await seed(page, SEEDED);
  await page.goto("/");
  await expect(page.locator("#read-url")).toBeEnabled();
  await page.getByRole("button", { name: "Remove “Alpha” from history" }).dblclick();
  await expect(titles(page)).toHaveText(["Bravo", "Charlie"]);
  // Keyboard activation still removes one entry per press.
  await page.getByRole("button", { name: "Remove “Bravo” from history" }).press("Enter");
  await expect(titles(page)).toHaveText(["Charlie"]);
});

test("reopening an entry moves it to the top but keeps its fetch date (UI-only)", async ({ page }) => {
  await mockNarration(page);
  await seed(page, SEEDED.slice(0, 2));
  await page.goto("/");
  await expect(page.locator("#read-url")).toBeEnabled();
  await page.getByRole("button", { name: /^Bravo/ }).click();
  await expect(page.locator("#status")).toHaveText("Playing");
  expect((await storedJson(page, HISTORY_KEY)).map((entry) => [entry.title, entry.fetchedAt])).toEqual([["Bravo", SEEDED[1].fetchedAt], ["Alpha", SEEDED[0].fetchedAt]]);
});

test("stored history is trimmed to valid, unique entries within the cap (UI-only)", async ({ page }) => {
  await mockNarration(page);
  const many = Array.from({ length: 30 }, (_, i) => ({ ...SEEDED[0], url: `https://example.com/${i}`, title: `Article ${i}` }));
  await seed(page, [{ ...SEEDED[0], url: [SEEDED[0].url], title: "Array URL" }, SEEDED[1], SEEDED[1], ...many]);
  await page.goto("/");
  await expect(page.locator("#read-url")).toBeEnabled();
  await expect(titles(page)).toHaveCount(20);
  await expect(titles(page).first()).toHaveText("Bravo");
  await expect(titles(page).nth(1)).toHaveText("Article 0");
});

test("history follows changes made in another tab (UI-only)", async ({ page, context }) => {
  await mockNarration(page);
  await seed(page, SEEDED.slice(0, 2));
  await page.goto("/");
  await expect(page.locator("#read-url")).toBeEnabled();
  const other = await context.newPage();
  await mockNarration(other);
  await other.goto("/");
  await expect(other.locator("#read-url")).toBeEnabled();
  await other.getByRole("button", { name: "Remove “Alpha” from history" }).click();
  await expect(titles(page)).toHaveText(["Bravo"]);
  await other.locator("#history-clear").click();
  await expect(page.locator("#history")).toBeHidden();
});
