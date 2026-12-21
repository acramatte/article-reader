import { BrowserPlayer } from "./browser-player.mjs";
import { BrowserTtsEngine } from "./tts-engine.mjs";
import { NarrationHighlight } from "./narration-highlight.mjs";
import { controls, hasText, isActive, settle, status as playerStatus } from "./reader-mode.mjs";
import { PlaybackBookmark } from "./public/streaming-state.js";
import { loadTtsSettings } from "./public/tts-settings.js";
import { ArticleHistory, HISTORY_KEY } from "./public/article-history.js";

const bookmarkReady = Promise.resolve(new PlaybackBookmark());
const engine = new BrowserTtsEngine();
const articleHistory = new ArticleHistory();

const $ = (selector) => document.querySelector(selector);
const textArea = $("#text");
const status = $("#status");
const statusText = $("#status-text");
let narrator = null;
// The page's state lives here; the DOM is only written from it.
const reader = { mode: "landing", hasRead: false, ready: false };
let active = false; // The current narration has not ended.
let article = null; // Title, byline and URL of the extracted article the text came from; edits keep them.
let shown = null; // The text in the article panel, once it is visible.
let maxTextChars = 100_000;
let indicator = null;
let pauseAnimations = [];
const highlight = new NarrationHighlight({
  container: $("#article-body"),
  position: () => narrator?.position() ?? 0,
});

// The article panel always shows exactly the narrated text: sentence offsets address its text node.
// Pasted text has no title, byline or source of its own.
function showNarratedText(text) {
  setText($("#article-title"), article ? article.title : "Pasted text");
  if (article) {
    setText($("#byline"), article.byline);
    setText($("#source"), article.url);
    $("#source").href = article.url;
  }
  for (const element of [$("#byline"), $("#source").parentElement]) element.hidden = !article;
  setText($("#article-body"), shown = text);
  $("#article-panel").hidden = false;
  setText($("#editor-summary"), "Edit article text");
}

function renderControls() {
  const view = controls(reader, active);
  // Keep the same URL input mounted and focusable throughout the reveal.
  if ($("#url").readOnly !== view.locked) $("#url").readOnly = view.locked;
  for (const id of ["#paste-fallback", "#text"]) setDisabled($(id), view.locked);
  for (const id of ["#read-url", "#voice", "#speed"]) setDisabled($(id), !view.canStart);
  setDisabled($("#read-start"), !view.canReadText);
  setText($("#read-start"), view.readTextLabel);
  for (const id of ["#playback", "#listen-title"]) {
    if ($(id).hidden === view.playback) $(id).hidden = !view.playback;
  }
  if (!view.playback) $("#diagnostics").hidden = true;
  if ($("#fallback-advice").hidden === view.advice) $("#fallback-advice").hidden = !view.advice;
  $("#paste-fallback").classList.toggle("recommended", view.advice);
  // Opening an entry starts a narration, like Read; forgetting one only needs the narration to be over.
  for (const button of $("#history").querySelectorAll("button")) {
    setDisabled(button, button.classList.contains("history-open") ? !view.canStart : view.locked);
  }
}

