const { SPARK_POOLS, SPARK_LABELS, DOMAIN_CATEGORIES, CONFLICTS, TECHNIQUES } = require("./catalog");

// A spark is a handful of random ingredients (area, problem, constraint, twist, audience, ...) that an idea is built
// around. Randomness always comes from the injected `rng` ({ int(min, max) }, inclusive on both ends): the real one is
// crypto-based (companion/rules.js systemRng) or seeded (src/ideas/random.js), tests pass a scripted one.
// Math.random is never used.

const MAX_ATTEMPTS_PER_SPARK = 8;
const NOTHING_AVOIDED = new Set();

// Which pool each ingredient is drawn from. Spelled out, not derived from the name, so that a renamed pool
// cannot silently drop an ingredient. The order of the keys is the order of the card lines. `domain2` is the second
// area of a crossing: it is drawn from the same pool as `domain`, but from another group (see forbiddenFor).
const INGREDIENT_POOLS = {
  domain: "domains",
  domain2: "domains",
  problem: "problems",
  constraint: "constraints",
  resource: "resources",
  twist: "twists",
  audience: "audiences",
  level: "levels"
};

const INGREDIENTS = Object.keys(INGREDIENT_POOLS);

// The shapes a spark can take and how often each is drawn (weights, not percentages). `domain` always comes
// first: it is the anchor the other ingredients hang on, and it is the first line of the card. A shape carries two to
// four ingredients, because more conditions start to contradict each other; "minimal" leaves the model the most room,
// "maximal" is the most concrete. The order inside a shape is the order of the card lines. The generation modes
// (src/ideas/modes.js) re-weight this table instead of keeping their own, so every shape is tested in one place.
const SPARK_SHAPES = [
  { name: "classic", ingredients: ["domain", "constraint", "twist"], weight: 4 },
  { name: "audience_twist", ingredients: ["domain", "twist", "audience"], weight: 2 },
  { name: "audience_constraint", ingredients: ["domain", "constraint", "audience"], weight: 2 },
  { name: "minimal", ingredients: ["domain", "twist"], weight: 1 },
  { name: "maximal", ingredients: ["domain", "constraint", "twist", "audience"], weight: 1 },
  // Start from a pain: "кофейня + очереди и ожидание + сделать это игрой".
  { name: "problem_twist", ingredients: ["domain", "problem", "twist"], weight: 2 },
  { name: "problem_audience", ingredients: ["domain", "problem", "audience"], weight: 1 },
  // Start from what is at hand: "дача + бюджет до 1000 ₽ + старый ноутбук".
  { name: "resourceful", ingredients: ["domain", "constraint", "resource"], weight: 1 },
  // Two areas from different groups and a twist that glues them.
  { name: "cross", ingredients: ["domain", "domain2", "twist"], weight: 1 },
  // What can be built from what is at hand, at a given scale.
  { name: "builder", ingredients: ["domain", "resource", "level"], weight: 1 }
];

const SHAPE_NAMES = SPARK_SHAPES.map((shape) => shape.name);
const CLASSIC = SPARK_SHAPES.find((shape) => shape.name === "classic");

// value → the values it never meets in one spark (CONFLICTS is symmetric).
const CONFLICT_MAP = new Map();

for (const [a, b] of CONFLICTS) {
  for (const [value, partner] of [[a, b], [b, a]]) {
    if (!CONFLICT_MAP.has(value)) {
      CONFLICT_MAP.set(value, new Set());
    }

    CONFLICT_MAP.get(value).add(partner);
  }
}

function pick(list, rng) {
  return list[rng.int(0, list.length - 1)];
}

// Prefers values that were not shown lately. Still exactly one rng call; when everything is avoided (a tiny pool),
// the whole pool is used, so avoiding never makes a spark impossible.
function pickFresh(list, rng, avoid = NOTHING_AVOIDED) {
  const fresh = avoid.size ? list.filter((value) => !avoid.has(value)) : list;

  return pick(fresh.length ? fresh : list, rng);
}

// `forbidden` is strict (a contradiction), `avoid` is a preference (shown lately). Still exactly one rng call.
function pickAllowed(list, rng, avoid, forbidden) {
  const allowed = forbidden.size ? list.filter((value) => !forbidden.has(value)) : list;

  return pickFresh(allowed.length ? allowed : list, rng, avoid);
}

// The table a draw uses: the base weights, or the base shapes re-weighted by a mode (`weights`: name → weight; 0
// drops the shape, a name not listed keeps its base weight). A table that would be empty falls back to the base one.
function shapeTable(weights) {
  if (!weights) {
    return SPARK_SHAPES;
  }

  const table = SPARK_SHAPES
    .map((shape) => ({ ...shape, weight: Object.hasOwn(weights, shape.name) ? weights[shape.name] : shape.weight }))
    .filter((shape) => Number.isInteger(shape.weight) && shape.weight > 0);

  return table.length ? table : SPARK_SHAPES;
}

