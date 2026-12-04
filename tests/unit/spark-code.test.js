const test = require("node:test");
const assert = require("node:assert/strict");
const { SPARK_POOLS, TECHNIQUES } = require("../../src/ideas/catalog");
const { INGREDIENTS, SPARK_SHAPES, composeSpark, drawSparks } = require("../../src/ideas/spark");
const { BODY_LENGTH, CODE_POOLS, SPARK_CODE_PATTERN, decodeSpark, encodeSpark, encodeIndexes } = require("../../src/ideas/code");

// Indexes in card order (1-based, 0 = absent) from { ingredient: index }.
const indexes = (places) => INGREDIENTS.map((name) => places[name] || 0);
const CODE_SHAPE = new RegExp(`^[0-9][A-Za-z0-9_-]{${BODY_LENGTH + 2}}$`);
const { systemRng } = require("../../src/companion/rules");
const { fixedRng } = require("../helpers/companionFixtures");

test("код искры: короткий, только [A-Za-z0-9_-], начинается с цифры; разбор возвращает ту же искру с тем же порядком ключей и приёмом", () => {
  for (const shape of SPARK_SHAPES) {
    for (const seed of [0, 3, 99]) {
      const spark = composeSpark(SPARK_POOLS, fixedRng([seed, seed + 1, seed + 2, seed + 3]), { shape: shape.name });
      const technique = TECHNIQUES[seed % TECHNIQUES.length];
      const code = encodeSpark(spark, technique);

      assert.match(code, CODE_SHAPE);
      assert.ok(code.length <= 16, "код короткий: его переписывают с телефона");
      assert.match(code, SPARK_CODE_PATTERN);

      const decoded = decodeSpark(code);

      assert.equal(decoded.ok, true, code);
      assert.deepEqual(Object.entries(decoded.spark), Object.entries(spark), `${shape.name}: ключи и порядок`);
      assert.equal(decoded.technique.id, technique.id);
    }
  }

  for (let index = 0; index < 200; index += 1) {
    const drawn = drawSparks(systemRng);
    const decoded = decodeSpark(encodeSpark(drawn.sparks[0], drawn.technique));

    assert.deepEqual([decoded.spark, decoded.technique.id], [drawn.sparks[0], drawn.technique.id]);
  }
});

test("границы: последние элементы пулов и последний приём кодируются; значение не из пула и неизвестный приём — ошибка кодирования", () => {
  const last = { domain: SPARK_POOLS.domains.at(-1), constraint: SPARK_POOLS.constraints.at(-1), twist: SPARK_POOLS.twists.at(-1), audience: SPARK_POOLS.audiences.at(-1) };
  const decoded = decodeSpark(encodeSpark(last, TECHNIQUES.at(-1)));

  assert.deepEqual([decoded.spark, decoded.technique.id], [last, TECHNIQUES.at(-1).id]);
  assert.throws(() => encodeSpark({ domain: "выдуманная область", twist: SPARK_POOLS.twists[0] }, TECHNIQUES[0]), /SPARK_CODE_UNKNOWN_VALUE/);
  assert.throws(() => encodeSpark({ domain: SPARK_POOLS.domains[0], twist: SPARK_POOLS.twists[0] }, { id: "nope" }), /SPARK_CODE_UNKNOWN_VALUE/);
});

test("мусор и порча: неверный формат, изменённый знак, без области, из одного ингредиента — честный отказ, а не другая искра", () => {
  const code = encodeSpark({ domain: SPARK_POOLS.domains[5], constraint: SPARK_POOLS.constraints[2], twist: SPARK_POOLS.twists[7] }, TECHNIQUES[3]);

  for (const garbage of ["", "abc", "кофейня", `${code}x`, code.slice(1), "spark_" + code, null, undefined, 12345678]) {
    assert.deepEqual(decodeSpark(garbage), { ok: false, error: "spark_code_invalid" }, String(garbage));
  }

  for (let position = 1; position < code.length; position += 1) {
    const swapped = code.slice(0, position) + (code[position] === "A" ? "B" : "A") + code.slice(position + 1);

    assert.equal(decodeSpark(swapped).ok, false, `изменён знак ${position}`);
  }

  assert.deepEqual(decodeSpark(encodeIndexes(indexes({ constraint: 1, twist: 1 }), 0)), { ok: false, error: "spark_code_invalid" }, "области нет");
  assert.deepEqual(decodeSpark(encodeIndexes(indexes({ domain: 1 }), 0)), { ok: false, error: "spark_code_invalid" }, "один ингредиент");
  assert.equal(decodeSpark(encodeIndexes(indexes({ domain: 1, constraint: 1 }), 0)).ok, true, "два ингредиента — можно");
});

test("правка каталога делает старые коды недействительными: «от прежней версии» или «неверный», но никогда другая искра", () => {
  const spark = { domain: SPARK_POOLS.domains[1], twist: SPARK_POOLS.twists[2] };
  const code = encodeSpark(spark, TECHNIQUES[0]);
  const catalogs = [
    { pools: { ...CODE_POOLS, domains: [...CODE_POOLS.domains, "новая область"] } },
    { pools: { ...CODE_POOLS, twists: [...CODE_POOLS.twists].reverse() } },
    { techniques: [...TECHNIQUES.slice(1), TECHNIQUES[0]] }
  ];

  for (const catalog of catalogs) {
    const decoded = decodeSpark(code, catalog);

    assert.equal(decoded.ok, false);
    assert.ok(["spark_code_outdated", "spark_code_invalid"].includes(decoded.error), decoded.error);
  }

  assert.equal(decodeSpark(code, { pools: { ...CODE_POOLS } }).ok, true, "тот же каталог — тот же код");
});

test("Spark Engine 2: у искры любого режима есть код; восьмизначные коды прежнего каталога — «от прежней версии»", () => {
  const { MODE_POOLS } = require("../../src/ideas/catalog");
  const sparks = [
    { domain: MODE_POOLS.techDomains[0], constraint: MODE_POOLS.techConstraints.at(-1), level: SPARK_POOLS.levels.at(-1) },
    { domain: MODE_POOLS.businessDomains.at(-1), twist: MODE_POOLS.businessTwists[3], audience: MODE_POOLS.businessAudiences.at(-1) },
    { domain: SPARK_POOLS.domains[0], domain2: SPARK_POOLS.domains.at(-1), twist: MODE_POOLS.wildTwists.at(-1) },
    { domain: SPARK_POOLS.domains[2], problem: SPARK_POOLS.problems.at(-1), resource: SPARK_POOLS.resources.at(-1) }
  ];

  for (const spark of sparks) {
    const decoded = decodeSpark(encodeSpark(spark, TECHNIQUES.at(-1)));

    assert.deepEqual(decoded.spark, spark);
  }

  for (const legacy of ["1A2b3C4d", "70000Kx_"]) {
    assert.deepEqual(decodeSpark(legacy), { ok: false, error: "spark_code_outdated" }, legacy);
  }
});
