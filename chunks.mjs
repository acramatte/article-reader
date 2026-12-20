import { prepareSpeech } from "./speech-text.mjs";

const spoken = /[\p{L}\p{N}]/u;
const space = /\s/;
// Intl.Segmenter has no abbreviation suppressions: keep "Mr. Smith" and "J. K. Rowling" together.
const title = /(?:^|[\s(«“"'])(?:Mr|Mrs|Ms|Dr|Prof|St|Sr|Jr|Mt|Mme|Mlle|Mgr|\p{Lu})\.$/u;

function trimmed(text, start, end) {
  while (start < end && space.test(text[start])) start++;
  while (end > start && space.test(text[end - 1])) end--;
  return [start, end];
}

function* paragraphs(text) {
  let start = 0;
  for (const match of text.matchAll(/\n\s*\n/g)) {
    yield trimmed(text, start, match.index);
    start = match.index + match[0].length;
  }
  yield trimmed(text, start, text.length);
}

// Single-spaced text of a trimmed range, with the source index of each of its characters.
function normalized(text, start, end) {
  let value = "";
  const index = [];
  for (let i = start; i < end; i++) {
    if (space.test(text[i])) {
      if (space.test(text[i - 1])) continue;
      value += " ";
    } else value += text[i];
    index.push(i);
  }
  return { value, index };
}

// Sentences are the highlight units: source ranges of `original`, in narration order, with their
// spoken length. Chunks are the synthesis requests: whole sentences of the speech text (see
// speech-text.mjs) packed up to the limits, never across paragraphs. The first request stays small.
// A sentence longer than a chunk is split at words (or hard), and each piece becomes its own
// sentence. Punctuation-only fragments stay with a neighbor or are not narrated.
export function planNarration(original, { language = "en", firstLimit = 220, limit = 500, packLimit } = {}) {
  if (!Number.isInteger(firstLimit) || !Number.isInteger(limit) || firstLimit < 1 || limit < 1) {
    throw new Error("Chunk limits must be positive integers.");
  }
  if (packLimit !== undefined && (!Number.isInteger(packLimit) || packLimit < 1)) {
    throw new Error("Chunk limits must be positive integers.");
  }
  const { text, source } = prepareSpeech(original, { language });
  const segmenter = new Intl.Segmenter(language, { granularity: "sentence" });
  const sentences = [];
  const chunks = [];
  let current = null;
  const capacity = () => chunks.length === 0 ? firstLimit : limit;
  const packCapacity = () => packLimit === undefined ? capacity() : Math.min(capacity(), packLimit);
  const flush = (paragraphEnd = false) => {
    if (current) {
      if (paragraphEnd) current.paragraphEnd = true;
      chunks.push(current);
    }
    current = null;
  };
  const add = (start, end, value) => {
    if (!spoken.test(value)) return;
    if (current && current.text.length + 1 + value.length > packCapacity()) flush();
    [start, end] = source(start, end);
    sentences.push({ start, end, length: value.length });
    if (current) {
      current.text += ` ${value}`;
      current.sentences.push(sentences.length - 1);
    } else current = { text: value, sentences: [sentences.length - 1] };
  };
  for (const [start, end] of paragraphs(text)) {
    flush(true);
    const ranges = [];
    for (const { index, segment } of segmenter.segment(text.slice(start, end))) {
      const range = trimmed(text, start + index, start + index + segment.length);
      if (range[0] === range[1]) continue;
      const previous = ranges.at(-1);
      if (previous && (!spoken.test(text.slice(...range)) || !spoken.test(text.slice(...previous)) ||
          title.test(text.slice(...previous)))) previous[1] = range[1];
      else ranges.push(range);
    }
    for (const range of ranges) {
      const { value, index } = normalized(text, ...range);
      if (current && current.text.length + 1 + value.length > packCapacity()) flush();
      // Advance an offset: re-slicing the remainder for every piece was quadratic in sentence length.
      let at = 0;
      while (value.length - at > capacity()) {
        const cap = capacity();
        const slice = value.slice(at, at + cap + 1);
        let cut = -1;
        const minClauseCut = Math.floor(cap * 0.4);
        for (const match of slice.matchAll(/[;:,—–]\s/g)) {
          const end = match.index + 1;
          if (end >= minClauseCut && end <= cap) cut = end;
        }
        if (cut <= 0) {
          const spaceCut = slice.lastIndexOf(" ");
          cut = spaceCut;
          while (cut > 0 && title.test(slice.slice(0, cut))) {
            cut = slice.lastIndexOf(" ", cut - 1);
          }
          if (cut <= 0) cut = spaceCut;
        }
        if (cut <= 0) cut = cap;
        add(index[at], index[at + cut - 1] + 1, value.slice(at, at + cut));
        flush();
        at += value[at + cut] === " " ? cut + 1 : cut;
      }
      add(index[at], index.at(-1) + 1, value.slice(at));
    }
  }
  flush(true);
  return { sentences, chunks };
}

export function chunkText(text, options) {
  return planNarration(text, options).chunks.map(chunk => chunk.text);
}
