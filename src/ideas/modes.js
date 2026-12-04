const { SPARK_POOLS, MODE_POOLS } = require("./catalog");

// Generation modes of the Spark Engine. A mode is plain data: which pools and shape weights the composer uses, how much
// chaos it starts with, whether the model is called at all, and what the model is asked to do with the spark. The
// /spark command, its buttons, the model's idea_spark, the website and /modes all read this one table, so a mode
// behaves the same everywhere.

// How bold the draw is. Each level re-weights the shapes and decides how many wild twists are mixed in.
const CHAOS_LEVELS = [
  { level: 0, label: "спокойно", hint: "меньше условий, без странных поворотов: идеи ближе к жизни" },
  { level: 1, label: "обычно", hint: "обычная смесь форм, как у искры по умолчанию" },
  { level: 2, label: "смело", hint: "больше условий, чаще скрещивание областей, странные повороты вперемешку с обычными" },
  { level: 3, label: "безумно", hint: "две области из разных миров и только странные повороты; связность проверяет модель" }
];

const MAX_CHAOS = CHAOS_LEVELS.length - 1;

// Shape weights per chaos level (names of SPARK_SHAPES in src/ideas/spark.js; a name not listed keeps its base weight,
// null keeps the base table).
const CHAOS_WEIGHTS = [
  { minimal: 3, maximal: 0, audience_twist: 1, problem_audience: 2, cross: 0 },
  null,
  { classic: 2, minimal: 0, maximal: 3, cross: 2 },
  { classic: 1, minimal: 0, audience_constraint: 0, problem_audience: 0, resourceful: 0, builder: 0, maximal: 2, cross: 5 }
];

const SPARK_MODES = [
  {
    id: "normal",
    emoji: "🎲",
    label: "Искра",
    aliases: ["обычно", "обычная", "normal"],
    description: "три идеи с первым шагом на 15 минут",
    chaos: 1,
    ai: true,
    instruction: "Придумай три идеи, которые учитывают всё выпавшее."
  },
  {
    id: "quick",
    emoji: "⚡",
    label: "Быстрая искра",
    aliases: ["быстро", "быстрая", "quick", "fast"],
    description: "одна идея в двух строках",
    chaos: 1,
    ai: true,
    instruction: "Дай ровно одну идею: название одной строкой и суть одним предложением. Без вступления и без вопроса в конце."
  },
  {
    id: "deep",
    emoji: "🧠",
    label: "Глубокая искра",
    aliases: ["глубоко", "глубокая", "deep", "подробно"],
    description: "одна идея с логикой, плюсами, ограничениями и проверкой",
    chaos: 1,
    ai: true,
    instruction: "Дай одну идею, но глубоко: суть; логика (почему это может сработать); для кого и какую задачу решает; три преимущества; три ограничения или риска; как дёшево проверить за неделю; первый шаг на сегодня."
  },
  {
    id: "crazy",
    emoji: "🤪",
    label: "Безумная искра",
    aliases: ["безумно", "безумная", "crazy", "дико", "wild"],
    description: "самые нестандартные сочетания, но с логикой",
    chaos: 3,
    ai: true,
    instruction: "Придумай три самые смелые идеи из выпавшего. Безумие разрешено, бессмыслица — нет: у каждой одной строкой объясни, на чём держится связь и кому это реально пригодится."
  },
  {
    id: "business",
    emoji: "💼",
    label: "Бизнес-искра",
    aliases: ["бизнес", "business", "стартап", "деньги"],
    description: "продукты, сервисы, автоматизация и способы заработать",
    chaos: 1,
    ai: true,
    pools: (chaos) => ({
      domains: MODE_POOLS.businessDomains,
      twists: chaos >= 2 ? [...MODE_POOLS.businessTwists, ...MODE_POOLS.wildTwists] : MODE_POOLS.businessTwists,
      audiences: MODE_POOLS.businessAudiences
    }),
    weights: { classic: 3, audience_twist: 3, minimal: 0, maximal: 2, problem_audience: 3, cross: 0 },
    instruction: "Придумай три бизнес-идеи. У каждой: что продаём и кому; как зарабатываем; почему купят у нас; самая дешёвая проверка спроса. Любая цифра — только допущение, так и пометь."
  },
  {
    id: "tech",
    emoji: "🛠",
    label: "Техническая искра",
    aliases: ["тех", "техно", "техническая", "tech", "код"],
    description: "программы, Telegram-боты, сайты, AI-агенты, API и автоматизации",
    chaos: 1,
    ai: true,
    pools: () => ({ domains: MODE_POOLS.techDomains, constraints: MODE_POOLS.techConstraints }),
    weights: { audience_constraint: 3, minimal: 0, maximal: 2, problem_twist: 3, cross: 0, builder: 2 },
    instruction: "Придумай три технические идеи (программа, бот, сайт, AI-агент, API или автоматизация). У каждой: что делает; вход и выход; стек одной строкой; MVP в трёх пунктах; главный технический риск."
  },
  {
    id: "local",
    emoji: "📦",
    label: "Искра без AI",
    aliases: ["локально", "локальная", "безии", "без-ai", "офлайн", "оффлайн", "local", "offline"],
    description: "набросок локальным алгоритмом: без модели, без расходов, мгновенно",
    chaos: 1,
    ai: false,
    instruction: ""
  }
];