// One rng call picks the shape: the roll walks over the cumulative weights. If a broken rng answers outside
// its range, the classic shape is the safe answer.
function pickShape(rng, table = SPARK_SHAPES) {
  const total = table.reduce((sum, shape) => sum + shape.weight, 0);
  let roll = rng.int(0, total - 1);

  for (const shape of table) {
    if (roll < shape.weight) {
      return shape;
    }

    roll -= shape.weight;
  }

  return CLASSIC;
}

function shapeNamed(name) {
  const shape = SPARK_SHAPES.find((entry) => entry.name === name);

  if (!shape) {
    throw new Error("UNKNOWN_SPARK_SHAPE");
  }

  return shape;
}

// A second area needs a pool with at least two different areas; any other ingredient needs a non-empty pool.
function hasPool(pools, ingredient) {
  const list = pools[INGREDIENT_POOLS[ingredient]];

  if (ingredient === "domain2") {
    return Array.isArray(list) && new Set(list).size >= 2;
  }

  return Array.isArray(list) && list.length > 0;
}

// What may not be drawn for `ingredient` next to the values already in `spark`: the conflict partners of those values,
// and, for the two areas of a crossing, each other and each other's group.
function forbiddenFor(ingredient, spark, pools) {
  const forbidden = new Set();

  for (const [name, value] of Object.entries(spark)) {
    if (name !== ingredient) {
      for (const partner of CONFLICT_MAP.get(value) || []) {
        forbidden.add(partner);
      }
    }
  }

  const other = ingredient === "domain2" ? spark.domain : ingredient === "domain" ? spark.domain2 : undefined;

  if (other !== undefined) {
    const group = DOMAIN_CATEGORIES[other];

    forbidden.add(other);

    for (const value of group ? pools[INGREDIENT_POOLS[ingredient]] || [] : []) {
      if (DOMAIN_CATEGORIES[value] === group) {
        forbidden.add(value);
      }
    }
  }

  return forbidden;
}

// True when no two values of the spark are a known conflict and its two areas (if any) differ.
function isCoherent(spark) {
  const values = Object.values(spark);

  if (spark.domain2 !== undefined && spark.domain2 === spark.domain) {
    return false;
  }

  return values.every((value) => values.every((other) => !CONFLICT_MAP.get(value)?.has(other)));
}

// Draws a shape (or takes the one asked for, without an rng call), then one value per ingredient in the order of the
// shape, preferring values outside `avoid` and never a value that contradicts one already drawn (CONFLICTS) or, for
// the second area of a crossing, one from the first area's group. An ingredient whose pool is missing or empty is
// skipped; below two ingredients the classic shape is used instead. This guards against trimmed pools and is not the
// normal path. If even the classic shape cannot be built, it throws: a one-line "spark" is worse than none, and the
// callers (idea_spark, the card, the website) already turn an exception into a polite refusal. Exactly one rng call per
// ingredient (plus one for the shape) whatever the conflicts, so a seed always expands the same way.
function composeSpark(pools, rng, { shape, avoid = NOTHING_AVOIDED, weights } = {}) {
  // The area is mandatory even when a trimmed catalog still has several other ingredients.
  if (!hasPool(pools, "domain")) {
    throw new Error("SPARK_POOLS_TOO_SMALL");
  }

  let ingredients = (shape ? shapeNamed(shape) : pickShape(rng, shapeTable(weights))).ingredients.filter((ingredient) => hasPool(pools, ingredient));

  if (ingredients.length < 2) {
    ingredients = CLASSIC.ingredients.filter((ingredient) => hasPool(pools, ingredient));
  }

  if (ingredients.length < 2) {
    throw new Error("SPARK_POOLS_TOO_SMALL");
  }

  const spark = {};

  for (const ingredient of ingredients) {
    const list = pools[INGREDIENT_POOLS[ingredient]];
    const forbidden = forbiddenFor(ingredient, spark, pools);

    // A crossing needs a second, different area; a one-area test pool simply has no crossing.
    if (ingredient === "domain2" && list.every((value) => forbidden.has(value))) {
      continue;
    }

    spark[ingredient] = pickAllowed(list, rng, avoid, forbidden);
  }

  // A crossing that found no second area (a trimmed pool of one group) may leave a single ingredient: refuse it.
  if (Object.keys(spark).length < 2) {
    throw new Error("SPARK_POOLS_TOO_SMALL");
  }

  return spark;
}

