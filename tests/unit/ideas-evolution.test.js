const test = require("node:test");
const assert = require("node:assert/strict");
const bank = require("../../src/ideas/bank");
const { emptyData } = require("../../src/companion/store");

const SCOPE = "1:1";

function withIdea(extra = {}) {
  const data = emptyData();
  const saved = bank.addIdea(data, SCOPE, { title: "Кофейня-игра", pitch: "Очередь превращается в викторину.", tags: ["кофе"], next: "", ...extra }, 1000);

  return { data, id: saved.id };
}

const ideaOf = (data, id) => data.ideas[SCOPE].find((entry) => entry.id === id);

test("эволюция: изменение содержания сохраняет прежнюю версию с номером и пометкой; статус версий не плодит", () => {
  const { data, id } = withIdea();
  const changed = bank.updateIdea(data, SCOPE, id, { pitch: "Очередь — это викторина с призами." }, false, 2000, "после критики");

  assert.equal(changed.ok, true);
  assert.equal(changed.version, 2);

  const idea = ideaOf(data, id);

  assert.equal(idea.rev, 2);
  assert.equal(idea.note, "после критики");
  assert.deepEqual(idea.versions, [{ rev: 1, title: "Кофейня-игра", pitch: "Очередь превращается в викторину.", tags: ["кофе"], next: "", at: 1000 }]);

  const status = bank.updateIdea(data, SCOPE, id, { status: "exploring" }, false, 3000);

  assert.equal(status.version, undefined, "смена статуса — не новая версия");
  assert.equal(ideaOf(data, id).versions.length, 1);

  const same = bank.updateIdea(data, SCOPE, id, { pitch: "Очередь — это викторина с призами." }, false, 4000);

  assert.equal(same.version, undefined, "тот же текст — не новая версия");
});

test("эволюция: хранятся последние версии (не больше лимита), номера растут", () => {
  const { data, id } = withIdea();

  for (let index = 1; index <= 8; index += 1) {
    bank.updateIdea(data, SCOPE, id, { pitch: `Версия номер ${index + 1} этой идеи.` }, false, 1000 + index);
  }

  const idea = ideaOf(data, id);

  assert.equal(idea.rev, 9);
  assert.equal(idea.versions.length, bank.IDEA_LIMITS.versions);
  assert.deepEqual(idea.versions.map((version) => version.rev), [4, 5, 6, 7, 8]);
});

test("эволюция: возврат к версии; возврат тоже обратим; неизвестная версия и занятое название — отказ", () => {
  const { data, id } = withIdea();

  bank.updateIdea(data, SCOPE, id, { title: "Кофейня-квест", pitch: "Квест по городу за кофе." }, false, 2000);

  const reverted = bank.revertIdea(data, SCOPE, id, 1, 3000);

  assert.equal(reverted.ok, true);
  assert.equal(reverted.idea.title, "Кофейня-игра");
  assert.equal(reverted.version, 3);

  const history = bank.historyOf(ideaOf(data, id));

  assert.deepEqual(history.map((version) => version.rev), [3, 2, 1], "новейшая первой");
  assert.equal(history[0].current, true);
  assert.equal(history[0].note, "возврат к версии 1");
  assert.equal(bank.revertIdea(data, SCOPE, id, 2, 4000).idea.title, "Кофейня-квест", "вернуть можно и возврат");

  const missing = bank.revertIdea(data, SCOPE, id, 99, 5000);

  assert.equal(missing.error, "version_not_found");
  assert.ok(Array.isArray(missing.versions));
  assert.equal(bank.revertIdea(data, SCOPE, "ffffffff", 1, 5000).error, "not_found");

  // The idea is "Кофейня-квест" now, so saving "Кофейня-игра" creates a second idea; bringing version 1 back would
  // give the first idea the same title.
  bank.addIdea(data, SCOPE, { title: "Кофейня-игра", pitch: "Другая идея с тем же названием.", tags: [], next: "" }, 6000);
  assert.equal(bank.revertIdea(data, SCOPE, id, 1, 7000).error, "title_taken");
});

test("эволюция: повторное сохранение того же названия обновляет идею и тоже оставляет версию; старые идеи без истории читаются", () => {
  const { data, id } = withIdea();

  bank.addIdea(data, SCOPE, { title: "кофейня игра", pitch: "Новая суть той же идеи.", tags: [], next: "" }, 2000);
  assert.equal(ideaOf(data, id).rev, 2);
  assert.equal(ideaOf(data, id).versions[0].pitch, "Очередь превращается в викторину.");

  const legacy = { id: "0000000a", title: "Старая", pitch: "Без истории.", tags: [], next: "", status: "new", createdAt: 1, updatedAt: 1 };

  assert.deepEqual(bank.historyOf(legacy).map((version) => version.rev), [1]);
});
