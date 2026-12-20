import { test } from "node:test";
import assert from "node:assert/strict";
import { SentencePieceTokenizer, classifyBoundary, prepareBundleText, splitByTokenBudget } from "../sentencepiece.mjs";

function makeTokenizer() {
  return new SentencePieceTokenizer({
    unk: 0,
    byte_fallback: true,
    add_dummy_prefix: true,
    remove_extra_whitespaces: false,
    pieces: [
      ["<unk>", 0, 2],
      ["<s>", 0, 3],
      ["</s>", 0, 3],
      ["<0x20>", 0, 6],
      ["<0xC3>", 0, 6],
      ["<0xA9>", 0, 6],
      ["\u2581", -2.0, 1],
      ["\u2581hello", -1.0, 1],
      ["\u2581world", -1.0, 1],
      ["\u2581he", -2.5, 1],
      ["llo", -2.5, 1],
      [".", -1.5, 1],
      [",", -1.5, 1],
      ["!", -1.5, 1],
      ["a", -2.0, 1],
      ["b", -2.0, 1],
    ],
  });
}

test("SentencePieceTokenizer prefers highest-scoring Unigram segmentation with dummy prefix and byte fallback", () => {
  const tokenizer = makeTokenizer();
  assert.deepEqual(tokenizer.encode("hello world."), [7, 8, 11]);
  // "é" (UTF-8: C3 A9) is missing from pieces so byte fallback emits <0xC3>, <0xA9>.
  assert.deepEqual(tokenizer.encode("é"), [6, 4, 5]);
  assert.deepEqual(tokenizer.encode(""), []);
});

test("prepareBundleText applies bundle rules and computes framesAfterEos", () => {
  const rules = {
    remove_semicolons: true,
    append_terminal_punctuation: true,
    capitalize_first_letter: true,
    pad_with_spaces_for_short_inputs: false,
    replace_characters: { "’": "'", "«": "", "»": "" },
  };
  assert.deepEqual(prepareBundleText("«bonsoir; l’ami»", rules), {
    text: "Bonsoir, l'ami.",
    framesAfterEos: 5, // <= 4 words
  });
  assert.deepEqual(prepareBundleText("one two three four five six!", rules), {
    text: "One two three four five six!",
    framesAfterEos: 3, // > 4 words
  });
  assert.deepEqual(prepareBundleText("hello", rules, 7), {
    text: "Hello.",
    framesAfterEos: 7,
  });
  assert.deepEqual(prepareBundleText("   ", rules), { text: "", framesAfterEos: 3 });
});

test("splitByTokenBudget keeps chunks within maxTokens and prefers punctuation boundaries", () => {
  const tokenizer = makeTokenizer();
  const short = splitByTokenBudget("hello world.", tokenizer, {}, 10);
  assert.deepEqual(short, ["hello world."]);

  const long = "hello world, hello world, hello world, hello world, hello world.";
  const pieces = splitByTokenBudget(long, tokenizer, {}, 6);
  assert.ok(pieces.length > 2);
  for (const piece of pieces) {
    assert.ok(tokenizer.encode(piece).length <= 6, `piece exceeded budget: ${piece}`);
  }
  assert.equal(pieces.join(" "), long);

  // Unspaced string falls back to hard midpoint splitting.
  const solid = "abababababab";
  const hardPieces = splitByTokenBudget(solid, tokenizer, {}, 4);
  assert.ok(hardPieces.length > 1);
  assert.equal(hardPieces.join(""), solid);
});

test("SentencePieceTokenizer adds dummy prefix even when input starts with U+2581", () => {
  const tokenizer = makeTokenizer();
  // "\u2581" is id 6, "\u2581hello" is id 7. Adding the dummy prefix turns "\u2581hello" into "\u2581\u2581hello".
  assert.deepEqual(tokenizer.encode("\u2581hello"), [6, 7]);
});

