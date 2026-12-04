const test = require("node:test");
const assert = require("node:assert/strict");
const { createUsageMeter } = require("../../src/services/usage");
const { createRateLimiter } = require("../../src/utils/rateLimit");
const { buildConfig } = require("../../src/config");
const { loadFresh } = require("../helpers/freshModules");

test("повторы: экспоненциальная пауза с потолком и разбросом; Retry-After провайдера важнее", () => {
  const { getRetryDelayMs } = loadFresh("services/openrouter", { LOG_LEVEL: "silent" });
  const noJitter = () => 0;

  assert.deepEqual([0, 1, 2, 3, 4, 10].map((attempt) => getRetryDelayMs(null, attempt, noJitter)), [800, 1600, 3200, 6400, 8000, 8000]);
  assert.equal(getRetryDelayMs({ response: { headers: { "retry-after": "2" } } }, 3, noJitter), 2000);
  assert.equal(getRetryDelayMs({ response: { headers: { "retry-after": "60" } } }, 0, noJitter), 3000, "долгий Retry-After обрезается");

  for (let index = 0; index < 50; index += 1) {
    const delay = getRetryDelayMs(null, 0);

    assert.ok(delay >= 800 && delay <= 1050, String(delay));
  }
});

test("резервные модели: только вид автор/модель, без повторов и не больше трёх; запрос без них не меняется", () => {
  const warnings = [];
  const config = buildConfig({ OPENROUTER_FALLBACK_MODELS: "google/gemini-2.5-flash, плохая модель, google/gemini-2.5-flash, a/b, c/d, e/f" }, (line) => warnings.push(line));

  assert.deepEqual(config.OPENROUTER_FALLBACK_MODELS, ["google/gemini-2.5-flash", "a/b", "c/d"]);
  assert.ok(warnings.some((line) => line.includes("плохая модель")));
  assert.ok(warnings.some((line) => line.includes("больше трёх")));
  assert.deepEqual(buildConfig({}, () => {}).OPENROUTER_FALLBACK_MODELS, []);
  assert.equal(buildConfig({}, () => {}).OPENROUTER_RETRIES, 1);
  assert.equal(buildConfig({ OPENROUTER_RETRIES: "9" }, () => {}).OPENROUTER_RETRIES, 1, "вне диапазона — значение по умолчанию");

  const plain = loadFresh("services/openrouter", { LOG_LEVEL: "silent" });

  assert.deepEqual(plain.withFallbackModels({ model: "m/one", messages: [] }), { model: "m/one", messages: [] });

  const routed = loadFresh("services/openrouter", { LOG_LEVEL: "silent", OPENROUTER_FALLBACK_MODELS: "m/one,m/two" });

  assert.deepEqual(routed.withFallbackModels({ model: "m/one", messages: [] }).models, ["m/one", "m/two"], "основная не дублируется");
});

test("учёт токенов: считает запросы и токены за день, стоимость если есть, сбрасывается в полночь UTC", () => {
  let now = Date.UTC(2026, 11, 4, 10);
  const meter = createUsageMeter({ now: () => now });

  meter.record("m/one", { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.0004 });
  meter.record("m/two", { prompt_tokens: 10, completion_tokens: 5 });
  meter.record("m/one", null);

  const day = meter.snapshot();

  assert.equal(day.requests, 3);
  assert.equal(day.totalTokens, 135);
  assert.equal(day.cost, 0.0004);
  assert.deepEqual(day.byModel, { "m/one": 120, "m/two": 15 });
  assert.equal(day.budget, 0);
  assert.equal(day.budgetLeft, null);

  now = Date.UTC(2026, 11, 5, 0, 1);
  assert.equal(meter.snapshot().requests, 0, "новый день");
});

test("дневной бюджет: до лимита запросы идут, после — AI_BUDGET_EXCEEDED, отказы считаются", () => {
  const meter = createUsageMeter({ budget: () => 100 });

  meter.assertBudget();
  meter.record("m", { total_tokens: 99 });
  meter.assertBudget();
  meter.record("m", { total_tokens: 1 });
  assert.throws(() => meter.assertBudget(), (error) => error.code === "AI_BUDGET_EXCEEDED");
  assert.equal(meter.snapshot().refused, 1);
  assert.equal(meter.snapshot().budgetLeft, 0);
});

test("ограничение частоты: окно на адрес, Retry-After, 0 — без лимита, память ограничена", () => {
  let now = 0;
  const limiter = createRateLimiter({ limit: 2, windowMs: 1000, maxKeys: 3, now: () => now });

  assert.equal(limiter.take("a").ok, true);
  assert.equal(limiter.take("a").ok, true);

  const refused = limiter.take("a");

  assert.equal(refused.ok, false);
  assert.equal(refused.retryAfterMs, 1000);
  assert.equal(limiter.take("b").ok, true, "другой адрес — своё окно");

  now = 1000;
  assert.equal(limiter.take("a").ok, true, "новое окно");

  for (const key of ["c", "d", "e", "f"]) {
    limiter.take(key);
  }

  assert.ok(limiter.size <= 4);
  assert.equal(createRateLimiter({ limit: 0 }).take("x").ok, true);
});

test("учёт токенов: ответ провайдера засчитывается, даже если сессия кончилась, пока модель думала (ревью Codex)", async () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const { FakeOpenRouter, TEST_OPENROUTER_KEY } = require("../helpers/fakeOpenRouter");
  const or = await new FakeOpenRouter().start();

  try {
    const router = loadFresh("services/openrouter", {
      MEMORY_FILE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aibot-usage-")), "memory.json"),
      OPENROUTER_API_KEY: TEST_OPENROUTER_KEY, OPENROUTER_BASE_URL: or.baseUrl, MEMORY_SAVE_DEBOUNCE_MS: "60000", LOG_LEVEL: "silent"
    });
    // The same fresh copy of auth that this openrouter module uses: valid when the request starts, revoked after.
    const authModule = require("../../src/services/auth");
    let checks = 0;

    authModule.auth.valid = () => {
      checks += 1;
      return checks === 1;
    };
    or.chat = () => ({ status: 200, body: { choices: [{ message: { role: "assistant", content: "ответ" } }], usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 } } });

    await assert.rejects(authModule.runWithLease({ userId: 1 }, () => router.requestAICompletion([{ role: "user", content: "hi" }])), (error) => error.code === "AUTH_REQUIRED");
    assert.equal(router.usageMeter.snapshot().totalTokens, 20, "оплаченный ответ посчитан");
    assert.equal(router.usageMeter.snapshot().requests, 1);
  } finally {
    require("../../src/services/memory").closeMemory?.();
    await or.stop();
  }
});
