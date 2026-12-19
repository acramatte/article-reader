import { test, expect } from "./csp-fixture.mjs";
import { paragraphs } from "../fixture.mjs";

const BOOKMARK_KEY = "reader.browser.resume.v1";
const bookmark = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), BOOKMARK_KEY);
const parseSeconds = (text) => Number.parseFloat(String(text).replace(/[^0-9.]/g, ""));
const highlighted = (page) => page.evaluate(() => [...(CSS.highlights.get("narration") ?? [])].map((range) => range.toString()));

// Real end-to-end coverage: real ONNX/WASM Pocket TTS in the browser via /api/models/* proxy.
test("real public URL → Readability → in-browser Pocket TTS continuous playback and warm TTFA < 3s", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const modelStatuses = [];
  page.on("response", (response) => {
    const pathname = new URL(response.url()).pathname;
    if (pathname.startsWith("/api/models/")) {
      modelStatuses.push({ pathname, status: response.status() });
    }
  });

  await page.goto("/");
  await page.getByLabel("Webpage URL").fill("https://www.paulgraham.com/greatwork.html");
  await page.getByRole("button", { name: "Read", exact: true }).click();
  await expect(page.locator("#article-title")).toHaveText("How to Do Great Work");
  await expect(page.locator("#status")).toHaveText("Playing", { timeout: 120_000 });
  await page.getByText("Buffer & playback details", { exact: true }).click();
  await expect(page.locator("#first-audio")).not.toHaveText("—");
  const initialFirstAudio = parseSeconds(await page.locator("#first-audio").textContent());

  const saved = await bookmark(page);
  expect(saved).not.toBeNull();
  expect(saved.voice).toBe("jane");

  await expect.poll(async () => Number.parseInt(await page.locator("#progress").innerText(), 10), { timeout: 120_000 }).toBeGreaterThanOrEqual(2);
  const progressText = await page.locator("#progress").textContent();
  const underrunsText = await page.locator("#underruns").textContent();
  const bufferText = await page.locator("#buffer").textContent();
  expect(underrunsText).toBe("0");

  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveText("Paused");
  const pausedPos = (await bookmark(page)).positionSeconds;
  await page.waitForTimeout(350);
  expect((await bookmark(page)).positionSeconds).toBeCloseTo(pausedPos, 1);

  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveText("Playing");
  await page.screenshot({ path: test.info().outputPath("desktop-playing.png"), fullPage: true });
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
  await expect(page.getByRole("button", { name: "Read again", exact: true })).toBeEnabled();
  expect(await bookmark(page)).toBeNull();

  // Warm run on the same page (model already compiled in worker): must start in < 3.0s.
  await page.locator("#read-start").click();
  await expect(page.locator("#status")).toHaveText("Playing", { timeout: 30_000 });
  await expect(page.locator("#first-audio")).not.toHaveText("—");
  const warmFirstAudio = parseSeconds(await page.locator("#first-audio").textContent());
  const warmBuffer = await page.locator("#buffer").textContent();
  const warmUnderruns = await page.locator("#underruns").textContent();
  console.log("REAL BROWSER TTS METRICS", JSON.stringify({
    initialFirstAudio,
    warmFirstAudio,
    progress: progressText,
    buffer: bufferText,
    warmBuffer,
    underruns: underrunsText,
    warmUnderruns,
    modelResponses: modelStatuses.length,
  }));
  expect(warmFirstAudio).toBeLessThan(3.0);
  expect(warmUnderruns).toBe("0");
  expect(modelStatuses.every((item) => item.status === 200)).toBe(true);
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
  expect(errors).toEqual([]);
});

test("text normalization keeps original highlighted text at 1.5× speed", async ({ page }) => {
  const sample = "TL;DR: aim for 2-3x gains in 16 ms using VbD.";
  await page.goto("/");
  await page.locator("#voice-settings summary").click();
  await page.locator("#speed").selectOption("1.5");
  await expect(page.locator("#settings-summary")).toHaveText("Jane · 1.5×");
  await page.locator("#paste-fallback").click();
  await page.locator("#text").fill(sample);
  await page.locator("#read-start").click();
  await expect(page.locator("#status")).toHaveText("Playing", { timeout: 120_000 });
  await expect(page.locator("#article-body")).toHaveText(sample);
  await expect.poll(() => highlighted(page)).toEqual([sample]);
  await expect(page.locator("#status")).toHaveText("Finished", { timeout: 60_000 });
  expect(await bookmark(page)).toBeNull();
});

