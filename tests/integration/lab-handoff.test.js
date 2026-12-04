const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { withApp } = require("../helpers/app");
const { reply } = require("../helpers/fakeOpenRouter");
const { IDEAS, callsThen, inlineKeyboard, readStore, say } = require("../helpers/ideasChat");

// The live check of 2026-11-03: after the lab, /idea gave three ideas, and "сохрани первую" got the lab's
// "Выбери действие кнопкой" instead of the bank. The generator that the person sees must take the next words.
const USER = 9850;
const ENV = { ...IDEAS, BOT_OWNER_CHAT_ID: String(USER) };
const keycap = (digit) => `${digit}${String.fromCodePoint(0xfe0f)}${String.fromCodePoint(0x20e3)}`;
const IDEA_LIST = [1, 2, 3].map((n) => `${keycap(n)} Идея номер ${n}`).join("\n");
const LAB_HINT = /^Выбери действие кнопкой/;

function labSession(app) {
  try { return JSON.parse(fs.readFileSync(`${app.memoryFile}.lab.json`, "utf8")).scopes[`${USER}:${USER}`].session; }
  catch { return undefined; }
}

test("лаборатория → /idea → «сохрани вторую» обычным текстом: в банке вторая идея, лаборатория закрыта", async () => {
  await withApp({ env: ENV }, async ({ tg, or, app }) => {
    await say(tg, USER, "/lab");
    assert.equal(labSession(app)?.active, true);

    or.chat = () => reply(IDEA_LIST);
    assert.deepEqual(await say(tg, USER, "/idea посты о привычках"), [IDEA_LIST]);
    assert.equal(labSession(app), null, "команда генератора закрыла лабораторию");

    callsThen(or, [["idea_save", { title: "Идея номер 2", pitch: "Вторая из списка." }]], "Сохранил вторую");
    const [answer] = await say(tg, USER, "сохрани вторую идею");

    assert.doesNotMatch(answer, LAB_HINT);
    assert.equal(answer, "Сохранил вторую");
    assert.deepEqual(readStore(app).ideas[`${USER}:${USER}`].map((idea) => idea.title), ["Идея номер 2"]);

    await say(tg, USER, "/menu", { count: 2 });
    assert.match((await say(tg, USER, "/ideas номер"))[0], /^📚 Нашлось 1 из 1:[\s\S]*Идея номер 2/);
  });
});

test("/menu и /start после лаборатории: главное меню закрывает её, обычный текст уходит генератору", async () => {
  await withApp({ env: ENV }, async ({ tg, or, app }) => {
    or.chat = () => reply("Ответ генератора");

    for (const command of ["/menu", "/start"]) {
      await say(tg, USER, "/lab");
      assert.equal(labSession(app)?.active, true);
      await say(tg, USER, command, { count: 2 });
      assert.equal(labSession(app), null, command);
      assert.deepEqual(await say(tg, USER, "придумай про кофе"), ["Ответ генератора"], command);
    }
  });
});

test("кнопка под идеями, нажатая из лаборатории, закрывает её; дальше обычный текст — генератору", async () => {
  await withApp({ env: ENV }, async ({ tg, or, app }) => {
    or.chat = () => reply(IDEA_LIST);
    await say(tg, USER, "придумай про кофе");

    const call = tg.calls.filter((entry) => entry.method === "sendMessage" && inlineKeyboard(entry.params)).at(-1);
    const button = inlineKeyboard(call.params).flat().find((entry) => entry.text === "Развей 2");

    await say(tg, USER, "/lab");
    assert.equal(labSession(app)?.active, true);

    or.chat = () => reply("развиваю вторую");
    const before = tg.texts().length;
    tg.callback({ chatId: USER, data: button.callback_data, messageId: call.messageId });
    await tg.waitFor(() => tg.texts().length > before, 10000, "ответ на «Развей 2»");
    assert.equal(tg.texts().at(-1), "развиваю вторую");
    assert.equal(labSession(app), null);

    or.chat = () => reply("и ещё вариант");
    assert.deepEqual(await say(tg, USER, "а если для студентов?"), ["и ещё вариант"]);
  });
});
