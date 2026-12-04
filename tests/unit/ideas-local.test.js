const test = require("node:test");
const assert = require("node:assert/strict");
const { SPARK_POOLS, TECHNIQUES } = require("../../src/ideas/catalog");
const { SPARK_SHAPES, composeSpark } = require("../../src/ideas/spark");
const { TECHNIQUE_QUESTIONS, PROJECT_KINDS, localIdea, formatLocalIdea, localProject } = require("../../src/ideas/local");
const { createSeededRng } = require("../../src/ideas/random");
const { systemRng } = require("../../src/companion/rules");

test("искра без AI: у каждого приёма три вопроса с местом для области", () => {
  assert.deepEqual(Object.keys(TECHNIQUE_QUESTIONS).sort(), TECHNIQUES.map((technique) => technique.id).sort());

  for (const [id, questions] of Object.entries(TECHNIQUE_QUESTIONS)) {
    assert.equal(questions.length, 3, id);
  }
});

test("искра без AI: набросок содержит каждое выпавшее значение, вопросы с областью, шаг, проверку и риск", () => {
  for (const shape of SPARK_SHAPES) {
    const spark = composeSpark(SPARK_POOLS, systemRng, { shape: shape.name });
    const technique = TECHNIQUES[shape.name.length % TECHNIQUES.length];
    const text = formatLocalIdea(localIdea(spark, technique, systemRng));

    assert.match(text, /^📦 Набросок без AI: /);

    for (const value of Object.values(spark)) {
      assert.ok(text.includes(value), `${shape.name}: нет «${value}»`);
    }

    assert.ok(text.includes(`Вопросы по приёму «${technique.name}»:`));
    assert.match(text, /Первый шаг на 15 минут: .+\./);
    assert.match(text, /Дешёвая проверка за неделю: .+\./);
    assert.match(text, /Главный риск: .+\./);
    assert.match(text, /не готовая идея/, "честно говорит, что это заготовка");
    assert.ok(text.length < 4000, "помещается в одно сообщение Telegram");
  }
});

test("искра без AI: с одним seed набросок тот же; неизвестный приём не роняет", () => {
  const spark = { domain: "кофейня", problem: "очереди и ожидание", twist: "сделать это игрой" };
  const technique = TECHNIQUES[0];

  assert.deepEqual(localIdea(spark, technique, createSeededRng("same")), localIdea(spark, technique, createSeededRng("same")));
  assert.match(formatLocalIdea(localIdea(spark, { id: "nope", name: "Что-то" }, systemRng)), /кофейня/);
});

test("идея → проект без AI: план, ТЗ, MVP и всё сразу; слова идеи на месте, места для заполнения помечены", () => {
  const idea = { id: "a1b2c3d4", title: "Кофейня-игра", pitch: "Очередь превращается в викторину.", tags: [], next_step: "спросить трёх бариста" };

  for (const kind of Object.keys(PROJECT_KINDS)) {
    const text = localProject(idea, kind);

    assert.ok(text.startsWith(PROJECT_KINDS[kind].heading), kind);
    assert.ok(text.includes("Кофейня-игра"), kind);
    assert.match(text, /шаблон без AI/);
  }

  assert.match(localProject(idea, "plan"), /спросить трёх бариста/);
  assert.match(localProject(idea, "spec"), /\[кто именно/);
  assert.match(localProject(idea, "project"), /ТЗ:[\s\S]*MVP:[\s\S]*Задачи:/);
  assert.equal(localProject(idea, "непонятно"), localProject(idea, "plan"));
});
