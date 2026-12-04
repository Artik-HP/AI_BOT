const CONFIG = require("../config");

// What the idea generator adds to the bot's menu: its commands and keyboard buttons. Plain data, so that both the
// Telegram side (src/handlers/ideas.js, src/commands.js) and the website (src/site.js) list the same things.
// The idea bank lives in the companion store, so it goes away together with the model's functions
// (COMPANION_TOOLS_ENABLED=false): nobody could fill it.

const BANK_ENABLED = CONFIG.COMPANION_TOOLS_ENABLED;

const IDEA_BUTTONS = {
  idea: "💡 Новая идея",
  spark: "🎲 Искра",
  brainstorm: "🧠 Штурм",
  word: "🔤 Идея по слову",
  ...(BANK_ENABLED ? { ideas: "📚 Мои идеи" } : {})
};

// One definition per command: the Telegram menu, /help and the website are generated from it.
const IDEA_COMMANDS = [
  { command: "idea", description: "Придумать идеи по теме", usage: "/idea тема - придумать идеи (без темы - случайная искра)" },
  { command: "spark", description: "Случайная искра для идеи", usage: "/spark [режим] [проще|конкретнее] [хаос=0-3] [тема] - случайная искра: область и одно-три условия, плюс приём; /spark код - открыть искру по коду" },
  { command: "modes", description: "Режимы искры и хаос", usage: "/modes - режимы искры (быстрая, глубокая, безумная, бизнес, тех, без AI) и уровни хаоса" },
  { command: "challenge", description: "Челлендж дня", usage: "/challenge - одна искра на всех сегодня и задание к ней; /challenge твоя идея - оценка ответа" },
  { command: "word", description: "Идея программы по слову", usage: "/word [windows|android] [слово] - идея программы для Windows 10/11 или Android по одному слову (без платформы - выбрать кнопкой)" },
  { command: "brainstorm", description: "Мозговой штурм по теме", usage: "/brainstorm тема - мозговой штурм: два приёма и много идей" },
  ...(BANK_ENABLED
    ? [{
      command: "ideas",
      description: "Мои сохранённые идеи",
      usage: "/ideas [статус] [слово] [страница] - мои идеи (например /ideas в работе, /ideas кофе, /ideas 2), /ideas show код - открыть, /ideas history код - версии, /ideas revert код номер - вернуть версию, /ideas export [json] - файлом, /ideas del код - удалить, /ideas clear - очистить все"
    }, {
      command: "evolve",
      description: "Улучшить идею (новая версия)",
      usage: "/evolve код - улучшить сохранённую идею; прежняя версия остаётся в /ideas history"
    }, {
      command: "combine",
      description: "Скрестить две идеи",
      usage: "/combine код код - скрестить две сохранённые идеи в новую"
    }, {
      command: "project",
      description: "Идея → план, ТЗ, MVP",
      usage: "/project код [план|тз|mvp|всё] - превратить идею в план, техзадание, MVP-план или всё сразу"
    }]
    : []),
  { command: "techniques", description: "Приёмы придумывания идей", usage: "/techniques - приёмы, которыми я придумываю идеи" }
];

module.exports = {
  BANK_ENABLED,
  IDEA_BUTTONS,
  IDEA_COMMANDS
};
