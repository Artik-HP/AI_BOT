// "Искра без AI": a local algorithm that turns a spark into an idea sketch, with no model, no network and no cost. It
// is honest about what it is: a scaffold for thinking (what to combine, which questions to ask, a first step, a cheap
// check, the main risk), not a finished idea. It also stands in for the model when the provider fails, so a spark is
// never answered with an error alone. The same module fills the "Идея → проект" templates (/plan, /spec, /mvp,
// /project) when the model is unavailable.
//
// Every choice goes through the injected rng: a seeded one (src/ideas/random.js) gives the same sketch again.

// Questions that apply a technique to the drawn area; {domain} becomes the area. Three per technique of the catalog
// (tests/unit/ideas-local.test.js checks that every technique has them).
const TECHNIQUE_QUESTIONS = {
  scamper: [
    "Что в «{domain}» можно заменить на противоположное?",
    "С чем «{domain}» можно объединить, чтобы стало вдвое полезнее?",
    "Что из «{domain}» можно убрать совсем, и никто не заметит потери?"
  ],
  reverse: [
    "Как сделать «{domain}» максимально неудобным? Переверни каждый пункт.",
    "Что гарантированно отпугнёт людей от «{domain}»? Сделай наоборот.",
    "Каким был бы худший первый день в «{domain}», и из чего он состоит?"
  ],
  what_if: [
    "Что если «{domain}» станет бесплатным?",
    "Что если «{domain}» запретят на месяц: чем люди его заменят?",
    "Что если всё в «{domain}» будет происходить в десять раз быстрее?"
  ],
  random_word: [
    "Возьми первое слово, которое видишь вокруг, и свяжи его с «{domain}».",
    "Какое действие из этого слова можно перенести в «{domain}»?",
    "Какое чувство вызывает это слово, и где его не хватает в «{domain}»?"
  ],
  analogy: [
    "Как похожую задачу решает природа: муравейник, улей, река?",
    "Как это устроено в аэропорту или театре, и что перенести в «{domain}»?",
    "Какая отрасль уже решила эту проблему, и какой у неё главный принцип?"
  ],
  six_hats: [
    "Факты: что точно известно про «{domain}» и чего не хватает?",
    "Чувства и риски: что раздражает людей в «{domain}» и что может пойти не так?",
    "Выгоды и порядок: кто выиграет первым и какой шаг сделать сегодня?"
  ],
  crazy_eights: [
    "Набросай восемь вариантов для «{domain}» за восемь минут, не оценивая.",
    "Какой вариант из восьми самый странный, и что в нём здравого?",
    "Скрести пятый и восьмой варианты: что получилось?"
  ],
  jobs: [
    "Какую работу человек на самом деле хочет сделать в «{domain}»?",
    "Чем он «нанимает» для этой работы сейчас, и что в этом плохо?",
    "Как выглядел бы результат, если бы работа делалась сама?"
  ],
  extreme_limits: [
    "Как сделать это для «{domain}» за сто рублей?",
    "А за один час и силами одного человека?",
    "Что останется, если убрать всё, кроме самого главного?"
  ],
  extreme_users: [
    "Как это выглядит в «{domain}» для шестилетнего ребёнка?",
    "А для восьмидесятилетнего человека без смартфона?",
    "А для профи, который делает это каждый день?"
  ],
  mashup: [
    "Скрести «{domain}» с самой далёкой областью, которая приходит в голову.",
    "Что полезного получилось на стыке, а что просто смешного?",
    "Кому этот гибрид нужен уже завтра?"
  ],
  five_whys: [
    "Зачем людям вообще «{domain}»? Спроси «почему» пять раз подряд.",
    "Какая причина оказалась самой глубокой?",
    "Какая идея лечит эту причину, а не симптом?"
  ]
};

const FIRST_STEPS = [
  "набросать на бумаге три версии и обвести одну",
  "спросить двух знакомых, болит ли у них эта проблема",
  "поискать, делает ли кто-то уже похожее, и записать отличия",
  "нарисовать первый экран или первую встречу с человеком",
  "записать одной фразой, что человек получит за первую минуту",
  "прикинуть, во сколько обойдётся самая дешёвая проверка",
  "составить список из пяти людей, кому показать первыми",
  "придумать название и проверить, понятно ли оно без объяснений"
];

