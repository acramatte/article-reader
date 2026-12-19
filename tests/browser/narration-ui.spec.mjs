import { test, expect } from "./csp-fixture.mjs";
import { mockNarration, deferred, startPasted } from "./narration-fixture.mjs";

// SYNTHETIC/UI-only coverage of BrowserPlayer status transitions, spinner, and live-region stability.
test("playback ticks preserve unchanged labels and disabled attributes (UI-only)", async ({ page }) => {
  await mockNarration(page);
  await startPasted(page);
  await expect(page.locator("#status")).toHaveText("Playing");
  const observe = () => page.evaluate(async () => {
    const elements = ["status", "pause", "progress", "first-audio", "underruns"].map((id) => document.getElementById(id));
    const children = elements.map((element) => element.firstChild);
    const mutations = [];
    const observer = new MutationObserver((records) => mutations.push(...records.map((record) => record.type)));
    for (const element of elements) observer.observe(element, { childList: true, characterData: true, subtree: true });
    for (const id of ["read-start", "read-url", "paste-fallback", "voice", "speed", "url", "text", "pause", "stop"]) {
      observer.observe(document.getElementById(id), { attributes: true, attributeFilter: ["disabled"] });
    }
    const bufferBefore = document.getElementById("buffer").textContent;
    await new Promise((resolve) => setTimeout(resolve, 1300));
    observer.disconnect();
    return {
      mutations,
      sameTextNodes: elements.every((element, i) => element.firstChild === children[i]),
      bufferBefore,
      bufferAfter: document.getElementById("buffer").textContent,
    };
  });
  const playing = await observe();
  expect(playing.mutations).toEqual([]);
  expect(playing.sameTextNodes).toBe(true);
  expect(playing.bufferAfter).not.toBe(playing.bufferBefore);
  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveText("Paused");
  const paused = await observe();
  expect(paused.mutations).toEqual([]);
  expect(paused.sameTextNodes).toBe(true);
  expect(paused.bufferAfter).toBe(paused.bufferBefore);
  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveText("Playing");
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
});

test("model download progress shows percent, compiles, respects reduced motion, and cleans up on Stop (UI-only)", async ({ page }) => {
  const fixture = await mockNarration(page, { manual: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await startPasted(page);
  await expect.poll(() => fixture.runId).not.toBeNull();
  fixture.pushPlan([[0, 35]], 1);
  fixture.pushProgress("downloading", 42);
  await expect(page.locator("#status")).toHaveText("Downloading voice model (42%)…");
  await expect(page.locator("#status")).toHaveClass("is-busy");
  await expect(page.locator(".status-spinner")).toHaveAttribute("aria-hidden", "true");
  const animation = await page.locator("#status").evaluate(async (element) => {
    const spinner = element.querySelector(".status-spinner");
    const before = getComputedStyle(spinner, "::before").content;
    const textNode = element.firstChild;
    let mutations = 0;
    const observer = new MutationObserver((records) => { mutations += records.length; });
    observer.observe(element, { childList: true, subtree: true, characterData: true, attributes: true });
    await new Promise((resolve) => setTimeout(resolve, 550));
    observer.disconnect();
    return {
      name: getComputedStyle(spinner, "::before").animationName,
      before,
      after: getComputedStyle(spinner, "::before").content,
      mutations,
      sameTextNode: textNode === element.firstChild,
    };
  });
  expect(animation.name).toBe("status-dots");
  expect(animation.after).not.toBe(animation.before);
  expect(animation.mutations).toBe(0);
  expect(animation.sameTextNode).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("mobile-downloading-spinner.png"), fullPage: true });
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await page.locator(".status-spinner").evaluate((element) => getComputedStyle(element, "::before").animationName)).toBe("none");

  fixture.pushProgress("compiling", 100);
  await expect(page.locator("#status")).toHaveText("Loading voice model…");
  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveText("Paused");
  await expect(page.locator("#status")).not.toHaveClass("is-busy");
  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveClass("is-busy");
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
  await expect(page.locator("#status")).not.toHaveClass("is-busy");
  expect(fixture.stops).toHaveLength(1);

  const firstRunId = fixture.runId;
  await page.locator("#read-start").click();
  await expect.poll(() => fixture.runId).not.toBe(firstRunId);
  fixture.pushPlan([[0, 35]], 1);
  fixture.pushAudio(2, 0);
  await expect(page.locator("#status")).toHaveText("Playing");
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
});

test("first-audio generation uses the shared spinner through pause/resume (UI-only)", async ({ page }) => {
  const mediaGate = deferred();
  await mockNarration(page, { state: "generating", generated: 0, mediaGate });
  await page.setViewportSize({ width: 390, height: 844 });
  await startPasted(page);
  await expect(page.locator("#status")).toHaveText("Generating first audio…");
  await expect(page.locator("#status")).toHaveClass("is-busy");
  expect(await page.locator(".status-spinner").evaluate((element) => getComputedStyle(element, "::before").animationName)).toBe("status-dots");
  await page.screenshot({ path: test.info().outputPath("mobile-generating-spinner.png"), fullPage: true });
  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveText("Paused");
  await expect(page.locator("#status")).not.toHaveClass("is-busy");
  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveClass("is-busy");
  mediaGate.resolve();
  await expect(page.locator("#status")).toHaveText("Playing");
  await expect(page.locator("#status")).not.toHaveClass("is-busy");
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
});

test("text edited after another URL fails can be read again and keeps its article's title and link (UI-only)", async ({ page }) => {
  const fixture = await mockNarration(page);
  let extractions = 0;
  await page.route("**/api/article", (route) => ++extractions === 1
    ? route.fulfill({ json: { title: "First article", byline: "Fixture", url: "https://example.com/first", text: "The first article was read." } })
    : route.fulfill({ status: 422, json: { error: "No readable article found on this page." } }));
  await page.goto("/");
  await page.locator("#url").fill("https://example.com/first");
  await page.locator("#read-url").click();
  await expect(page.locator("#article-title")).toHaveText("First article");
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
  await page.locator("#url").fill("https://example.com/second");
  await page.locator("#read-url").click();
  await expect(page.locator("#fallback-advice")).toBeVisible();
  await expect(page.locator("#read-start")).toBeHidden();
  await page.locator("#editor-summary").click();
  await page.locator("#text").fill("The first article, edited by hand.");
  await expect(page.locator("#fallback-advice")).toBeHidden();
  await expect(page.locator("#paste-fallback")).not.toHaveClass(/recommended/);
  await page.screenshot({ path: test.info().outputPath("edited-after-failed-url.png"), fullPage: true });
  await page.locator("#read-start").click();
  await expect(page.locator("#status")).toHaveText("Playing");
  expect(fixture.requests[1]).toMatchObject({ text: "The first article, edited by hand.", voice: "jane", speed: 1 });
  await expect(page.locator("#article-title")).toHaveText("First article");
  await expect(page.locator("#source")).toHaveAttribute("href", "https://example.com/first");
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
});
