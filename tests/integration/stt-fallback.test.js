const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { FakeOpenRouter, TEST_OPENROUTER_KEY, failure, reply } = require("../helpers/fakeOpenRouter");
const { loadFresh } = require("../helpers/freshModules");
const { buildConfig } = require("../../src/config");

async function service(fn, env = {}) {
  const or = await new FakeOpenRouter().start();
  const router = loadFresh("services/openrouter", {
    MEMORY_FILE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aibot-stt-stage-")), "memory.json"),
    OPENROUTER_API_KEY: TEST_OPENROUTER_KEY, OPENROUTER_BASE_URL: or.baseUrl,
    MEMORY_SAVE_DEBOUNCE_MS: "60000", LOG_LEVEL: "silent", ...env
  });
  try { await fn(or, router); }
  finally { require("../../src/services/memory").closeMemory?.(); await or.stop(); }
}

test("STT reliability: default and known legacy audio-chat fallback use an audio-capable model", () => {
  const warnings = [];
  assert.equal(buildConfig({}, () => {}).AUDIO_FALLBACK_MODEL, "google/gemini-2.5-flash");
  const legacy = buildConfig({ OPENROUTER_AUDIO_MODEL: "thedrummer/cydonia-24b-v4.1" }, (message) => warnings.push(message));
  assert.equal(legacy.AUDIO_FALLBACK_MODEL, "google/gemini-2.5-flash");
  assert.ok(warnings.some((message) => message.includes("OPENROUTER_AUDIO_MODEL")));
  assert.equal(buildConfig({ OPENROUTER_AUDIO_MODEL: "openai/gpt-audio-mini" }, () => {}).AUDIO_FALLBACK_MODEL, "openai/gpt-audio-mini");
});

test("STT reliability: exhausted dedicated routes reach the audio fallback with original bytes", async () => {
  await service(async (or, router) => {
    const audio = Buffer.from("synthetic OGG input");
    or.stt = () => failure(404, "synthetic unavailable STT");
    or.chat = () => reply("fallback transcript");
    assert.equal(await router.transcribeAudio(audio, "ogg"), "fallback transcript");
    const request = or.chatRequests()[0].body;
    assert.equal(request.model, "google/gemini-2.5-flash");
    assert.deepEqual(request.messages[0].content[1].input_audio, { data: audio.toString("base64"), format: "ogg" });
  });
});

test("STT reliability: a fallback payload error does not mask the provider outage", async () => {
  await service(async (or, router) => {
    or.stt = () => failure(503, "synthetic outage");
    or.chat = () => failure(400, "synthetic unsupported payload");
    await assert.rejects(router.transcribeAudio(Buffer.from("synthetic"), "ogg"), (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.transcriptionErrors.at(-1).model, "google/gemini-2.5-flash");
      assert.ok(error.transcriptionErrors.at(-1).details.includes("status=400"));
      return true;
    });
  });
});

test("STT reliability: total timeout bounds the whole chain instead of restarting per model", async () => {
  await service(async (or, router) => {
    or.stt = () => ({ status: 200, body: { text: "too late" }, delayMs: 1500 });
    const started = Date.now();
    await assert.rejects(router.transcribeAudio(Buffer.from("synthetic"), "ogg"), (error) => error.code === "STT_TIMEOUT");
    assert.ok(Date.now() - started < 2500);
    assert.equal(or.sttRequests().length, 1);
    assert.equal(or.chatRequests().length, 0);
  }, { STT_TOTAL_TIMEOUT_MS: "1000" });
});

for (const status of [401, 402, 413]) {
  test(`STT reliability: ${status} stops before further audio copies`, async () => {
    await service(async (or, router) => {
      or.stt = () => failure(status, "synthetic fatal error");
      await assert.rejects(router.transcribeAudio(Buffer.from("synthetic"), "ogg"), (error) => error.status === status);
      assert.equal(or.requests.length, 1);
    });
  });
}

test("STT reliability: fatal billing failure on the final route remains the actionable error", async () => {
  await service(async (or, router) => {
    or.stt = () => failure(404, "synthetic route not found");
    or.chat = () => failure(402, "synthetic exhausted balance");
    await assert.rejects(router.transcribeAudio(Buffer.from("synthetic"), "ogg"), (error) => error.status === 402);
  });
});
