const test = require("node:test");
const assert = require("node:assert/strict");
const { MAX_WORD_CHARS, PLATFORMS, createWordWaits, parseWordArgument, wordRequest } = require("../../src/ideas/word");

test("parseWordArgument: платформа только первым словом из списка, остальное — слово", () => {
  assert.deepEqual(parseWordArgument("android кофе"), { platform: "android", word: "кофе" });
  assert.deepEqual(parseWordArgument("Андроид  утренний   кофе"), { platform: "android", word: "утренний кофе" });
  assert.deepEqual(parseWordArgument("windows"), { platform: "windows", word: "" });
  assert.deepEqual(parseWordArgument("винда облако"), { platform: "windows", word: "облако" });
  assert.deepEqual(parseWordArgument("кофе"), { platform: null, word: "кофе" });
  assert.deepEqual(parseWordArgument(""), { platform: null, word: "" });
  assert.equal(parseWordArgument(`android ${"я".repeat(500)}`).word.length, MAX_WORD_CHARS);
});

test("wordRequest: запрос называет платформу и слово", () => {
  for (const platform of Object.keys(PLATFORMS)) {
    const request = wordRequest(platform, "кофе");

    assert.ok(request.includes(PLATFORMS[platform].name), platform);
    assert.ok(request.includes("кофе"), platform);
  }

  assert.notEqual(wordRequest("windows", "кофе"), wordRequest("android", "кофе"), "платформы просят разное");
});

test("ожидание слова: одно на человека в чате, забирается один раз, истекает, стирается /reset и выходом", () => {
  let now = 0;
  const waits = createWordWaits({ now: () => now, waitMs: 1000 });

  waits.start(1, 10, "android");
  waits.start(1, 10, "windows");
  assert.equal(waits.size, 1, "новый выбор заменяет прежний");
  assert.equal(waits.take(1, 11), null, "чужое ожидание не отдаётся");
  assert.equal(waits.take(1, 10), "windows");
  assert.equal(waits.take(1, 10), null, "второй раз — уже обычный текст");

  waits.start(1, 10, "android");
  now = 1000;
  assert.equal(waits.take(1, 10), null, "истекло");

  waits.start(1, 10, "android");
  waits.start(2, 10, "android");
  waits.start(2, 20, "android");
  waits.forgetChat(1);
  assert.equal(waits.take(1, 10), null);
  waits.revokeUser(10);
  assert.equal(waits.take(2, 10), null);
  assert.equal(waits.take(2, 20), "android");
});
