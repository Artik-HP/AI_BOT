const path = require("path");
const CONFIG = require("../config");
const logger = require("../utils/logger");
const { safeHandler, trySendMessage } = require("../utils/safe");
const { transcribeAudio } = require("../services/openrouter");
const {
  claimIncomingMessage,
  enqueueChatTask,
  downloadTelegramFile,
  isFileTooLargeError
} = require("../services/telegram");
const { admitMessage, showTyping, messageAuthorized } = require("./guard");
const { replyWithAi } = require("./reply");
const { withMessageAuth } = require("../services/auth");

const AUDIO_ERROR_MESSAGE = "Не получилось обработать голосовое сообщение.";

function describeAudioFailure(error) {
  if (isFileTooLargeError(error) || error.status === 413) { return buildAudioTooLargeMessage(); }
  if (error.code === "STT_TIMEOUT" || ["ECONNABORTED", "ETIMEDOUT"].includes(error.code)) {
    return `${AUDIO_ERROR_MESSAGE} Время ожидания истекло. Отправьте более короткую запись или введите текст вручную.`;
  }
  if ([400, 415, 422].includes(error.status)) {
    return `${AUDIO_ERROR_MESSAGE} Сервис не принял формат записи. Отправьте голосовое Telegram, файл MP3/WAV или введите текст вручную.`;
  }
  return `${AUDIO_ERROR_MESSAGE} Сервис временно недоступен. Повторите позже или введите текст вручную.`;
}

function buildAudioTooLargeMessage() {
  return `Файл слишком большой. Лимит: ${Math.round(CONFIG.MAX_AUDIO_BYTES / 1024 / 1024)} МБ. Отправьте запись покороче или введите текст вручную.`;
}

function getAudioMessage(msg) {
  if (msg.voice?.file_id) {
    return {
      fileId: msg.voice.file_id,
      fileSize: msg.voice.file_size,
      format: "ogg",
      source: "voice"
    };
  }

  if (msg.audio?.file_id) {
    return {
      fileId: msg.audio.file_id,
      fileSize: msg.audio.file_size,
      format: getAudioFormat(msg.audio),
      source: "audio"
    };
  }

  if (msg.document?.file_id && msg.document.mime_type?.startsWith("audio/")) {
    return {
      fileId: msg.document.file_id,
      fileSize: msg.document.file_size,
      format: getAudioFormat(msg.document),
      source: "document"
    };
  }

  return null;
}

function getAudioFormat(file) {
  const mimeFormat = {
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/m4a": "m4a",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/webm": "webm",
    "audio/x-m4a": "m4a",
    "audio/x-wav": "wav"
  }[file.mime_type];

  if (mimeFormat) {
    return mimeFormat;
  }

  const extension = path.extname(file.file_name || "").slice(1).toLowerCase();
  return extension || "ogg";
}

// Download and transcription, then the same reply step as a text message (handlers/reply.js), all in one chat task.
// A failed download or transcription throws to the caller (AUDIO_ERROR_MESSAGE); a failed AI answer after a good
// transcript is handled by replyWithAi and reads like the text error (AI_ERROR_MESSAGE).
async function handleAudioMessage(bot, chatId, msg, audio) {
  if (!messageAuthorized(msg)) return;
  await showTyping(bot, chatId);

  const audioBuffer = await downloadTelegramFile(audio.fileId);
  if (!messageAuthorized(msg)) return;
  const transcript = await transcribeAudio(audioBuffer, audio.format);
  if (!messageAuthorized(msg)) return;
  const caption = msg.caption?.trim();
  const userText = caption
    ? `Voice message transcript: ${transcript}\nCaption: ${caption}`
    : transcript;

  await replyWithAi(bot, msg, userText);
}

function registerVoiceHandler(bot) {
  bot.on("message", safeHandler("Voice message handler", async (msg) => {
    const chatId = msg.chat.id;
    const audio = getAudioMessage(msg);

    if (!audio) {
      return;
    }

    if (!claimIncomingMessage(msg)) {
      return;
    }

    if (!await admitMessage(bot, msg)) {
      return;
    }

    if (audio.fileSize && audio.fileSize > CONFIG.MAX_AUDIO_BYTES) {
      await trySendMessage(bot, chatId, buildAudioTooLargeMessage());
      return;
    }

    await enqueueChatTask(chatId, () => withMessageAuth(msg, async () => {
      try {
        await handleAudioMessage(bot, chatId, msg, audio);
      } catch (error) {
        if (!messageAuthorized(msg)) return;
        logger.error("Audio transcription error:", error, error.transcriptionErrors || "");
        await trySendMessage(bot, chatId, describeAudioFailure(error));
      }
    }));
  }));
}

module.exports = {
  registerVoiceHandler,
  getAudioMessage,
  getAudioFormat,
  handleAudioMessage,
  describeAudioFailure
};