test("prepareBundleText matches pocket-tts 3.3.0 trailing punctuation, quote, and cleanup rules", () => {
  const enRules = {
    remove_semicolons: false,
    append_terminal_punctuation: true,
    capitalize_first_letter: true,
    pad_with_spaces_for_short_inputs: false,
    replace_characters: {},
  };
  assert.equal(
    prepareBundleText('She looked up and said, "I\'m done."', enRules).text,
    'She looked up and said, "I\'m done."',
  );
  for (const weak of [",", ";", ":", "-", "\u2013", "\u2014"]) {
    assert.equal(
      prepareBundleText(`...without missing a single session${weak}`, enRules).text,
      "...without missing a single session.",
      `weak trailing punctuation: ${weak}`,
    );
  }
  assert.equal(
    prepareBundleText('He said, "wait,"', enRules).text,
    'He said, "wait."',
  );

  const frRules = {
    remove_semicolons: true,
    append_terminal_punctuation: true,
    capitalize_first_letter: true,
    pad_with_spaces_for_short_inputs: false,
    replace_characters: {
      "\"": "",
      "\u201c": "",
      "\u201d": "",
      "\u00ab": "",
      "\u00bb": "",
      "(": "",
      ")": "",
      "[": "",
      "]": "",
      "\u2018": "'",
      "\u2019": "'",
      ":": ",",
    },
  };
  assert.equal(
    prepareBundleText("\u00ab Vraiment ? \u00bb, demanda-t-il.", frRules).text,
    "Vraiment ? demanda-t-il.",
  );
  assert.equal(
    prepareBundleText("Bonjour : ça va ; oui", frRules).text,
    "Bonjour , ça va , oui.",
  );
});

test("classifyBoundary and boundary-aware prepareBundleText preserve clause and continuation prosody", () => {
  assert.equal(classifyBoundary("Done."), "terminal");
  assert.equal(classifyBoundary('She said, "wait!"'), "terminal");
  assert.equal(classifyBoundary("First clause,"), "clause");
  assert.equal(classifyBoundary("Examining the results:"), "clause");
  assert.equal(classifyBoundary("A split right in the middle"), "continuation");

  const enRules = {
    remove_semicolons: false,
    append_terminal_punctuation: true,
    capitalize_first_letter: true,
    pad_with_spaces_for_short_inputs: false,
    replace_characters: {},
  };
  assert.equal(
    prepareBundleText("when we moved the model,", enRules, 1, { preserveBoundary: true, continuation: false }).text,
    "When we moved the model,",
  );
  assert.equal(
    prepareBundleText("yet listeners noticed pauses.", enRules, 2, { preserveBoundary: false, continuation: true }).text,
    "yet listeners noticed pauses.",
  );
  assert.equal(
    prepareBundleText("split mid phrase", enRules, 1, { preserveBoundary: true, continuation: true }).text,
    "split mid phrase",
  );
  // Terminal boundaries still receive normal punctuation and capitalization when not a continuation.
  assert.equal(
    prepareBundleText("final clause", enRules, 2, { preserveBoundary: false, continuation: false }).text,
    "Final clause.",
  );
});

test("splitByTokenBudget greedily packs sentences and clauses without splitting abbreviations", () => {
  const tokenizer = new SentencePieceTokenizer({
    unk: 0,
    byte_fallback: true,
    add_dummy_prefix: true,
    remove_extra_whitespaces: false,
    pieces: [
      ["<unk>", 0, 2],
      ["\u2581", -2.0, 1],
      ["\u2581Dr", -1.0, 1],
      ["\u2581Smith", -1.0, 1],
      ["\u2581said", -1.0, 1],
      ["\u2581hi", -1.0, 1],
      ["\u2581bye", -1.0, 1],
      ["\u2581now", -1.0, 1],
      [".", -1.0, 1],
      [",", -1.0, 1],
    ],
  });
  const text = "Dr. Smith said hi. Dr. Smith said bye. Dr. Smith said now.";
  // Each sentence is 6 tokens (▁Dr, ., ▁Smith, ▁said, ▁hi, .); budget 12 packs two whole sentences.
  const pieces = splitByTokenBudget(text, tokenizer, { append_terminal_punctuation: true }, 12);
  assert.deepEqual(pieces, [
    "Dr. Smith said hi. Dr. Smith said bye.",
    "Dr. Smith said now.",
  ]);
  for (const piece of pieces) {
    assert.ok(tokenizer.encode(piece).length <= 12, `piece exceeded budget: ${piece}`);
  }
});

test("planNarration prefers clause punctuation over plain spaces when splitting oversized sentences", async () => {
  const { planNarration } = await import("../chunks.mjs");
  const sentence = "Alpha beta gamma delta epsilon, zeta eta theta iota kappa lambda mu, nu xi omicron pi rho sigma tau.";
  const { chunks } = planNarration(sentence, { language: "en", firstLimit: 60, limit: 60 });
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].text.endsWith(","), `expected clause boundary cut, got: ${chunks[0].text}`);
  assert.equal(chunks.map((c) => c.text).join(" "), sentence);
});

