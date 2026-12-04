const test = require("node:test");
const assert = require("node:assert/strict");
const { withApp } = require("../helpers/app");
const { reply } = require("../helpers/fakeOpenRouter");
const { IDEAS, inlineKeyboard, say, userTurnOf } = require("../helpers/ideasChat");

function lastKeyboard(tg) {
  const call = tg.calls.filter((entry) => entry.method === "sendMessage" && inlineKeyboard(entry.params)?.flat().some((button) => button.callback_data?.startsWith("act:"))).at(-1);

  return call ? { messageId: call.messageId, text: call.params.text, buttons: inlineKeyboard(call.params).flat() } : null;
}

async function press(tg, chatId, keyboard, label, count = 1) {
  const button = keyboard.buttons.find((entry) => entry.text === label);
  const before = tg.texts().length;

  assert.ok(button, `нет кнопки «${label}»`);
  tg.callback({ chatId, data: button.callback_data, messageId: keyboard.messageId });
  await tg.waitFor(() => tg.texts().length >= before + count, 10000, `ответ на «${label}»`);
  await tg.quiet(150);
  return tg.texts().slice(before);
}

test("«🔤 Идея по слову»: кнопка платформы, затем слово — запрос к модели с платформой и словом", async () => {
  await withApp({ env: IDEAS }, async ({ tg, or }) => {
    or.chat = () => reply("Идея: приложение");

    const [ask] = await say(tg, 5701, "🔤 Идея по слову");
    const keyboard = lastKeyboard(tg);

    assert.match(ask, /Для какой платформы/);
    assert.deepEqual(keyboard.buttons.map((button) => button.text), ["🪟 Windows 10/11", "🤖 Android"]);
    assert.equal(or.chatRequests().length, 0, "выбор платформы к модели не ходит");

    const [prompt] = await press(tg, 5701, keyboard, "🤖 Android");

    assert.match(prompt, /Платформа: Android\. Напиши одно слово/);
    assert.deepEqual(await say(tg, 5701, "будильник"), ["Идея: приложение"]);
    assert.match(userTurnOf(or), /Android/);
    assert.match(userTurnOf(or), /будильник/);

    await say(tg, 5701, "просто вопрос");
    assert.doesNotMatch(userTurnOf(or), /Android/, "следующий текст — обычное сообщение");
  });
});

test("/word: платформа и слово сразу, только платформа, слово без платформы; кнопка меню отменяет ожидание", async () => {
  await withApp({ env: IDEAS }, async ({ tg, or }) => {
    or.chat = () => reply("ok");

    await say(tg, 5702, "/word windows облако");
    assert.match(userTurnOf(or), /Windows 10\/11/);
    assert.match(userTurnOf(or), /облако/);

    assert.match((await say(tg, 5702, "/word андроид"))[0], /Платформа: Android/);
    await say(tg, 5702, "Помощь", { count: 1 });
    const requests = or.chatRequests().length;

    await say(tg, 5702, "свободный текст");
    assert.equal(or.chatRequests().length, requests + 1);
    assert.doesNotMatch(userTurnOf(or), /Android/, "после кнопки меню слово больше не ждут");

    await say(tg, 5702, "/word кофе");
    const keyboard = lastKeyboard(tg);

    await press(tg, 5702, keyboard, "🪟 Windows 10/11");
    assert.match(userTurnOf(or), /Windows 10\/11/);
    assert.match(userTurnOf(or), /кофе/, "слово из /word пришло вместе с кнопкой");
  });
});

test("после выбора платформы её название можно использовать как слово или начало темы", async () => {
  await withApp({ env: IDEAS }, async ({ tg, or }) => {
    or.chat = () => reply("Идея: приложение");
    const prompts = [];

    for (const topic of ["Android", "Android   виджет"]) {
      assert.match((await say(tg, 5703, "/word windows"))[0], /Платформа: Windows 10\/11/);
      await say(tg, 5703, topic);
      prompts.push(userTurnOf(or).split("\n").slice(0, 2));
    }

    assert.deepEqual(prompts, [
      ["🔤 Идея по слову для Windows 10/11.", "Слово: Android"],
      ["🔤 Идея по слову для Windows 10/11.", "Слово: Android виджет"]
    ]);
  });
});
