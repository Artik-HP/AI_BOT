const fs = require("fs");
const path = require("path");
const CONFIG = require("./config");
const logger = require("./utils/logger");
const { systemRng } = require("./companion/rules");
const { TECHNIQUES } = require("./ideas/catalog");
const { IDEA_COMMANDS } = require("./ideas/commands");
const { SHAPE_NAMES, drawSparks, shapeOf, labelOf, formatSpark, formatTechnique } = require("./ideas/spark");
const { encodeSpark } = require("./ideas/code");
const { CHAOS_LEVELS, MAX_CHAOS, MODE_IDS, SPARK_MODES, modeById, profileFor } = require("./ideas/modes");
const { createSeededRng, normalizeSeed } = require("./ideas/random");
const { formatLocalIdea, localIdea } = require("./ideas/local");
const { createRateLimiter } = require("./utils/rateLimit");

// The public website: one landing page with a spark roller. It stays static and secret-free on purpose (public
// routes reveal nothing about people or configuration): the files of public/ are read once at start and served from
// memory, the page is filled in from the configuration (name, link to the bot) and from the same catalog and command
// list the bot uses, and the only dynamic route, GET /api/spark, rolls a spark with the bot's own generator. No AI
// is called and nothing is stored, so open access costs nothing. That is also why the site has no spark history:
// remembering what a visitor saw would tie sparks to people.

const PUBLIC_DIR = path.join(__dirname, "..", "public");

const ASSETS = {
  "/style.css": "text/css; charset=utf-8",
  "/app.js": "text/javascript; charset=utf-8",
  "/favicon.svg": "image/svg+xml"
};

// Everything the page needs comes from its own origin; nothing is inline. The page cannot be framed.
const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin"
};

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

function techniqueCards() {
  return TECHNIQUES
    .map(({ name, how }) => `<li class="card"><h3>${escapeHtml(name)}</h3><p>${escapeHtml(how)}</p></li>`)
    .join("\n          ");
}

function commandRows() {
  return IDEA_COMMANDS
    .map(({ command, description }) => `<li><code>/${escapeHtml(command)}</code><span>${escapeHtml(description)}</span></li>`)
    .join("\n          ");
}

// The mode and chaos pickers come from the same table as /modes in the bot; the description rides in data-hint.
function modeOptions() {
  return SPARK_MODES
    .map((mode) => `<option value="${escapeHtml(mode.id)}" data-hint="${escapeHtml(mode.description)}">${escapeHtml(`${mode.emoji} ${mode.label}`)}</option>`)
    .join("\n              ");
}

function chaosOptions() {
  return ['<option value="">как у режима</option>', ...CHAOS_LEVELS.map(({ level, label, hint }) => `<option value="${level}" data-hint="${escapeHtml(hint)}">${level} · ${escapeHtml(label)}</option>`)]
    .join("\n              ");
}

// One pass over the template, so that a value containing "{{...}}" is never expanded a second time.
function renderPage(template, config = CONFIG) {
  const url = config.PUBLIC_BOT_URL ? escapeHtml(config.PUBLIC_BOT_URL) : "";
  const values = {
    PRODUCT_NAME: escapeHtml(config.PRODUCT_NAME),
    TELEGRAM_BUTTON: url
      ? `<a class="button primary" href="${url}" rel="noopener">Открыть в Telegram</a>`
      : '<p class="hint">Найди бота в Telegram и нажми Start.</p>',
    TELEGRAM_LINK: url ? `<a class="top-link" href="${url}" rel="noopener">Открыть в Telegram</a>` : "",
    TECHNIQUES: techniqueCards(),
    COMMANDS: commandRows(),
    MODE_OPTIONS: modeOptions(),
    CHAOS_OPTIONS: chaosOptions()
  };

  return template.replace(/\{\{([A-Z_]+)\}\}/g, (token, key) => (Object.hasOwn(values, key) ? values[key] : token));
}

// The bot's address with ?start=spark_<код>, built by URL (never by gluing strings); null without PUBLIC_BOT_URL.
function botLink(botUrl, code) {
  if (!botUrl) {
    return null;
  }

  try {
    const url = new URL(botUrl);

    url.searchParams.set("start", `spark_${code}`);
    return url.toString();
  } catch {
    return null;
  }
}

// `text` is the card as the bot writes it, ready to copy; `shape` names which ingredients were drawn; `code` is the
// spark in short form (src/ideas/code.js) and `link` opens it in the bot. `mode` and `chaos` pick the pools and the
// shape weights (src/ideas/modes.js); with a `seed` the same request always gives the same spark and sketch.
// `sketch` is the idea sketch of the local algorithm (src/ideas/local.js): "Искра без AI" right on the page.
function sparkPayload(rng, { shape, botUrl = "", mode = "normal", chaos, seed } = {}) {
  const chosen = modeById(mode) || modeById("normal");
  const profile = profileFor(chosen, chaos);
  const source = seed ? createSeededRng(`site|${chosen.id}|${profile.chaos}|${shape || ""}|${seed}`) : rng;
  const drawn = drawSparks(source, { shape, pools: profile.pools, weights: profile.weights });

  if (!drawn.ok) {
    throw new Error(drawn.error);
  }

  const [spark] = drawn.sparks;
  const { id, name, how } = drawn.technique;
  const code = encodeSpark(spark, drawn.technique);
  const link = botLink(botUrl, code);

  return {
    shape: shapeOf(spark),
    ingredients: Object.entries(spark).map(([key, value]) => ({ key, label: labelOf(key), value })),
    technique: { id, name, how },
    text: [formatSpark(spark), formatTechnique(drawn.technique)].join("\n"),
    code,
    mode: chosen.id,
    chaos: profile.chaos,
    ...(seed ? { seed } : {}),
    sketch: formatLocalIdea(localIdea(spark, drawn.technique, source)),
    ...(link ? { link } : {})
  };
}