// Newest first; each entry reopens the stored text without fetching the page again.
function renderHistory(entries) {
  $("#history").hidden = entries.length === 0;
  $("#history-list").replaceChildren(...entries.map((entry) => {
    const item = document.createElement("li");
    const open = document.createElement("button");
    open.type = "button";
    open.className = "history-open";
    open.dataset.url = entry.url;
    const title = document.createElement("span");
    title.className = "history-title";
    title.textContent = entry.title || entry.url;
    const meta = document.createElement("span");
    meta.className = "history-meta";
    const date = new Date(entry.fetchedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    meta.textContent = `${new URL(entry.url).hostname} · ${date}`;
    open.append(title, meta);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "history-remove";
    remove.dataset.remove = entry.url;
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove “${title.textContent}” from history`);
    item.append(open, remove);
    return item;
  }));
  renderControls();
}

function openHistory(url) {
  if (active || !reader.ready) return;
  const entry = articleHistory.get(url);
  if (!entry) {
    renderHistory(articleHistory.list());
    showFeedback("That article is no longer in your history.");
    return;
  }
  article = { title: entry.title, byline: entry.byline, url: entry.url };
  $("#url").value = entry.url;
  textArea.value = entry.text;
  // Read first: it moves focus from the entry to Stop before the list re-renders and collapses.
  read(false);
  revealWorkspace();
  renderHistory(articleHistory.remember(entry));
}

function revealWorkspace() {
  $("#history").open = false;
  $("#workspace").hidden = false;
  $("#reader").classList.add("is-revealed");
}

function openFallback() {
  if (active) return;
  reader.mode = "editing";
  $("#listening-card").hidden = false;
  revealWorkspace();
  $("#editor").open = true;
  $("#paste-fallback").setAttribute("aria-expanded", "true");
  if (shown === null) setText($("#editor-summary"), "Paste article text");
  renderControls();
  textArea.focus({ preventScroll: true });
}

async function post(path, body, signal) {
  const response = await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw new Error(problem.error || `Request failed (HTTP ${response.status}). Is the app backend running?`);
  }
  return response;
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function setDisabled(element, disabled) {
  if (element.disabled !== disabled) element.disabled = disabled;
}

function showFeedback(message) {
  $("#listening-card").hidden = false;
  setText(statusText, message);
  setIndicator(null);
}

function setIndicator(next) {
  if (next === indicator) return;
  // Capture the visible frame before removing the playback CSS animations.
  const fallingBars = next === "paused" && indicator === "playing" && !matchMedia("(prefers-reduced-motion: reduce)").matches
    ? [...status.querySelectorAll(".status-equalizer span")].map((bar) => ({ bar, clip: getComputedStyle(bar).clipPath })) : [];
  for (const animation of pauseAnimations) animation.cancel();
  for (const name of ["busy", "playing", "paused"]) status.classList.toggle(`is-${name}`, name === next);
  pauseAnimations = fallingBars.map(({ bar, clip }) => bar.animate(
    [{ clipPath: clip }, { clipPath: "inset(12px 0px 0px)" }],
    { duration: 450, easing: "ease-out" },
  ));
  indicator = next;
}

function render(update) {
  $("#listening-card").hidden = false;
  active = isActive(update);
  reader.mode = settle(reader.mode, update);
  if (active) highlight.setPlaying(!update.paused);
  else {
    highlight.setPlaying(false);
    highlight.clear();
  }
  renderControls();
  const view = playerStatus(reader.mode, update);
  setDisabled($("#stop"), !view.canStop);
  setDisabled($("#pause"), !view.canPause);
  setText($("#pause"), view.pauseLabel);
  setText(statusText, view.text);
  setIndicator(view.indicator);
  $("#recovery-note").hidden = !update.warning;
  if (update.warning) setText($("#recovery-note"), update.warning);
  setText($("#buffer"), `${update.bufferedSeconds.toFixed(1)} s`);
  setText($("#progress"), `${update.completed} / ${update.total}`);
  setText($("#first-audio"), update.firstAudioSeconds === null ? "—" : `${update.firstAudioSeconds.toFixed(2)} s`);
  setText($("#underruns"), String(update.underruns));
}

function read(fromUrl) {
  if (active || !reader.ready) return;
  const input = fromUrl ? $("#url").value.trim() : textArea.value.trim();
  if (!input) { showFeedback(fromUrl ? "Enter a webpage URL first." : "Enter some text first."); return; }
  if (!fromUrl && input.length > maxTextChars) {
    showFeedback(`Narration supports at most ${maxTextChars.toLocaleString("en-US")} characters.`);
    return;
  }
  if (!globalThis.AudioContext && !globalThis.webkitAudioContext) {
    showFeedback("This browser does not support Web Audio playback.");
    return;
  }
  const voice = $("#voice").value;
  const speed = Number($("#speed").value);
  try {
    narrator?.dispose();
    highlight.setPlaying(false);
    highlight.clear();
    let narrated = input;
    const session = new BrowserPlayer({
      engine,
      audio: $("#narration-audio"),
      bookmarkReady,
      onUpdate: (update) => { if (narrator === session) render(update); },
      onTimeline: () => {
        if (narrator !== session) return;
        // Pasted text moves from the editor to the article panel once the narration plan is ready.
        if (shown !== narrated) {
          showNarratedText(narrated);
          $("#editor").open = false;
        }
        highlight.setTimeline(session.sentences, session.timings);
      },
    });
    const trigger = document.activeElement;
    narrator = session;
    reader.mode = fromUrl ? "fetching" : "text";
    if (!fromUrl) reader.hasRead = true;
    // Unlock audio synchronously inside the user gesture before any await (required on iOS Safari / Android Brave).
    session.unlockAudio();
    $("#diagnostics").hidden = false;
    render({ state: "loading", paused: false, bufferedSeconds: 0, completed: 0, total: 0, firstAudioSeconds: null, underruns: 0 });
    if (trigger === $("#read-url") || trigger === $("#read-start") || $("#history-list").contains(trigger)) {
      $("#stop").focus({ preventScroll: true });
    }
    void session.start(async (signal) => {
      let text = input;
      if (fromUrl) {
        const extracted = await (await post("/api/article", { url: input }, signal)).json();
        signal.throwIfAborted();
        if (extracted.text.length > maxTextChars) {
          throw new Error(`Narration supports at most ${maxTextChars.toLocaleString("en-US")} characters.`);
        }
        textArea.value = text = extracted.text;
        article = { title: extracted.title, byline: extracted.byline, url: extracted.url };
        renderHistory(articleHistory.remember({ ...article, text }));
        reader.mode = "article";
        reader.hasRead = true;
        showNarratedText(text);
        revealWorkspace();
        $("#editor").open = false;
        $("#paste-fallback").setAttribute("aria-expanded", "false");
      } else if (article) showNarratedText(text);
      narrated = text;
      return {
        text, voice, speed,
        title: article ? article.title.slice(0, 200) : "Pasted text",
        byline: article ? article.byline.slice(0, 500) : "",
        sourceUrl: article ? article.url : "",
      };
    });
  } catch (error) { showFeedback(error.message); }
}

const compactViewport = window.matchMedia("(max-width: 520px)");
const desktopUrlPlaceholder = $("#url").placeholder;
function updateUrlPlaceholder() {
  $("#url").placeholder = compactViewport.matches ? "Paste a link…" : desktopUrlPlaceholder;
}
compactViewport.addEventListener("change", updateUrlPlaceholder);
updateUrlPlaceholder();

$("#url-form").addEventListener("submit", (event) => { event.preventDefault(); read(true); });
$("#read-start").addEventListener("click", () => read(false));
$("#paste-fallback").addEventListener("click", openFallback);
$("#history-list").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button || active) return;
  if (button.dataset.url) { openHistory(button.dataset.url); return; }
  // The next row's × slides under the pointer: a double click must not remove it too.
  if (event.detail > 1) return;
  const index = [...$("#history-list").children].indexOf(button.closest("li"));
  renderHistory(articleHistory.remove(button.dataset.remove));
  const next = $("#history-list").children[Math.min(index, $("#history-list").children.length - 1)];
  (next ? next.querySelector(".history-open") : $("#url")).focus();
});
$("#history-clear").addEventListener("click", () => {
  if (active) return;
  renderHistory(articleHistory.clear());
  $("#url").focus();
});
// Another tab saved, removed or cleared entries (a null key means it cleared all of localStorage).
window.addEventListener("storage", (event) => {
  if (event.key === HISTORY_KEY || event.key === null) renderHistory(articleHistory.list());
});
$("#editor").addEventListener("toggle", () => {
  const expanded = String($("#editor").open);
  if ($("#paste-fallback").getAttribute("aria-expanded") !== expanded) $("#paste-fallback").setAttribute("aria-expanded", expanded);
});
textArea.addEventListener("input", () => {
  if (active) return;
  reader.mode = "editing";
  if (shown !== null) setText($("#article-body"), shown = textArea.value);
  renderControls();
});
function updateSettingsSummary() {
  const selection = `${$("#voice").selectedOptions[0].textContent} · ${$("#speed").selectedOptions[0].textContent}`;
  setText($("#settings-summary"), selection);
  $("#voice-settings summary").setAttribute("aria-label", `Voice and speed: ${selection}`);
}
$("#voice").addEventListener("change", () => {
  updateSettingsSummary();
  if (reader.ready) engine.preload($("#voice").value);
});
$("#speed").addEventListener("change", updateSettingsSummary);
renderHistory(articleHistory.list());
$("#history").open = $("#workspace").hidden;
$("#pause").addEventListener("click", () => void narrator?.togglePause());
$("#stop").addEventListener("click", async () => {
  await narrator?.shutdown();
  $(hasText(reader.mode) ? "#read-start" : "#read-url").focus({ preventScroll: true });
});
window.addEventListener("pagehide", () => narrator?.savePosition(true));
document.addEventListener("visibilitychange", () => { if (document.hidden) narrator?.savePosition(true); });

const recovery = new BrowserPlayer({
  engine,
  audio: $("#narration-audio"),
  bookmarkReady,
  onUpdate: (update) => { if (narrator === recovery) render(update); },
  onTimeline: () => { if (narrator === recovery) highlight.setTimeline(recovery.sentences, recovery.timings); },
  onRestore: (content) => {
    if (narrator !== recovery) return;
    reader.mode = content.sourceUrl ? "article" : "text";
    reader.hasRead = true;
    textArea.value = content.text;
    if ([...$("#voice").options].some((option) => option.value === content.voice)) {
      $("#voice").value = content.voice;
    }
    $("#speed").value = String(content.speed);
    updateSettingsSummary();
    if (content.sourceUrl) {
      $("#url").value = content.sourceUrl;
      article = { title: content.title, byline: content.byline, url: content.sourceUrl };
    }
    showNarratedText(content.text);
    $("#diagnostics").hidden = false;
    revealWorkspace();
  },
});
narrator = recovery;
void loadTtsSettings($("#voice")).then(async (tts) => {
  if (Number.isInteger(tts.maxTextChars) && tts.maxTextChars > 0) maxTextChars = tts.maxTextChars;
  engine.configure(tts);
  reader.ready = true;
  updateSettingsSummary();
  renderControls();
  // Recovery must set the saved voice only after its option exists.
  const restored = await recovery.restore();
  if (!restored && narrator === recovery && recovery.bookmark.warning) showFeedback(recovery.bookmark.warning);
  // Silently warm up the selected voice model in the background so playback starts almost instantly.
  if ($("#voice").value) engine.preload($("#voice").value);
}).catch((error) => {
  if (narrator !== recovery) return;
  if (!reader.ready) {
    setText($("#settings-summary"), "Voices unavailable");
    $("#voice-settings summary").setAttribute("aria-label", "Voice and speed: voices unavailable");
  }
  showFeedback(`${error.message} Reload to retry.`);
});
