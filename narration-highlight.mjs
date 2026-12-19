// Highlights the sentence being narrated. `container` must hold exactly the narrated text as one
// text node: sentence ranges are offsets into it. Uses the CSS Custom Highlight API, so the text
// stays a single node; browsers without it simply show no highlight.
export class NarrationHighlight {
  constructor({ container, audio, position, name = "narration", followPauseMs = 5000, now = () => performance.now() }) {
    Object.assign(this, { container, audio, position, followPauseMs, now });
    this.sentences = [];
    this.timings = [];
    this.index = -1;
    this.followPausedUntil = 0;
    this.playing = false;
    this.frame = null;
    if (typeof Highlight === "function" && globalThis.CSS?.highlights) {
      this.highlight = new Highlight();
      CSS.highlights.set(name, this.highlight);
    }
    // Reading ahead or back pauses auto-follow; programmatic scrolling does not raise these events.
    const pauseFollow = () => { this.followPausedUntil = this.now() + this.followPauseMs; };
    for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) container.addEventListener(type, pauseFollow, { passive: true });
    this.tick = () => {
      this.update();
      this.frame = this.playing ? requestAnimationFrame(this.tick) : null;
    };
    if (audio) {
      audio.addEventListener("playing", () => this.setPlaying(true));
      for (const type of ["pause", "ended", "seeked", "timeupdate"]) {
        audio.addEventListener(type, () => this.update());
      }
    }
  }

  setPlaying(playing) {
    this.playing = Boolean(playing);
    if (this.playing && !this.frame) {
      this.frame = requestAnimationFrame(this.tick);
    } else if (!this.playing && this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    this.update();
  }

  // Timings and sentence ranges arrive separately (plan, chunk completion, recovery): always redraw.
  setTimeline(sentences, timings) {
    this.sentences = sentences;
    this.timings = timings;
    this.show(this.find(this.position()));
  }

  clear() {
    this.sentences = [];
    this.timings = [];
    this.show(-1);
  }

  // The timed sentence playing at `seconds` of the narration, or -1. Timings may be sparse after recovery.
  find(seconds) {
    const timings = this.timings;
    let low = 0;
    let high = timings.length - 1;
    while (low <= high && !timings[low]) low++;
    while (high >= low && !timings[high]) high--;
    if (low > high) return -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      let probe = middle;
      while (probe <= high && !timings[probe]) probe++;
      if (probe > high) {
        high = middle - 1;
        continue;
      }
      if (timings[probe][0] <= seconds) low = probe + 1;
      else high = middle - 1;
    }
    while (high >= 0 && !timings[high]) high--;
    const entry = timings[high];
    return high >= 0 && entry && seconds < entry[1] ? high : -1;
  }

  update() {
    const index = this.find(this.position());
    if (index !== this.index) this.show(index);
  }

  show(index) {
    this.index = index;
    if (!this.highlight) return;
    this.highlight.clear();
    const node = this.container.firstChild;
    const sentence = this.sentences[index];
    if (!sentence || node?.nodeType !== Node.TEXT_NODE || sentence[1] > node.length) return;
    const range = new Range();
    range.setStart(node, sentence[0]);
    range.setEnd(node, sentence[1]);
    this.highlight.add(range);
    this.follow(range);
  }

  // Keep the sentence in view inside the scrolling article body, never by scrolling the page.
  follow(range) {
    if (this.now() < this.followPausedUntil) return;
    const box = this.container.getBoundingClientRect();
    const sentence = range.getBoundingClientRect();
    if (!box.height || (sentence.top >= box.top + box.height * 0.1 && sentence.bottom <= box.bottom - box.height * 0.1)) return;
    this.container.scrollTo({
      top: this.container.scrollTop + sentence.top - box.top - box.height * 0.25,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }
}
