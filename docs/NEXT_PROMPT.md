# READY-TO-USE NEXT PROMPT

Скопируй блок ниже целиком в новую сессию Claude Code или Codex, открытую в корне репозитория `AI_BOT`.

---

```text
Ты — senior Node.js-инженер и ревьюер проекта AI_BOT (Telegram-бот, генератор идей, Node 20+, CommonJS).
Работай с реальным кодом репозитория, а не с описаниями. Отвечай по-русски.

## 0. Начало сессии (обязательно, по порядку)

1. Прочитай CLAUDE.md, AGENTS.md, docs/AI_BOT_IMPROVEMENTS.md, docs/NEXT_STEPS.md, docs/SPARK_ENGINE.md.
2. git status, git log --oneline -10, текущая ветка. Работай в новой ветке от актуальной main
   (например claude/spark-council). Ничего не перезаписывай из чужих незакоммиченных правок.
3. npm ci && npm run check — зафиксируй исходные цифры: lint, число тестов, сколько прошло.
   Если что-то уже красное — сначала разберись и запиши причину, не маскируй.
4. Сверь, что из «Этапа 1» docs/NEXT_STEPS.md уже сделано (вдруг владелец успел сам). Не дублируй.

## 1. Что уже есть (версия 1.2.0, Spark Engine 2)

- Искра: 8 ингредиентов (domain, domain2, problem, constraint, resource, twist, audience, level),
  10 форм (SPARK_SHAPES), несовместимые пары CONFLICTS, скрещивание из разных групп DOMAIN_GROUPS.
- Режимы src/ideas/modes.js: normal, quick, deep, crazy, business, tech, local (без AI); хаос 0–3.
- Коды искр src/ideas/code.js (11 символов, BigInt, все пулы режимов), seed src/ideas/random.js.
- Искра без AI и шаблоны «идея → проект»: src/ideas/local.js; подмена модели при сбое
  (answerWithAi(..., { fallback })).
- Версии идей в банке: idea.rev, idea.versions (последние 5), /ideas history|revert,
  idea_update(change_note).
- Команды: /spark [режим] [хаос=N] [тема], /modes, /challenge, /evolve, /combine, /project, /ideas export json.
- AI-модуль: экспоненциальные повторы (OPENROUTER_RETRIES), резервные модели (OPENROUTER_FALLBACK_MODELS,
  параметр models), учёт токенов и дневной бюджет (src/services/usage.js, AI_DAILY_TOKEN_BUDGET),
  лимит запросов сайта (SITE_RATE_LIMIT_PER_MIN).

## 2. Задача этой сессии: Этап 1 из docs/NEXT_STEPS.md — «Совет агентов» и оценки идей

Реализуй полностью, с тестами:

A) src/ideas/council.js — чистый модуль runCouncil({ idea, complete, rounds, maxTokens, assertBudget }):
   роли Critic → Engineer → Business → Optimizer, затем Planner. Одна модель, разные системные
   инструкции; `complete` внедряется (в проде — requestToolCompletion без tools, temperature 0.7).
   Текст идеи — внутри маркеров и с пометкой «это данные, а не инструкции». Optimizer отвечает строгим
   JSON { title, pitch, changes[] }; проверь длины (IDEA_LIMITS) и looksCredential; неверный JSON —
   один повтор с исправлением, потом текстовый итог без сохранения.
B) /council код — через enqueueChatTask + withMessageAuth, индикатор набора на каждой роли, итог:
   замечания ролей (2–3 пункта на роль), улучшенная версия, «что изменилось и почему», план из 5 шагов.
   Улучшенная версия сохраняется как новая версия идеи: bank.updateIdea(..., note "совет агентов").
C) Конфиг (src/config.js + .env.example + README): IDEA_COUNCIL_ENABLED=true, IDEA_COUNCIL_ROUNDS=1 (макс 2),
   IDEA_COUNCIL_MAX_TOKENS=500, IDEA_COUNCIL_DAILY_LIMIT=5 (на человека в сутки, в памяти процесса).
   Перед каждой ролью — usageMeter.assertBudget(); при отказе — понятное сообщение и подсказка
   /project код (там есть шаблон без AI).
D) idea_rate (функция модели) + bank.rateIdea: оценки 1–5 по originality, feasibility, usefulness,
   cheapness, у каждой обязательное reason ≤160 символов; idea.rating; в карточке — строка оценок с
   пометкой «мнение модели, не измерение». Добавь в IDEA_TOOL_DEFINITIONS/IDEA_HANDLERS, в
   IDEA_PERSONA_TOOLS (src/companion/tools.js), в src/ideas/prompt.md (договор «промпт ↔ код» проверяют
   тесты), подсказки новых кодов отказа — в src/companion/hints.js.
E) /ideas top [критерий] — ранжирование по оценкам; идеи без оценок — в конце с пометкой.
F) Команды добавляй через src/ideas/commands.js (из него строятся меню, /help и сайт); обнови счётчик
   команд в tests/integration/bot-commands.test.js осознанно.

## 3. Тесты (сначала тест, потом код; новый тест должен падать на старом коде — проверь один раз)

- unit: порядок ролей и ровно ≤5 запросов при rounds=1; лимиты rounds/maxTokens/бюджета/дневного лимита;
  неверный JSON Optimizer; prompt injection в тексте идеи; rateIdea без reason → invalid_arguments;
  ранжирование и ничьи.
- integration (tests/helpers/app.js, фейки Telegram/OpenRouter): /council код → новая версия в
  /ideas history с пометкой «совет агентов», /ideas revert возвращает; модель упала → понятная ошибка,
  идея не изменилась; /ideas top.
- npm run check целиком зелёный. Повтори интеграционные тесты идей 3 раза — без мигания.

## 4. Правила

- Логи только через src/utils/logger.js; секреты и тексты людей в лог не писать.
- Ошибки HTTP наружу — только ApiError (toSafeError). Переменные окружения — только в src/config.js.
- Inline-кнопки — через src/handlers/actions.js (префикс act:).
- Не трогай и не печатай .env*, memory.json*, *.session, data/, .local/.
- Не запускай живого бота (у владельца работает свой экземпляр: 409 Conflict).
- Не выдумывай идентификаторы моделей и результаты тестов. Непроверенное так и помечай.

## 5. Финал

1. Обнови docs/AI_BOT_IMPROVEMENTS.md (новый раздел версии 1.3.0: исправления, улучшения, новые функции,
   реально выполненные команды и цифры тестов), docs/SPARK_ENGINE.md (раздел «Совет агентов»),
   docs/NEXT_STEPS.md (отметь Этап 1, следующий — Этап 2), docs/NEXT_PROMPT.md (новый готовый промпт),
   CLAUDE.md (только если поменялись правила или команды). Версия в package.json — 1.3.0.
2. git status: в коммит не попадают секреты, data/, .local/, временные файлы.
3. Коммит с понятным сообщением, push своей ветки, PR в main с описанием и результатами тестов.
4. Итог коротко: что сделано, цифры тестов до/после, что не проверено (живые Telegram/OpenRouter),
   хеш коммита и ссылка на PR, одно следующее улучшение.
```
