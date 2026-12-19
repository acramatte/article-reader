import { test, expect } from "./csp-fixture.mjs";

const voices = [
  { value: "jane", name: "Jane", group: "American English · Female" },
  { value: "michael", name: "Michael", group: "American English · Male" },
  { value: "estelle", name: "Estelle", group: "French · Female" },
];

test("reader exposes the three language-labelled in-browser Pocket TTS voices", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#voice option")).toHaveCount(3);
  await expect(page.locator("#voice")).toBeEnabled();
  await page.locator("#voice-settings summary").click();
  await page.screenshot({ path: test.info().outputPath("voices-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 320, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("voices-mobile.png"), fullPage: true });
  expect(await page.locator("#voice option").evaluateAll((options) => options.map((option) => ({
    value: option.value, name: option.textContent, group: option.parentElement.label,
  })))).toEqual(voices);
  for (const { value, name } of voices) {
    await page.locator("#voice").selectOption(value);
    await expect(page.locator("#voice")).toHaveValue(value);
    await expect(page.locator("#settings-summary")).toHaveText(`${name} · 1×`);
  }
});

test("loading or unavailable speech settings keep narration disabled without a fallback catalog", async ({ page }) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/config", async (route) => {
    await pending;
    return route.fulfill({ status: 503, json: { error: "Unavailable" } });
  });
  await page.goto("/");
  try {
    await expect(page.locator("#read-url")).toBeDisabled();
    await expect(page.locator("#voice option")).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.locator("#status-text")).toContainText("Reload to retry");
  await expect(page.locator("#read-url")).toBeDisabled();
  await expect(page.locator("#voice")).toBeDisabled();
  await expect(page.locator("#voice option")).toHaveCount(0);
  await expect(page.locator("#settings-summary")).toHaveText("Voices unavailable");
  await page.locator("#paste-fallback").click();
  await page.locator("#text").fill("Text can be edited while speech settings are unavailable.");
  await expect(page.locator("#read-start")).toBeDisabled();
});

for (const { value, name, group } of voices.slice(1)) {
  test(`${name} produces real playable in-browser speech via /api/models/*`, async ({ page }) => {
    const modelUrls = [];
    page.on("response", (response) => {
      const pathname = new URL(response.url()).pathname;
      if (pathname.startsWith("/api/models/")) {
        modelUrls.push({ pathname, status: response.status() });
      }
    });
    await page.goto("/");
    await page.locator("#voice-settings summary").click();
    await page.locator("#voice").selectOption(value);
    await expect(page.locator("#settings-summary")).toHaveText(`${name} · 1×`);
    await page.locator("#paste-fallback").click();
    const text = group.startsWith("French")
      ? "Bonjour, cet article est lu en français. Nous pouvons écouter cette histoire avec une voix française."
      : "Hello, this article is read in English. We can listen to this story with an American male voice.";
    await page.locator("#text").fill(text);
    await page.locator("#read-start").click();
    await expect(page.locator("#status")).toHaveText("Playing", { timeout: 120_000 });
    await page.locator("#diagnostics summary").click();
    await expect(page.locator("#first-audio")).not.toHaveText("—");
    const firstAudio = await page.locator("#first-audio").textContent();
    const bufferText = await page.locator("#buffer").textContent();
    console.log("VOICE REAL METRICS", JSON.stringify({ voice: value, firstAudio, buffer: bufferText, modelResponses: modelUrls.length }));
    expect(modelUrls.some((item) => item.pathname.includes(`/${value}.bin`) && item.status === 200)).toBe(true);
    await page.waitForTimeout(400);
    await page.locator("#stop").click();
    await expect(page.locator("#status")).toHaveText("Stopped");
  });
}