// ?mode=business&chaos=2&seed=abc123. Absent or empty means the default; a value that is not known is refused, so a
// typo never silently gives a different kind of spark.
function requestedOptions(query) {
  const single = (value) => (typeof value === "string" ? value.trim().toLowerCase() : value === undefined ? "" : null);
  const [mode, chaos, seed] = [single(query.mode), single(query.chaos), single(query.seed)];

  if (mode === null || (mode && !MODE_IDS.includes(mode))) {
    return { ok: false, error: "unknown_mode" };
  }

  if (chaos === null || (chaos && !(/^\d$/.test(chaos) && Number(chaos) <= MAX_CHAOS))) {
    return { ok: false, error: "bad_chaos" };
  }

  if (seed === null || (seed && !normalizeSeed(seed))) {
    return { ok: false, error: "bad_seed" };
  }

  return { ok: true, mode: mode || "normal", chaos: chaos ? Number(chaos) : undefined, seed: seed ? normalizeSeed(seed) : undefined };
}

// ?shape=minimal and the like. Absent or empty means "let the generator choose"; anything else that is not a known
// shape (also a repeated parameter, which Express turns into a list) is refused.
function requestedShape(query) {
  const raw = query.shape;

  if (raw === undefined || raw === "") {
    return { ok: true, shape: undefined };
  }

  const shape = typeof raw === "string" ? raw.trim().toLowerCase() : "";

  return SHAPE_NAMES.includes(shape) ? { ok: true, shape } : { ok: false };
}

function send(res, type, body, cacheControl) {
  res.set(SECURITY_HEADERS);
  res.set("Content-Type", type);
  res.set("Cache-Control", cacheControl);
  res.send(body);
}

// If public/ cannot be read the Telegram bot must still run: the root page then falls back to a plain line.
function registerSite(app, { config = CONFIG, rng = systemRng, limiter = createRateLimiter({ limit: config.SITE_RATE_LIMIT_PER_MIN ?? 60 }) } = {}) {
  let page = null;
  const assets = new Map();

  // The API is open to anybody, so one address cannot hammer it: a fixed window per minute (SITE_RATE_LIMIT_PER_MIN).
  // Behind a reverse proxy every visitor shares the proxy's address; the limit then works as a global brake.
  app.use("/api", (req, res, next) => {
    const verdict = limiter.take(req.ip || "unknown");

    if (verdict.ok) {
      next();
      return;
    }

    res.set(SECURITY_HEADERS);
    res.set("Retry-After", String(Math.ceil(verdict.retryAfterMs / 1000)));
    res.status(429).json({ ok: false, error: "rate_limited" });
  });

  try {
    page = renderPage(fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8"), config);

    for (const [route, type] of Object.entries(ASSETS)) {
      assets.set(route, { type, body: fs.readFileSync(path.join(PUBLIC_DIR, route.slice(1))) });
    }
  } catch (error) {
    logger.error("The website files could not be read; the root page falls back to plain text:", error);
    page = null;
    assets.clear();
  }

  app.get("/", (req, res) => {
    if (!page) {
      res.send("Bot is alive");
      return;
    }

    send(res, "text/html; charset=utf-8", page, "no-cache");
  });

  for (const [route, asset] of assets) {
    app.get(route, (req, res) => send(res, asset.type, asset.body, "public, max-age=600"));
  }

  app.get("/api/spark", (req, res) => {
    try {
      res.set(SECURITY_HEADERS);
      res.set("Cache-Control", "no-store");

      const asked = requestedShape(req.query);

      if (!asked.ok) {
        res.status(400).json({ ok: false, error: "unknown_shape", shapes: SHAPE_NAMES });
        return;
      }

      const options = requestedOptions(req.query);

      if (!options.ok) {
        res.status(400).json({ ok: false, error: options.error, modes: MODE_IDS, chaos: [0, MAX_CHAOS] });
        return;
      }

      const { mode, chaos, seed } = options;

      res.json(sparkPayload(rng, { shape: asked.shape, botUrl: config.PUBLIC_BOT_URL, mode, chaos, seed }));
    } catch (error) {
      logger.error("Website spark failed:", error);
      res.status(503).json({ ok: false });
    }
  });
}

module.exports = {
  registerSite,
  renderPage,
  sparkPayload,
  escapeHtml
};