// Work with ideas that already exist. These are commands of their own, listed here so /modes explains everything in
// one place.
const IDEA_MODES = [
  { emoji: "🧬", label: "Эволюция идеи", usage: "/evolve код", description: "улучшает идею из банка, старая версия остаётся в истории" },
  { emoji: "🧪", label: "Комбинация идей", usage: "/combine код код", description: "скрещивает две идеи из банка в новую" },
  { emoji: "🏗", label: "Идея → проект", usage: "/plan, /spec, /mvp или /project код", description: "план, ТЗ, MVP или всё сразу" },
  { emoji: "🏆", label: "Челлендж дня", usage: "/challenge", description: "одна искра на всех сегодня и задание к ней" }
];

const MODE_IDS = SPARK_MODES.map((mode) => mode.id);
const DEFAULT_MODE = SPARK_MODES[0];

function modeById(id) {
  return SPARK_MODES.find((mode) => mode.id === id) || null;
}

// "Бизнес", "бизнес-искра", "business" → the business mode; anything else → null.
function resolveMode(raw) {
  const text = String(raw ?? "").trim().toLowerCase().replace(/-?искр[аы]$/u, "");

  if (!text) {
    return null;
  }

  return SPARK_MODES.find((mode) => mode.id === text || mode.aliases.includes(text)) || null;
}

function clampChaos(value, fallback = 1) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;

  return Number.isInteger(number) ? Math.min(MAX_CHAOS, Math.max(0, number)) : fallback;
}

// What the composer gets for a mode at a chaos level: the base pools with the mode's replacements, wild twists from
// chaos 2 on for modes that keep the base twists, and the shape weights (the mode's own over the chaos level's).
function profileFor(mode, chaos) {
  const level = clampChaos(chaos, mode.chaos);
  const own = mode.pools ? mode.pools(level) : {};
  const pools = { ...SPARK_POOLS, ...own };

  // Wild twists come with chaos for every mode that keeps the base twists (tech replaces only areas and constraints).
  if (!Object.hasOwn(own, "twists") && level >= 2) {
    pools.twists = level >= 3 ? MODE_POOLS.wildTwists : [...SPARK_POOLS.twists, ...MODE_POOLS.wildTwists];
  }

  const weights = CHAOS_WEIGHTS[level] || mode.weights ? { ...(CHAOS_WEIGHTS[level] || {}), ...(mode.weights || {}) } : undefined;

  return { chaos: level, pools, weights };
}

function chaosLabel(level) {
  return CHAOS_LEVELS[clampChaos(level)].label;
}

module.exports = {
  CHAOS_LEVELS,
  MAX_CHAOS,
  SPARK_MODES,
  IDEA_MODES,
  MODE_IDS,
  DEFAULT_MODE,
  modeById,
  resolveMode,
  clampChaos,
  profileFor,
  chaosLabel
};
