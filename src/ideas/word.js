// "Идея по слову": the person picks a platform (Windows 10/11 or Android), types one word, and the model offers an
// idea of a program for that platform built around the word. Between the press and the word the bot remembers the
// chosen platform for this person in this chat: only in process memory, for a few minutes. A restart, /reset or a
// logout forgets it, and then the next text is an ordinary message again.

const WAIT_MS = 10 * 60 * 1000;
const MAX_WAITING = 5000;
const MAX_WORD_CHARS = 100;

const PLATFORMS = {
  windows: { label: "🪟 Windows 10/11", name: "Windows 10/11" },
  android: { label: "🤖 Android", name: "Android" }
};

// Words a person may type after /word to skip the buttons: "/word android кофе".
const PLATFORM_WORDS = {
  windows: "windows", win: "windows", виндовс: "windows", винда: "windows", пк: "windows", windows10: "windows", windows11: "windows",
  android: "android", андроид: "android", андройд: "android"
};

const ASK_PLATFORM = "🔤 Идея по слову. Для какой платформы придумываем?";
const askWord = (platform) => `Платформа: ${PLATFORMS[platform].name}. Напиши одно слово (или короткую фразу), и я предложу по нему идею программы.`;

// "/word [платформа] [слово]": the first word is a platform only when it is one of PLATFORM_WORDS.
function parseWordArgument(argument) {
  const text = String(argument || "").trim();
  const [first = "", ...rest] = text.split(/\s+/);
  const platform = PLATFORM_WORDS[first.toLowerCase().replace(/[\s/]+/g, "")] || null;

  return { platform, word: cleanWord(platform ? rest.join(" ") : text) };
}

function cleanWord(text) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, MAX_WORD_CHARS);
}

// What makes a program feel native on each platform: the model is pointed at these possibilities.
const PLATFORM_HINTS = {
  windows: "настольное приложение: окно, значок в трее, горячие клавиши, работа с файлами и папками, буфер обмена, автозапуск",
  android: "мобильное приложение: уведомления, виджет на экране, камера, геолокация, датчики, работа одной рукой"
};

// Three numbered ideas (1️⃣ 2️⃣ 3️⃣ in the ideas prompt), so the "Развей / 💾" buttons appear under the answer.
function wordRequest(platform, word) {
  return [
    `🔤 Идея по слову для ${PLATFORMS[platform].name}.`,
    `Слово: ${word}`,
    `Платформа — ${PLATFORMS[platform].name}, ${PLATFORM_HINTS[platform]}.`,
    "Придумай три идеи программы, которые вырастают из этого слова и используют сильные стороны платформы.",
    "Для каждой: название, суть в одном-двух предложениях и первый шаг на 15 минут."
  ].join("\n");
}

function createWordWaits({ now = Date.now, waitMs = WAIT_MS, maxSize = MAX_WAITING } = {}) {
  const waits = new Map();
  const key = (chatId, userId) => `${chatId}:${userId}`;

  function prune() {
    const at = now();

    for (const [name, entry] of waits) {
      if (entry.expires <= at) waits.delete(name);
    }

    while (waits.size > maxSize) {
      waits.delete(waits.keys().next().value);
    }
  }

  return {
    start(chatId, userId, platform) {
      waits.delete(key(chatId, userId));
      waits.set(key(chatId, userId), { platform, expires: now() + waitMs });
      prune();
    },
    // The platform the person is still expected to answer for, once: the wait ends with it.
    take(chatId, userId) {
      prune();
      const entry = waits.get(key(chatId, userId));

      waits.delete(key(chatId, userId));
      return entry?.platform || null;
    },
    cancel(chatId, userId) {
      waits.delete(key(chatId, userId));
    },
    forgetChat(chatId) {
      for (const name of waits.keys()) {
        if (name.split(":")[0] === String(chatId)) waits.delete(name);
      }
    },
    revokeUser(userId) {
      for (const name of waits.keys()) {
        if (name.split(":")[1] === String(userId)) waits.delete(name);
      }
    },
    get size() {
      prune();
      return waits.size;
    }
  };
}

// The waits of the running bot.
const wordWaits = createWordWaits();

module.exports = {
  PLATFORMS,
  ASK_PLATFORM,
  MAX_WORD_CHARS,
  askWord,
  cleanWord,
  parseWordArgument,
  wordRequest,
  createWordWaits,
  wordWaits,
  lifecycleHooks: {
    forgetChat: (chatId) => wordWaits.forgetChat(chatId),
    revokeUser: (userId) => wordWaits.revokeUser(userId)
  }
};