// Redraws the named ingredients of a spark and keeps the others: "another twist, the rest is fine". A named
// ingredient the spark did not have is added ("add an audience"). A redrawn ingredient never comes back with its
// old value unless its pool has nothing else, and never contradicts the kept ones. One rng call per redrawn
// ingredient, in the order of the card lines.
function rerollSpark(spark, names, rng, { pools = SPARK_POOLS, avoid = NOTHING_AVOIDED } = {}) {
  const redraw = new Set(names.filter((ingredient) => hasPool(pools, ingredient)));
  const result = {};

  for (const ingredient of INGREDIENTS) {
    if (!redraw.has(ingredient) && Object.hasOwn(spark, ingredient)) {
      result[ingredient] = spark[ingredient];
    }
  }

  for (const ingredient of INGREDIENTS) {
    if (redraw.has(ingredient)) {
      const kept = { ...result };

      delete kept[ingredient];
      result[ingredient] = pickAllowed(pools[INGREDIENT_POOLS[ingredient]], rng, new Set([...avoid, spark[ingredient]]), forbiddenFor(ingredient, kept, pools));
    }
  }

  // Back into the order of the card lines.
  return Object.fromEntries(INGREDIENTS.filter((ingredient) => Object.hasOwn(result, ingredient)).map((ingredient) => [ingredient, result[ingredient]]));
}

function sparkKey(spark) {
  return Object.entries(spark).map(([name, value]) => `${name}=${value}`).join("|");
}

// `count` sparks that differ from one another. Sparks of one answer also avoid each other's values, so three sparks
// do not share an area. The retries are bounded: a tiny pool or an unlucky rng must not loop forever.
function rollSparks(count, rng, { pools = SPARK_POOLS, compose = composeSpark, shape, weights, avoid = NOTHING_AVOIDED } = {}) {
  const sparks = [];
  const seen = new Set();
  const used = new Set(avoid);

  for (let attempt = 0; sparks.length < count && attempt < count * MAX_ATTEMPTS_PER_SPARK; attempt += 1) {
    const spark = compose(pools, rng, { shape, weights, avoid: used });
    const key = sparkKey(spark);

    if (!seen.has(key)) {
      seen.add(key);
      sparks.push(spark);

      for (const value of Object.values(spark)) {
        used.add(value);
      }
    }
  }

  return sparks;
}

// `avoid` holds technique ids shown lately; like ingredients, they are only a preference.
function pickTechnique(rng, techniques = TECHNIQUES, avoid = NOTHING_AVOIDED) {
  const fresh = avoid.size ? techniques.filter((technique) => !avoid.has(technique.id)) : techniques;

  return pick(fresh.length ? fresh : techniques, rng);
}

function techniqueById(id) {
  return TECHNIQUES.find((technique) => technique.id === id) || null;
}

const NOTHING_RECENT = { values: NOTHING_AVOIDED, techniques: NOTHING_AVOIDED, last: null, lastTechnique: null };

// Everything one answer needs: sparks and a technique, as { ok: true, sparks, technique } or { ok: false, error }.
// `recent` is what this chat was shown lately (src/ideas/recent.js); without it the draw is stateless, as on the
// website. A reroll keeps the technique of the spark it changes, unless another one is asked for. The rng is used for
// the sparks first and for the technique last.
function drawSparks(rng, { count = 1, shape, weights, technique, reroll, recent = NOTHING_RECENT, pools = SPARK_POOLS } = {}) {
  let sparks;

  if (reroll?.length) {
    if (!recent.last) {
      return { ok: false, error: "no_previous_spark" };
    }

    sparks = [rerollSpark(recent.last, reroll, rng, { pools, avoid: recent.values })];
  } else {
    sparks = rollSparks(count, rng, { pools, shape, weights, avoid: recent.values });
  }

  if (!sparks.length) {
    return { ok: false, error: "spark_unavailable" };
  }

  let chosen = technique ? techniqueById(technique) : null;

  if (technique && !chosen) {
    throw new Error("UNKNOWN_TECHNIQUE");
  }

  if (!chosen && reroll?.length) {
    chosen = techniqueById(recent.lastTechnique);
  }

  return { ok: true, sparks, technique: chosen || pickTechnique(rng, TECHNIQUES, recent.techniques) };
}

// The name of the shape a spark has, or null (a trimmed pool can produce a composition no shape lists).
function shapeOf(spark) {
  const keys = Object.keys(spark).join(",");

  return SPARK_SHAPES.find((shape) => shape.ingredients.join(",") === keys)?.name || null;
}

function labelOf(name) {
  return SPARK_LABELS[name] || name.charAt(0).toUpperCase() + name.slice(1);
}

// One "Область: библиотека" line per ingredient, in the order the composer produced them.
function formatSpark(spark) {
  return Object.entries(spark).map(([name, value]) => `${labelOf(name)}: ${value}`).join("\n");
}

function formatTechnique(technique) {
  return `Приём «${technique.name}»: ${technique.how}`;
}

module.exports = {
  INGREDIENT_POOLS,
  INGREDIENTS,
  SPARK_SHAPES,
  SHAPE_NAMES,
  shapeTable,
  isCoherent,
  composeSpark,
  rerollSpark,
  rollSparks,
  pickTechnique,
  techniqueById,
  drawSparks,
  shapeOf,
  labelOf,
  formatSpark,
  formatTechnique
};
