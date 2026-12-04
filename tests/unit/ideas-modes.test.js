const test = require("node:test");
const assert = require("node:assert/strict");
const { SPARK_POOLS, MODE_POOLS, CONFLICTS, DOMAIN_CATEGORIES, TECHNIQUES } = require("../../src/ideas/catalog");
const { SPARK_SHAPES, composeSpark, drawSparks, isCoherent, shapeTable } = require("../../src/ideas/spark");
const { CHAOS_LEVELS, SPARK_MODES, MODE_IDS, modeById, resolveMode, clampChaos, profileFor } = require("../../src/ideas/modes");
const { createSeededRng, normalizeSeed, randomSeed, dailySeed } = require("../../src/ideas/random");
const { decodeSpark, encodeSpark } = require("../../src/ideas/code");
const { systemRng } = require("../../src/companion/rules");

const MARKUP = /[*_#`<>]/;

test("пулы режимов: плоские строки без разметки и повторов, в каждом не меньше 15", () => {
  for (const [name, pool] of Object.entries(MODE_POOLS)) {
    assert.ok(pool.length >= 15, `${name}: ${pool.length}`);
    assert.equal(new Set(pool).size, pool.length, `${name}: повтор`);

    for (const value of pool) {
      assert.ok(value.length >= 3 && value.length <= 80, `${name}: «${value}»`);
      assert.doesNotMatch(value, /\n/);
      assert.doesNotMatch(value, MARKUP, `${name}: «${value}»`);
    }
  }
});

test("совместимость: значения конфликтов есть в пулах; у каждой области группа; искры не содержат конфликтных пар", () => {
  const known = new Set(Object.values(SPARK_POOLS).flat());

  for (const pair of CONFLICTS) {
    for (const value of pair) {
      assert.ok(known.has(value), `«${value}» нет ни в одном пуле`);
    }
  }

  for (const domain of SPARK_POOLS.domains) {
    assert.ok(DOMAIN_CATEGORIES[domain], `у «${domain}» нет группы`);
  }

  // The shapes that can hold both sides of a conflict, drawn many times: never a contradiction.
  for (let index = 0; index < 3000; index += 1) {
    const spark = composeSpark(SPARK_POOLS, systemRng, { shape: SPARK_SHAPES[index % SPARK_SHAPES.length].name });

    assert.ok(isCoherent(spark), JSON.stringify(spark));
  }

  assert.equal(isCoherent({ domain: "онлайн-урок", constraint: "без интернета" }), false);
  assert.equal(isCoherent({ domain: "кофейня", domain2: "кофейня" }), false);
});

test("скрещивание: вторая область всегда из другой группы, чем первая", () => {
  for (let index = 0; index < 500; index += 1) {
    const spark = composeSpark(SPARK_POOLS, systemRng, { shape: "cross" });

    assert.deepEqual(Object.keys(spark), ["domain", "domain2", "twist"]);
    assert.notEqual(DOMAIN_CATEGORIES[spark.domain2], DOMAIN_CATEGORIES[spark.domain], JSON.stringify(spark));
  }

  // A one-area pool has nothing to cross with: the crossing is left out, the spark still has two ingredients.
  const tiny = { domains: ["кофейня"], twists: ["сделать это игрой"] };

  assert.deepEqual(composeSpark(tiny, systemRng, { shape: "cross" }), { domain: "кофейня", twist: "сделать это игрой" });
});

test("режимы: каждый находится по словам, у каждого непустая таблица форм; искры режима — из его пулов", () => {
  assert.deepEqual(MODE_IDS, ["normal", "quick", "deep", "crazy", "business", "tech", "local"]);
  assert.equal(resolveMode("Бизнес").id, "business");
  assert.equal(resolveMode("бизнес-искра").id, "business");
  assert.equal(resolveMode("безумно").id, "crazy");
  assert.equal(resolveMode("локально").id, "local");
  assert.equal(resolveMode("кофейня"), null);
  assert.equal(resolveMode(""), null);

  for (const mode of SPARK_MODES) {
    assert.ok(mode.description && mode.label && mode.emoji, mode.id);
    assert.equal(typeof mode.ai, "boolean");

    for (const chaos of [0, 1, 2, 3]) {
      const profile = profileFor(mode, chaos);

      assert.ok(shapeTable(profile.weights).length >= 1, `${mode.id}/${chaos}`);

      for (let index = 0; index < 60; index += 1) {
        const [spark] = drawSparks(systemRng, { pools: profile.pools, weights: profile.weights }).sparks;
        const keys = Object.keys(spark);

        assert.equal(keys[0], "domain", `${mode.id}: область первой`);
        assert.ok(keys.length >= 2 && keys.length <= 4, `${mode.id}: ${keys.length} ингредиентов`);
        assert.ok(profile.pools.domains.includes(spark.domain));
      }
    }
  }

  const business = profileFor(modeById("business"), 1);
  const tech = profileFor(modeById("tech"), 1);
  const crazy = profileFor(modeById("crazy"), 3);

  assert.deepEqual(business.pools.domains, MODE_POOLS.businessDomains);
  assert.deepEqual(tech.pools.constraints, MODE_POOLS.techConstraints);
  assert.deepEqual(crazy.pools.twists, MODE_POOLS.wildTwists);
  assert.equal(profileFor(modeById("normal"), 0).weights.cross, 0, "спокойно — без скрещивания");
});

test("хаос: уровни 0…3, мусор — значение по умолчанию", () => {
  assert.deepEqual(CHAOS_LEVELS.map((entry) => entry.level), [0, 1, 2, 3]);
  assert.equal(clampChaos(7), 3);
  assert.equal(clampChaos(-2), 0);
  assert.equal(clampChaos("2"), 2);
  assert.equal(clampChaos("много", 1), 1);
  assert.equal(clampChaos(1.5, 1), 1);
});

test("seed: один seed — одна и та же последовательность и та же искра; разные seed — разные", () => {
  const a = createSeededRng("k3f9a2");
  const b = createSeededRng("k3f9a2");
  const c = createSeededRng("k3f9a3");
  const seqA = Array.from({ length: 20 }, () => a.int(0, 1000));

  assert.deepEqual(seqA, Array.from({ length: 20 }, () => b.int(0, 1000)));
  assert.notDeepEqual(seqA, Array.from({ length: 20 }, () => c.int(0, 1000)));
  assert.equal(a.calls, 20);

  const draw = (seed) => drawSparks(createSeededRng(seed), {});

  assert.deepEqual(draw("seed1"), draw("seed1"));

  for (let index = 0; index < 1000; index += 1) {
    const value = createSeededRng(`range${index}`).int(3, 7);

    assert.ok(value >= 3 && value <= 7 && Number.isInteger(value));
  }
});

test("seed: нормализация, случайный seed и seed дня по часовому поясу", () => {
  assert.equal(normalizeSeed(" #K3F9A2 "), "k3f9a2");
  assert.equal(normalizeSeed("ab"), null);
  assert.equal(normalizeSeed("кофе"), null);
  assert.match(randomSeed(), /^[a-z2-9]{6}$/);
  assert.notEqual(randomSeed(), randomSeed());

  const lateUtc = Date.UTC(2026, 11, 4, 23, 30);

  assert.equal(dailySeed(lateUtc, "UTC"), "day20261204");
  assert.equal(dailySeed(lateUtc, "Europe/Kyiv"), "day20261205", "в Киеве уже следующий день");
  assert.equal(dailySeed(lateUtc, "Нет/Такого"), "day20261204", "неизвестный пояс — UTC");
});

test("коды искр: искра любого режима и любого хаоса кодируется и читается обратно", () => {
  for (const mode of SPARK_MODES) {
    for (const chaos of [0, 3]) {
      const profile = profileFor(mode, chaos);

      for (let index = 0; index < 80; index += 1) {
        const drawn = drawSparks(systemRng, { pools: profile.pools, weights: profile.weights });
        const decoded = decodeSpark(encodeSpark(drawn.sparks[0], drawn.technique));

        assert.deepEqual([decoded.spark, decoded.technique.id], [drawn.sparks[0], drawn.technique.id], `${mode.id}/${chaos}`);
      }
    }
  }

  assert.ok(TECHNIQUES.length > 0);
});

test("урезанные пулы и скрещивание: искра из одного ингредиента не выходит никогда (регрессия CI, Node 24)", () => {
  // One area: nothing to cross with, and no other pool — the old code returned { domain: "x" } when "cross" was drawn.
  assert.throws(() => composeSpark({ domains: ["x"] }, systemRng, { shape: "cross" }), /SPARK_POOLS_TOO_SMALL/);
  // Two areas of one group: the second area is forbidden, nothing else to draw.
  assert.throws(() => composeSpark({ domains: ["кофейня", "семейный ужин"] }, systemRng, { shape: "cross" }), /SPARK_POOLS_TOO_SMALL/);

  for (let index = 0; index < 300; index += 1) {
    assert.throws(() => drawSparks(systemRng, { pools: { domains: ["x"] } }), /SPARK_POOLS_TOO_SMALL/);
  }
});

test("хаос в режиме со своими пулами: странные повороты приходят, если режим не заменяет повороты (ревью Codex)", () => {
  const tech = modeById("tech");

  assert.deepEqual(profileFor(tech, 1).pools.twists, SPARK_POOLS.twists);
  assert.ok(MODE_POOLS.wildTwists.every((twist) => profileFor(tech, 2).pools.twists.includes(twist)), "смело — странные вперемешку");
  assert.ok(SPARK_POOLS.twists.every((twist) => profileFor(tech, 2).pools.twists.includes(twist)));
  assert.deepEqual(profileFor(tech, 3).pools.twists, MODE_POOLS.wildTwists, "безумно — только странные");
  assert.deepEqual(profileFor(tech, 3).pools.domains, MODE_POOLS.techDomains, "области режима остаются");
  assert.ok(profileFor(modeById("business"), 3).pools.twists.includes(MODE_POOLS.businessTwists[0]), "бизнес решает про повороты сам");
});