test("mobile real in-browser narration, stop/restart and natural completion", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.locator("#paste-fallback").click();
  await page.getByLabel("Extracted or pasted text").fill(paragraphs.join("\n\n"));
  await page.locator("#read-start").click();
  await expect(page.locator("#status")).toHaveText("Playing", { timeout: 120_000 });
  await page.locator("#diagnostics summary").click();
  await expect(page.locator("#first-audio")).not.toHaveText("—");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("mobile-playing.png"), fullPage: true });
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
  await expect(page.locator("#read-start")).toHaveText("Read again");
  await page.screenshot({ path: test.info().outputPath("mobile-stopped.png"), fullPage: true });
  await page.locator("#paste-fallback").click();
  await page.getByLabel("Extracted or pasted text").fill("This is a short test of the article reader. Thank you for listening.");
  await page.locator("#read-start").click();
  await expect(page.locator("#status")).toHaveText("Finished", { timeout: 60_000 });
  expect(await bookmark(page)).toBeNull();
});

test("reload and a reopened tab restore saved reading paused; explicit Resume only", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const article = {
    title: "A recoverable listening session",
    byline: "Extraction fixture",
    url: "https://example.com/recovery",
    text: paragraphs.join("\n\n"),
  };
  let extractions = 0;
  await page.route("**/api/article", (route) => {
    extractions++;
    return route.fulfill({ json: article });
  });

  await page.goto("/");
  await page.locator("#voice-settings summary").click();
  await page.locator("#voice").selectOption("michael");
  await page.locator("#speed").selectOption("1.2");
  await page.locator("#url").fill(article.url);
  await page.locator("#read-url").click();
  await expect(page.locator("#status")).toHaveText("Playing", { timeout: 120_000 });
  await page.waitForTimeout(500);
  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveText("Paused");
  const saved = await bookmark(page);
  expect(saved).not.toBeNull();
  expect(saved.voice).toBe("michael");
  expect(saved.speed).toBe(1.2);
  expect(saved.positionSeconds).toBeGreaterThan(0);

  await page.reload();
  await expect(page.locator("#status")).toHaveText("Saved recording ready. Press Resume.", { timeout: 30_000 });
  await expect(page.locator("#pause")).toHaveText("Resume");
  await expect(page.locator("#pause")).toBeEnabled();
  await expect(page.locator("#text")).toHaveValue(article.text);
  await expect(page.locator("#article-title")).toHaveText(article.title);
  await expect(page.locator("#article-body")).toHaveText(article.text);
  await expect(page.locator("#byline")).toHaveText(article.byline);
  await expect(page.locator("#url")).toHaveValue(article.url);
  await expect(page.locator("#voice")).toHaveValue("michael");
  await expect(page.locator("#speed")).toHaveValue("1.2");
  await expect(page.locator("#settings-summary")).toHaveText("Michael · 1.2×");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.waitForTimeout(400);
  await expect(page.locator("#status")).toHaveText("Saved recording ready. Press Resume.");
  await page.screenshot({ path: test.info().outputPath("mobile-recovered.png"), fullPage: true });

  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveText("Playing", { timeout: 60_000 });
  await page.locator("#pause").click();
  await expect(page.locator("#status")).toHaveText("Paused");
  const reopenedPosition = (await bookmark(page)).positionSeconds;
  expect(reopenedPosition).toBeGreaterThan(0);

  const context = page.context();
  await page.close();
  const reopened = await context.newPage();
  await reopened.goto("/");
  await expect(reopened.locator("#status")).toHaveText("Saved recording ready. Press Resume.");
  expect((await bookmark(reopened)).positionSeconds).toBeCloseTo(reopenedPosition, 1);
  await expect(reopened.locator("#article-body")).toHaveText(article.text);
  expect(extractions).toBe(1);
  await reopened.locator("#stop").click();
  await expect(reopened.locator("#status")).toHaveText("Stopped");
  expect(await reopened.evaluate((key) => localStorage.getItem(key), BOOKMARK_KEY)).toBeNull();
});

test("private URL is blocked and extraction failure can recover with pasted text", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Webpage URL").fill("http://127.0.0.1/secret");
  await page.getByRole("button", { name: "Read", exact: true }).click();
  await expect(page.locator("#status")).toContainText("not allowed");
  await expect(page.locator("#read-url")).toBeEnabled();
  await expect(page.locator("#fallback-advice")).toBeVisible();
  await expect(page.locator("#article-panel")).toBeHidden();
  await page.locator("#paste-fallback").click();
  await page.getByLabel("Extracted or pasted text").fill("An article can still be pasted here after a failed extraction.");
  await page.locator("#read-start").click();
  await expect(page.locator("#status")).toHaveText("Playing", { timeout: 120_000 });
  await page.locator("#stop").click();
  await expect(page.locator("#status")).toHaveText("Stopped");
});
