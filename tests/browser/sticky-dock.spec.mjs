import { test, expect } from "./csp-fixture.mjs";
import { mockNarration } from "./narration-fixture.mjs";

const longArticle = {
  title: "Designing quiet reading interfaces",
  byline: "Sticky dock fixture",
  url: "https://example.com/long-article",
  text: Array.from(
    { length: 24 },
    (_, i) => `Paragraph ${i + 1}. Good audio controls stay within easy reach without competing with the article text you are reading or interrupting your place on the page.`,
  ).join("\n\n"),
};

for (const [width, reducedMotion] of [[1280, "no-preference"], [390, "no-preference"], [320, "no-preference"], [390, "reduce"]]) {
  test(`dock stays hidden on landing, animates in, and adopts voice settings: ${width}px, ${reducedMotion}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion });
    await mockNarration(page);
    await page.goto("/");

    const card = page.locator("#listening-card");
    const voiceSettings = page.locator("#voice-settings");
    await expect(card).toBeHidden();
    expect(await voiceSettings.evaluate((el) => el.closest(".source-utilities") !== null)).toBe(true);

    await page.locator("#voice-settings summary").click();
    await page.locator("#voice").selectOption("michael");
    await page.locator("#speed").selectOption("1.2");
    await expect(voiceSettings).toHaveAttribute("open", "");
    await expect(page.locator("#settings-summary")).toHaveText("Michael · 1.2×");

    await page.locator("#paste-fallback").click();
    await expect(card).toBeVisible();

    const reveal = await card.evaluate((el) => ({
      animationName: getComputedStyle(el).animationName,
      position: getComputedStyle(el).position,
      docked: el.querySelector("#voice-settings") !== null,
      open: el.querySelector("#voice-settings").open,
      overflow: document.documentElement.scrollWidth > innerWidth,
    }));
    expect(reveal.position).toBe("sticky");
    expect(reveal.docked).toBe(true);
    expect(reveal.open).toBe(false);
    expect(reveal.overflow).toBe(false);
    expect(reveal.animationName).toBe(reducedMotion === "reduce" ? "none" : "dock-arrival");
    await expect(page.locator("#settings-summary")).toHaveText("Michael · 1.2×");
    await expect(page.locator("#voice")).toBeHidden();
  });
}

for (const [width, height] of [[1280, 720], [390, 844], [320, 640]]) {
  test(`sticky dock stays reachable while scrolling and never occludes footer: ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.route("**/api/article", (route) => route.fulfill({ json: longArticle }));
    const fixture = await mockNarration(page, { seconds: 60 });
    await page.goto("/");
    await page.locator("#url").fill(longArticle.url);
    await page.locator("#read-url").click();
    await expect(page.locator("#status")).toHaveText("Playing");
    await expect(page.locator("#article-title")).toHaveText(longArticle.title);

    // Expand the editor so the document scrolls substantially past the viewport.
    await page.locator("#editor-summary").click();
    await expect(page.locator("#text")).toBeVisible();

    const card = page.locator("#listening-card");
    await expect(card).toBeVisible();
    await page.waitForTimeout(400); // Wait for dock-arrival and article-arrival animations to settle.

    const checkPinned = async () => {
      const box = await card.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, innerHeight: window.innerHeight, position: getComputedStyle(el).position };
      });
      expect(box.position).toBe("sticky");
      expect(box.top).toBeGreaterThanOrEqual(0);
      expect(box.bottom).toBeLessThanOrEqual(box.innerHeight + 1);
      expect(box.bottom).toBeGreaterThanOrEqual(box.innerHeight - 36);
    };

    const maxScroll = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    expect(maxScroll).toBeGreaterThan(150);

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await checkPinned();

    await page.evaluate((y) => window.scrollTo({ top: y, behavior: "instant" }), Math.round(maxScroll / 2));
    await checkPinned();
    if (width >= 390) {
      await page.screenshot({ path: test.info().outputPath(`dock-scrolled-${width}x${height}.png`) });
    }
    await page.locator("#pause").click();
    await expect(page.locator("#status")).toHaveText("Paused");
    await page.locator("#pause").click();
    await expect(page.locator("#status")).toHaveText("Playing");

    await page.evaluate((y) => window.scrollTo({ top: y, behavior: "instant" }), maxScroll);
    await checkPinned();
    const layout = await page.evaluate(() => {
      const editor = document.getElementById("editor").getBoundingClientRect();
      const footer = document.querySelector("footer").getBoundingClientRect();
      const dock = document.getElementById("listening-card").getBoundingClientRect();
      return {
        editorBottom: editor.bottom,
        footerBottom: footer.bottom,
        dockTop: dock.top,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    });
    expect(layout.overflow).toBe(false);
    expect(layout.editorBottom).toBeLessThanOrEqual(layout.dockTop + 1);
    expect(layout.footerBottom).toBeLessThanOrEqual(layout.dockTop + 1);

    // Stop from scrolled position, adjust voice & speed inside the dock, and restart.
    await page.locator("#stop").click();
    await expect(page.locator("#status")).toHaveText("Stopped");
    await page.locator("#voice-settings summary").click();
    await expect(page.locator("#voice")).toBeVisible();
    await expect(page.locator("#speed")).toBeVisible();
    const controlsInView = await page.evaluate(() => {
      const voice = document.getElementById("voice").getBoundingClientRect();
      const speed = document.getElementById("speed").getBoundingClientRect();
      return { voiceBottom: voice.bottom, speedBottom: speed.bottom, innerHeight: window.innerHeight };
    });
    expect(controlsInView.voiceBottom).toBeLessThanOrEqual(controlsInView.innerHeight + 1);
    expect(controlsInView.speedBottom).toBeLessThanOrEqual(controlsInView.innerHeight + 1);

    await page.locator("#voice").selectOption("estelle");
    await page.locator("#speed").selectOption("1.5");
    await expect(page.locator("#settings-summary")).toHaveText("Estelle · 1.5×");
    if (width >= 390) {
      await page.screenshot({ path: test.info().outputPath(`dock-settings-open-${width}x${height}.png`) });
    }
    await page.locator("#read-start").click();
    await expect(page.locator("#voice-settings")).not.toHaveAttribute("open", "");
    await expect(page.locator("#status")).toHaveText("Playing");
    expect(fixture.requests.at(-1)).toMatchObject({ voice: "estelle", speed: 1.5 });
    await page.locator("#stop").click();
    await expect(page.locator("#status")).toHaveText("Stopped");
  });
}