const CHEAP_CHECKS = [
  "объявление в чате дома или района и подсчёт откликов",
  "страница-заглушка с кнопкой «хочу» и счётчиком нажатий",
  "бумажный прототип на трёх людях из аудитории",
  "пробный запуск вручную для пяти друзей",
  "опрос из трёх вопросов в своём канале или чате",
  "один выходной: сделать вживую и посмотреть, придут ли",
  "предзаказ за символическую сумму",
  "минутное видео с демонстрацией и вопрос «вам надо?»"
];

const RISKS = [
  "интерес есть, а платить или тратить время не готовы",
  "суть трудно объяснить за десять секунд",
  "всё держится на одном человеке и выгорит вместе с ним",
  "похожее уже есть, и отличие неочевидно",
  "первым пользователям нужен сразу готовый результат",
  "правила, разрешения или безопасность окажутся сложнее, чем кажется",
  "нужных людей мало, и до них трудно дотянуться",
  "делать весело, а поддерживать скучно"
];

function pickFrom(list, rng) {
  return list[rng.int(0, list.length - 1)];
}

function capitalize(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

// A working title: the area and the strongest other ingredient. Plain on purpose rather than pretending to be clever.
function sketchTitle(spark) {
  const accent = spark.domain2 || spark.twist || spark.problem || spark.constraint || spark.audience || spark.resource || spark.level;

  return accent ? `${capitalize(spark.domain)} × ${accent}` : capitalize(spark.domain);
}

// One sentence per ingredient, phrased so that the grammatical case of a pool value does not matter.
function sketchLines(spark) {
  const lines = [
    spark.domain2
      ? `Скрестить «${spark.domain}» и «${spark.domain2}»: взять из каждого по одному сильному свойству.`
      : `Область: «${spark.domain}».`
  ];

  if (spark.problem) lines.push(`Боль, которую лечим: ${spark.problem}.`);
  if (spark.twist) lines.push(`Ход: ${spark.twist}.`);
  if (spark.constraint) lines.push(`Жёсткое условие: ${spark.constraint}.`);
  if (spark.resource) lines.push(`Строим из того, что есть: ${spark.resource}.`);
  if (spark.audience) lines.push(`Для кого: ${spark.audience}.`);
  if (spark.level) lines.push(`Масштаб: ${spark.level}.`);

  return lines;
}

// The sketch as data; formatLocalIdea turns it into a message. Three rng calls, always in the same order.
function localIdea(spark, technique, rng) {
  const questions = (TECHNIQUE_QUESTIONS[technique?.id] || TECHNIQUE_QUESTIONS.what_if)
    .map((question) => question.split("{domain}").join(spark.domain));

  return {
    title: sketchTitle(spark),
    lines: sketchLines(spark),
    technique: technique?.name || "Что если",
    questions,
    firstStep: pickFrom(FIRST_STEPS, rng),
    check: pickFrom(CHEAP_CHECKS, rng),
    risk: pickFrom(RISKS, rng)
  };
}

function formatLocalIdea(sketch, { heading = "📦 Набросок без AI" } = {}) {
  return [
    `${heading}: ${sketch.title}`,
    "",
    ...sketch.lines,
    "",
    `Вопросы по приёму «${sketch.technique}»:`,
    ...sketch.questions.map((question, index) => `${index + 1}. ${question}`),
    "",
    `Первый шаг на 15 минут: ${sketch.firstStep}.`,
    `Дешёвая проверка за неделю: ${sketch.check}.`,
    `Главный риск: ${sketch.risk}.`,
    "",
    "Это заготовка для мысли, собранная алгоритмом, а не готовая идея: дорисуй её сам или попроси меня развить."
  ].join("\n");
}

// --- "Идея → проект" without a model: honest templates filled with the idea's own words. ---

const PROJECT_KINDS = {
  plan: { heading: "📋 План реализации", ask: "Построй пошаговый план реализации: 5–7 шагов от сегодняшнего дня до первой проверки на людях, у каждого шага срок и результат, который можно потрогать." },
  spec: { heading: "📐 Техническое задание", ask: "Составь короткое техническое задание: цель; пользователи; три ключевых сценария; функции MVP (не больше трёх); что не входит в MVP; нефункциональные требования; данные; критерии готовности; риски и как их проверить дешевле, чем строить." },
  mvp: { heading: "🚀 MVP-план", ask: "Составь MVP-план на три недели: ядро (одна функция), что делаем вручную, что автоматизируем, одна метрика успеха и правило решения «продолжать / менять / закрыть»." },
  project: { heading: "🏗 Идея → проект", ask: "Преврати идею в проект: краткое ТЗ (цель, пользователи, сценарии, функции MVP), архитектура одним абзацем (компоненты и как связаны), стек одной строкой, список задач на первые две недели в порядке выполнения." }
};

function ideaLine(idea) {
  return `«${idea.title}»${idea.pitch ? ` (${idea.pitch})` : ""}`;
}

function localPlan(idea) {
  return [
    `1. Сегодня: записать одной фразой, какую проблему решает ${ideaLine(idea)} и для кого.`,
    "2. За три дня: поговорить с пятью людьми из аудитории и записать их слова, а не свои догадки.",
    `3. За неделю: собрать самую дешёвую проверку${idea.next_step ? ` (ближайший шаг из банка: ${idea.next_step})` : ""} и показать её этим людям.`,
    "4. За две недели: оставить одну главную функцию, остальное вычеркнуть; сделать её вручную или на коленке.",
    "5. Через месяц: посчитать, сколько людей вернулось сами. Меньше трети — менять идею, а не рекламу."
  ];
}

function localSpec(idea) {
  return [
    `Цель: ${ideaLine(idea)}.`,
    "Пользователи: [кто именно, одним предложением; чем они пользуются сейчас вместо этого].",
    "Сценарии: 1) человек впервые узнаёт и пробует; 2) получает результат; 3) возвращается снова.",
    "Функции MVP: [не больше трёх; каждая отвечает одному сценарию].",
    "Не входит в MVP: [что хочется, но откладывается].",
    "Нефункциональные требования: работает на телефоне; ответ быстрее двух секунд; данные людей не утекают; понятные ошибки.",
    "Данные: [что хранится, где и сколько; что и когда удаляется].",
    "Критерии готовности: три человека из аудитории прошли сценарии 1–3 без подсказок.",
    "Риски: [технический; спрос; деньги и время] — у каждого способ проверить дешевле, чем строить."
  ];
}

function localMvp(idea) {
  return [
    `Ядро: одна функция, без которой ${ideaLine(idea)} теряет смысл.`,
    "Неделя 1: ручная версия (таблица, чат, бумага) для пяти человек.",
    "Неделя 2: автоматизировать самый частый ручной шаг.",
    "Неделя 3: отзывы, исправления и одна метрика (например, сколько людей вернулось).",
    "Решение: продолжать, менять или закрыть — по метрике, а не по настроению.",
    "Бюджет: начать без вложений; любая трата — только после того, как ручная версия кому-то понадобилась."
  ];
}

function localProject(idea, kind = "plan") {
  const { heading } = PROJECT_KINDS[kind] || PROJECT_KINDS.plan;
  let body;

  if (kind === "spec") {
    body = localSpec(idea);
  } else if (kind === "mvp") {
    body = localMvp(idea);
  } else if (kind === "project") {
    body = ["ТЗ:", ...localSpec(idea), "", "MVP:", ...localMvp(idea), "", "Задачи:", ...localPlan(idea)];
  } else {
    body = localPlan(idea);
  }

  return [
    `${heading} — шаблон без AI: ${idea.title}`,
    "",
    ...body,
    "",
    "В квадратных скобках — то, что заполняешь ты: шаблон не знает твоих людей и цифр."
  ].join("\n");
}

module.exports = {
  TECHNIQUE_QUESTIONS,
  PROJECT_KINDS,
  localIdea,
  formatLocalIdea,
  localProject
};