test("mimi-worker trimLeadingSilence and trimTrailingSilence keep safety margins around speech", async () => {
  const origSelf = globalThis.self;
  const origChannel = globalThis.MessageChannel;
  globalThis.self = {
    location: { origin: "http://localhost" },
    addEventListener() {},
    postMessage() {},
  };
  globalThis.MessageChannel = class {
    constructor() {
      this.port1 = { onmessage: null, close() {} };
      this.port2 = { postMessage() {}, close() {} };
    }
  };
  let mod;
  try {
    mod = await import(`../mimi-worker.mjs?trim-test=${Date.now()}`);
  } finally {
    globalThis.self = origSelf;
    globalThis.MessageChannel = origChannel;
  }
  const sr = 24_000;
  // 400ms quiet noise (0.002) + 200ms speech (0.1) + 300ms quiet noise (0.002)
  const samples = new Float32Array(Math.round(sr * 0.9));
  for (let i = 0; i < samples.length; i++) samples[i] = (i % 2 === 0 ? 1 : -1) * 0.002;
  const speechStart = Math.round(sr * 0.4);
  const speechEnd = Math.round(sr * 0.6);
  for (let i = speechStart; i < speechEnd; i++) samples[i] = (i % 2 === 0 ? 1 : -1) * 0.1;

  const lead = mod.trimLeadingSilence(samples, sr, 0.008, 0.03);
  assert.equal(lead.active, true);
  assert.equal(lead.samples.length, samples.length - (speechStart - Math.round(sr * 0.03)));

  const tail = mod.trimTrailingSilence(lead.samples, sr, 0.008, 0.06);
  const expectedSpeechLen = Math.round(sr * (0.03 + 0.2 + 0.06));
  assert.equal(tail.length, expectedSpeechLen);

  // All-silent batch keeps only the 30ms pre-roll.
  const silent = new Float32Array(Math.round(sr * 0.2)).fill(0.001);
  const silentLead = mod.trimLeadingSilence(silent, sr, 0.008, 0.03);
  assert.equal(silentLead.active, false);
  assert.equal(silentLead.samples.length, Math.round(sr * 0.03));
  assert.equal(mod.trimTrailingSilence(silent, sr, 0.008, 0.06).length, 0);

  // Cross-batch trailing silence trimming must not depend on final decode-batch alignment.
  const fill = (len, amp) => {
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) out[i] = (i % 2 === 0 ? 1 : -1) * amp;
    return out;
  };
  const concatAll = (parts) => {
    const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  };
  const trimmerA = mod.createSubchunkTrimmer(sr, { threshold: 0.008, headKeepSeconds: 0.03, tailKeepSeconds: 0.06 });
  const batch1 = concatAll([fill(Math.round(sr * 0.1), 0.1), fill(Math.round(sr * 0.32), 0.001)]);
  const batch2 = fill(Math.round(sr * 0.08), 0.001); // 1 silent final frame
  const outA = concatAll([
    trimmerA.push(batch1, { fadeIn: true, fadeOut: false }),
    trimmerA.push(batch2, { fadeIn: false, fadeOut: true }),
  ].filter(Boolean));
  assert.equal(outA.length, Math.round(sr * (0.1 + 0.06)));

  const trimmerB = mod.createSubchunkTrimmer(sr, { threshold: 0.008, headKeepSeconds: 0.03, tailKeepSeconds: 0.06 });
  const singleBatch = concatAll([fill(Math.round(sr * 0.1), 0.1), fill(Math.round(sr * 0.4), 0.001)]);
  const outB = trimmerB.push(singleBatch, { fadeIn: true, fadeOut: true });
  assert.equal(outB.length, outA.length);

  // Internal silence spanning batches is preserved verbatim once speech resumes.
  const trimmerC = mod.createSubchunkTrimmer(sr, { threshold: 0.008, headKeepSeconds: 0.03, tailKeepSeconds: 0.06 });
  const c1 = concatAll([fill(Math.round(sr * 0.1), 0.1), fill(Math.round(sr * 0.2), 0.001)]);
  const c2 = fill(Math.round(sr * 0.2), 0.001);
  const c3 = concatAll([fill(Math.round(sr * 0.1), 0.1), fill(Math.round(sr * 0.2), 0.001)]);
  const outC = concatAll([
    trimmerC.push(c1, { fadeIn: true, fadeOut: false }),
    trimmerC.push(c2, { fadeIn: false, fadeOut: false }),
    trimmerC.push(c3, { fadeIn: false, fadeOut: true }),
  ].filter(Boolean));
  assert.equal(outC.length, Math.round(sr * (0.1 + 0.4 + 0.1 + 0.06)));
});

