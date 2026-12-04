const crypto = require("crypto");

// Seeded randomness for the Spark Engine. A draw from a seed is a pure function of that seed and the options: the same
// seed always gives the same spark. The daily challenge uses it (one spark for everybody on one day), and the website
// and the Idea Laboratory use it to compare modes on the same seeds. A spark the person wants to keep or share is
// still shared by its code (src/ideas/code.js), which does not depend on the generator at all.
//
// The generator is sfc32 seeded through cyrb128, both public domain, small and statistically decent. It is NOT
// cryptographic: nobody gains anything by predicting a spark. Fresh seeds come from crypto.randomBytes.

const SEED_PATTERN = /^[a-z0-9]{4,24}$/;
const SEED_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const SEED_LENGTH = 6;

// 128-bit string hash: four 32-bit words that seed sfc32.
function cyrb128(text) {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);

    h1 = h2 ^ Math.imul(h1 ^ code, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ code, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ code, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ code, 2716044179);
  }

  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;

  return [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
}

// A float in [0, 1).
function sfc32(a, b, c, d) {
  return () => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;

    let t = (a + b) | 0;

    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;

    return (t >>> 0) / 4294967296;
  };
}

// Same interface as companion/rules.js systemRng: int(min, max), inclusive on both ends. `calls` counts the numbers
// drawn. The tiny modulo bias of floor(x * n) for n of a few dozen is irrelevant here.
function createSeededRng(seed) {
  const next = sfc32(...cyrb128(String(seed)));

  // Warm-up: sfc32 mixes poorly in its very first outputs for similar seeds ("day20261204" and "day20261205").
  for (let index = 0; index < 12; index += 1) {
    next();
  }

  const rng = {
    calls: 0,
    int(min, max) {
      rng.calls += 1;
      return min + Math.floor(next() * (max - min + 1));
    }
  };

  return rng;
}

// " K3F9A2 " and "#k3f9a2" are the same seed. Returns the bare seed or null.
function normalizeSeed(raw) {
  const seed = String(raw ?? "").trim().toLowerCase().replace(/^[#№]+/, "");

  return SEED_PATTERN.test(seed) ? seed : null;
}

// Six characters without look-alikes (no l, 1, o, 0): easy to retype from a phone. 256 is a multiple of the 32-letter
// alphabet, so `byte % 32` has no bias.
function randomSeed(length = SEED_LENGTH) {
  return Array.from(crypto.randomBytes(length), (byte) => SEED_ALPHABET[byte % SEED_ALPHABET.length]).join("");
}

// The seed of the daily challenge: the same for everybody on one calendar day of `timeZone`.
function dailySeed(now = Date.now(), timeZone = "UTC") {
  const options = { year: "numeric", month: "2-digit", day: "2-digit" };
  let day;

  try {
    day = new Intl.DateTimeFormat("en-CA", { ...options, timeZone }).format(new Date(now));
  } catch {
    day = new Intl.DateTimeFormat("en-CA", { ...options, timeZone: "UTC" }).format(new Date(now));
  }

  return `day${day.replace(/\D/g, "")}`;
}

module.exports = {
  SEED_PATTERN,
  createSeededRng,
  normalizeSeed,
  randomSeed,
  dailySeed
};
