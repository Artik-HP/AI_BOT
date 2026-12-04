process.env.LOG_LEVEL = "silent";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
process.env.MEMORY_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aibot-audio-recovery-")), "memory.json");
const { describeAudioFailure } = require("../../src/handlers/voice");
test("audio recovery: timeout, format and oversize give specific next actions without raw errors", () => {
  assert.match(describeAudioFailure({ code: "STT_TIMEOUT" }), /короткую запись/);
  assert.match(describeAudioFailure({ status: 415 }), /MP3\/WAV/);
  assert.match(describeAudioFailure({ status: 413 }), /Лимит/);
  for (const status of [401, 402, 429, 503]) {
    const message = describeAudioFailure({ status, message: "private provider content" });
    assert.match(message, /текст вручную/);
    assert.ok(!message.includes("private provider"));
  }
  require("../../src/services/memory").closeMemory();
});