test("splitByTokenBudget accounts for uncapitalized continuation tokens and preserves initials in word fallback", () => {
  // Lowercase "▁word" splits into 2 tokens while capitalized "▁Word" is 1 token.
  const tok = new SentencePieceTokenizer({
    unk: 0,
    byte_fallback: true,
    add_dummy_prefix: true,
    remove_extra_whitespaces: false,
    pieces: [
      ["<unk>", 0, 2],
      ["\u2581", -2.0, 1],
      ["\u2581Word", -1.0, 1],
      ["\u2581w", -1.5, 1],
      ["ord", -1.5, 1],
      ["\u2581one", -1.0, 1],
      ["\u2581two", -1.0, 1],
      ["\u2581J", -1.0, 1],
      ["\u2581K", -1.0, 1],
      ["\u2581Rowling", -1.0, 1],
      [".", -1.0, 1],
      [",", -1.0, 1],
    ],
  });
  const rules = { capitalize_first_letter: true, append_terminal_punctuation: true };
  // "word one two" is 3 tokens capitalized, 4 tokens uncapitalized, 5 tokens uncapitalized with ".".
  const pieces = splitByTokenBudget("word one two", tok, rules, 4);
  assert.ok(pieces.length > 1);
  for (const piece of pieces) {
    const cap = prepareBundleText(piece, rules, null, { preserveBoundary: true, continuation: false }).text;
    const lower = prepareBundleText(piece, rules, null, { preserveBoundary: true, continuation: true }).text;
    const term = prepareBundleText(piece, rules, null, { preserveBoundary: false, continuation: true }).text;
    assert.ok(tok.encode(cap).length <= 4, `capitalized exceeded budget: ${cap}`);
    assert.ok(tok.encode(lower).length <= 4, `continuation exceeded budget: ${lower}`);
    assert.ok(tok.encode(term).length <= 4, `terminal exceeded budget: ${term}`);
  }

  // Word-fallback split must keep "J. K. Rowling" fused rather than ending a piece on "J. K.".
  const nameLine = "one two one two J. K. Rowling one two";
  const namePieces = splitByTokenBudget(nameLine, tok, { append_terminal_punctuation: true }, 6);
  for (const piece of namePieces) {
    assert.ok(!/\bJ\.(?:\s*K\.)?$/.test(piece), `split inside initials: ${piece}`);
  }
  assert.equal(namePieces.join(" "), nameLine);
});

test("planNarration marks paragraphEnd on headings/lists and respects packLimit without splitting medium sentences", async () => {
  const { planNarration } = await import("../chunks.mjs");
  const doc = "Why the pauses mattered\n\nWarm socks\n\nListeners noticed immediately.";
  const headingPlan = planNarration(doc, { language: "en", firstLimit: 500, limit: 500, packLimit: 180 });
  assert.equal(headingPlan.chunks.length, 3);
  assert.equal(headingPlan.chunks[0].paragraphEnd, true);
  assert.equal(headingPlan.chunks[1].paragraphEnd, true);
  assert.equal(headingPlan.chunks[2].paragraphEnd, true);

  // Multiple short sentences stop packing at packLimit (180), while a 260-char sentence stays whole.
  const medium = "A single medium sentence that is definitely longer than one hundred eighty characters but well under five hundred characters should stay intact without getting chopped mid-phrase at an arbitrary space inside the paragraph, preserving natural prosody.";
  assert.ok(medium.length > 180 && medium.length < 500);
  const short1 = "First short sentence right here.";
  const short2 = "Second short sentence right here.";
  const packed = planNarration(`${short1} ${short2} ${medium}`, { language: "en", firstLimit: 500, limit: 500, packLimit: 180 });
  assert.equal(packed.chunks.length, 2);
  assert.equal(packed.chunks[0].text, `${short1} ${short2}`);
  assert.equal(Boolean(packed.chunks[0].paragraphEnd), false);
  assert.equal(packed.chunks[1].text, medium);
  assert.equal(packed.chunks[1].paragraphEnd, true);
});

