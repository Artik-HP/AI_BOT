const crypto = require("crypto");
const { SPARK_POOLS, MODE_POOLS, TECHNIQUES } = require("./catalog");
const { INGREDIENTS, INGREDIENT_POOLS } = require("./spark");

// A spark as a short code, so that a spark rolled on the website can be continued in Telegram (/spark <код>,
// t.me/bot?start=spark_<код>). The code is the place of every ingredient in its pool (0: the ingredient is absent),
// the place of the technique, and a check that depends on the catalog itself: after the pools or techniques change,
// an old code is refused ("от прежней версии"), never read as a different spark. Format: one digit of the catalog's
// version, BODY_LENGTH characters of indexes, two of the check — all of [0-9A-Za-z_-], which Telegram accepts in a
// start parameter.
//
// Spark Engine 2 (modes, src/ideas/modes.js) draws some values from extra pools (business areas, wild twists...). A code
// indexes the base pool followed by those extras (CODE_POOLS), so a spark of any mode has a code, and the body is as
// long as the catalog needs (BODY_LENGTH, eight characters today: eleven in all). Codes of the four-ingredient catalog
// are refused as outdated, never misread.

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";

// Which mode pools extend which base pool in a code. Order matters: it is the order of the indexes.
const CODE_EXTRAS = {
  domains: ["techDomains", "businessDomains"],
  constraints: ["techConstraints"],
  twists: ["wildTwists", "businessTwists"],
  audiences: ["businessAudiences"]
};

const CODE_POOLS = Object.fromEntries(Object.entries(SPARK_POOLS).map(([name, list]) => [
  name,
  [...new Set([...list, ...(CODE_EXTRAS[name] || []).flatMap((extra) => MODE_POOLS[extra])])]
]));

// The fewest base-64 characters that hold every combination of the catalog.
function bodyLengthFor(pools, techniques) {
  const combinations = radixes(pools, techniques).reduce((product, size) => product * BigInt(size), 1n);
  let length = 1;

  while (64n ** BigInt(length) < combinations) {
    length += 1;
  }

  return length;
}

const BODY_LENGTH = bodyLengthFor(CODE_POOLS, TECHNIQUES);
const SPARK_CODE_PATTERN = new RegExp(`^[0-9][A-Za-z0-9_-]{${BODY_LENGTH + 2}}$`);
// The eight-character codes of the first catalog (four ingredients): recognised only to say "от прежней версии".
const LEGACY_CODE_PATTERN = /^[0-9][A-Za-z0-9_-]{7}$/;

// True for anything that is meant as a spark code, current or legacy: such an argument is never read as a topic.
function looksLikeSparkCode(text) {
  return SPARK_CODE_PATTERN.test(text) || LEGACY_CODE_PATTERN.test(text);
}

function fingerprint(pools, techniques) {
  const catalog = { pools: INGREDIENTS.map((name) => pools[INGREDIENT_POOLS[name]] || []), techniques: techniques.map((entry) => entry.id) };

  return crypto.createHash("sha256").update(JSON.stringify(catalog)).digest("hex");
}

function versionOf(print) {
  return String(parseInt(print.slice(0, 2), 16) % 10);
}

function checkOf(print, body) {
  const hash = crypto.createHash("sha256").update(`${print}:${body}`).digest();
  const bits = (hash[0] << 4) | (hash[1] >> 4);

  return ALPHABET[bits >> 6] + ALPHABET[bits & 63];
}

// Mixed radix: one digit per ingredient (pool size + 1, because 0 means "absent") and one for the technique.
function radixes(pools, techniques) {
  return [...INGREDIENTS.map((name) => (pools[INGREDIENT_POOLS[name]] || []).length + 1), techniques.length];
}

// Exported for tests: builds a code from raw indexes (1-based for ingredients, 0 for absent).
// The numbers are BigInt: the product of all pool sizes is far above Number.MAX_SAFE_INTEGER.
function encodeIndexes(indexes, techniqueIndex, { pools = CODE_POOLS, techniques = TECHNIQUES } = {}) {
  const sizes = radixes(pools, techniques);
  const digits = [...indexes, techniqueIndex];
  let value = 0n;

  for (const [position, digit] of digits.entries()) {
    value = value * BigInt(sizes[position]) + BigInt(digit);
  }

  let body = "";

  for (let position = 0; position < BODY_LENGTH; position += 1) {
    body = ALPHABET[Number(value % 64n)] + body;
    value /= 64n;
  }

  if (value) {
    throw new Error("SPARK_CODE_TOO_LARGE");
  }

  const print = fingerprint(pools, techniques);

  return `${versionOf(print)}${body}${checkOf(print, body)}`;
}

function encodeSpark(spark, technique, { pools = CODE_POOLS, techniques = TECHNIQUES } = {}) {
  const indexes = INGREDIENTS.map((name) => {
    if (!Object.hasOwn(spark, name)) {
      return 0;
    }

    const place = (pools[INGREDIENT_POOLS[name]] || []).indexOf(spark[name]);

    if (place < 0) {
      throw new Error("SPARK_CODE_UNKNOWN_VALUE");
    }

    return place + 1;
  });
  const techniqueIndex = techniques.findIndex((entry) => entry.id === technique?.id);

  if (techniqueIndex < 0) {
    throw new Error("SPARK_CODE_UNKNOWN_VALUE");
  }

  return encodeIndexes(indexes, techniqueIndex, { pools, techniques });
}

const INVALID = { ok: false, error: "spark_code_invalid" };

// { ok: true, spark, technique } or { ok: false, error: "spark_code_invalid" | "spark_code_outdated" }. Checked:
// the format, the catalog version, the check, the ranges, an area present and at least two ingredients.
function decodeSpark(code, { pools = CODE_POOLS, techniques = TECHNIQUES } = {}) {
  if (typeof code === "string" && LEGACY_CODE_PATTERN.test(code) && BODY_LENGTH !== 5) {
    return { ok: false, error: "spark_code_outdated" };
  }

  if (typeof code !== "string" || !SPARK_CODE_PATTERN.test(code)) {
    return INVALID;
  }

  const print = fingerprint(pools, techniques);
  const body = code.slice(1, 1 + BODY_LENGTH);

  if (code[0] !== versionOf(print)) {
    return { ok: false, error: "spark_code_outdated" };
  }

  if (code.slice(1 + BODY_LENGTH) !== checkOf(print, body)) {
    return INVALID;
  }

  let value = 0n;

  for (const char of body) {
    value = value * 64n + BigInt(ALPHABET.indexOf(char));
  }

  const sizes = radixes(pools, techniques);
  const digits = [];

  for (let position = sizes.length - 1; position >= 0; position -= 1) {
    digits.unshift(Number(value % BigInt(sizes[position])));
    value /= BigInt(sizes[position]);
  }

  if (value) {
    return INVALID;
  }

  const techniqueIndex = digits.pop();
  const spark = {};

  for (const [position, name] of INGREDIENTS.entries()) {
    if (digits[position]) {
      spark[name] = pools[INGREDIENT_POOLS[name]][digits[position] - 1];
    }
  }

  if (!spark.domain || Object.keys(spark).length < 2 || !techniques[techniqueIndex]) {
    return INVALID;
  }

  return { ok: true, spark, technique: techniques[techniqueIndex] };
}

module.exports = {
  BODY_LENGTH,
  CODE_POOLS,
  SPARK_CODE_PATTERN,
  looksLikeSparkCode,
  encodeSpark,
  encodeIndexes,
  decodeSpark
};
