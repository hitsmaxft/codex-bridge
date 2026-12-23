import assert from "node:assert/strict";
import test from "node:test";
import { composeVoiceTranscript } from "../src/voice-transcript.js";

test("timer cuts do not insert punctuation or spaces into a Chinese phrase", () => {
  assert.equal(composeVoiceTranscript([
    { text: "看。", punctuate: false },
    { text: "看效果怎么样？", punctuate: true },
  ]), "看看效果怎么样？");
});

test("natural pauses keep punctuation and English words stay separated", () => {
  assert.equal(composeVoiceTranscript([
    { text: "测试一下。", punctuate: true },
    { text: "现在的流式输入。", punctuate: true },
  ]), "测试一下。现在的流式输入。");
  assert.equal(composeVoiceTranscript([
    { text: "hello", punctuate: false },
    { text: "world", punctuate: true },
  ]), "hello world");
});
