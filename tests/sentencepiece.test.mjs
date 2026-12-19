import { test } from "node:test";
import assert from "node:assert/strict";
import { SentencePieceTokenizer, prepareBundleText, splitByTokenBudget } from "../sentencepiece.mjs";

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

