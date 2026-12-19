import { test, expect } from "./csp-fixture.mjs";
import { mockNarration, startPasted } from "./narration-fixture.mjs";

// SYNTHETIC/UI-only: sentence offsets and times are given by the fixture, not derived from speech.
const highlighted = (page) => page.evaluate(() => [...(CSS.highlights.get("narration") ?? [])].map((range) => range.toString()));

function timeline(sentences, durations) {
  let start = 0;
  const text = sentences.join(" ");
  const ranges = sentences.map((sentence) => {
    const begin = text.indexOf(sentence, start);
    const range = [begin, begin + sentence.length];
    start = range[1];
    return range;
  });
  let cursor = 0;
  const timings = durations.map((dur) => {
    const from = cursor;
    cursor += dur;
    return [from, cursor];
  });
  return { text, sentences: ranges, timings, totalSeconds: cursor };
}

test("pasted text is shown in the article panel and the narrated sentence is highlighted", async ({ page }) => {
  const sentences = ["The first sentence is short.", "Then a second one follows.", "Finally the third ends it."];
  const { text, totalSeconds, ...plan } = timeline(sentences, [1.0, 1.2, 1.2]);
  await mockNarration(page, { seconds: totalSeconds, ...plan });
  await page.addInitScript(() => {
    window.__seenHighlights = [];
    const record = () => {
      const current = [...(CSS.highlights.get("narration") ?? [])].map((range) => range.toString()).join("");
      if (current && window.__seenHighlights.at(-1) !== current) {
        window.__seenHighlights.push(current);
      }
      requestAnimationFrame(record);
    };
    requestAnimationFrame(record);
  });
  await startPasted(page, text);
  await expect(page.locator("#article-panel")).toBeVisible();
  await expect(page.locator("#article-title")).toHaveText("Pasted text");
  await expect(page.locator("#byline")).toBeHidden();
  await expect(page.locator("#source")).toBeHidden();
  await expect(page.locator("#article-body")).toHaveText(text);
  await expect(page.locator("#editor")).not.toHaveAttribute("open", "");
  await expect(page.locator("#status")).toHaveText("Playing");
  await expect.poll(
    () => page.evaluate(() => window.__seenHighlights),
    { intervals: [50], timeout: 6000 },
  ).toEqual(sentences);
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
  expect(await highlighted(page)).toEqual([]);
});

test("auto-follow keeps the sentence in view inside the article body and pauses after user scrolling", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" }); // Instant scrolling keeps the checks deterministic.
  const sentences = Array.from({ length: 60 }, (_, i) => `Sentence number ${i + 1} adds another line of text to read.`);
  const durations = sentences.map((_, i) => (i < 55 ? 0.01 : 1.8));
  const { text, totalSeconds, ...plan } = timeline(sentences, durations);
  await mockNarration(page, { seconds: totalSeconds, ...plan });
  await startPasted(page, text);
  await expect(page.locator("#status")).toHaveText("Playing");
  const body = page.locator("#article-body");
  const pageScroll = await page.evaluate(() => scrollY);
  await expect.poll(() => highlighted(page), { intervals: [50], timeout: 5000 }).toEqual([sentences[55]]);
  const visible = () => page.evaluate(() => {
    const box = document.querySelector("#article-body").getBoundingClientRect();
    const rect = [...CSS.highlights.get("narration")][0].getBoundingClientRect();
    return rect.top >= box.top && rect.bottom <= box.bottom;
  });
  await expect.poll(visible).toBe(true);
  expect(await page.evaluate(() => scrollY)).toBe(pageScroll); // Only the article body scrolls.
  const followed = await body.evaluate((element) => element.scrollTop);
  expect(followed).toBeGreaterThan(0);
  await body.hover();
  await page.mouse.wheel(0, -200);
  await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeLessThan(followed);
  const userScroll = await body.evaluate((element) => element.scrollTop);
  await expect.poll(() => highlighted(page), { intervals: [50], timeout: 5000 }).toEqual([sentences[56]]);
  expect(await body.evaluate((element) => element.scrollTop)).toBe(userScroll);
});
