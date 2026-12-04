const CONFIG = require("../config");
const logger = require("../utils/logger");
const { safeHandler } = require("../utils/safe");
const { createKeyedQueue } = require("../utils/queue");
const { createTtlSet } = require("../utils/ttlSet");
const { cutSafely, splitMessage, TELEGRAM_MESSAGE_LIMIT } = require("../utils/text");
const { draftAccountReply } = require("./openrouter");
const { isAddressedToThisBot } = require("./telegram");
const { auth, runWithLease, withMessageAuth, checkContext } = require("./auth");
const { admitMessage, admitCallback } = require("../handlers/guard");
const { createAccountState, serializePeer, restorePeer } = require("./accountState");
const { remember, flushMemory } = require("./memory");

const { parseBoolean } = CONFIG;
const MAX_BURST_ITEMS = 20;
const MAX_TRACKED_CHATS = 500;
const TASKS_GRACE_MS = 8000;

// Cloud connections to the owner's own Telegram account: loaded only when the assistant is switched on.
let clientFactory = () => {
  const { TelegramClient } = require("telegram");
  const { StringSession } = require("telegram/sessions");

  return new TelegramClient(
    new StringSession(CONFIG.TELEGRAM_STRING_SESSION),
    CONFIG.TELEGRAM_API_ID,
    CONFIG.TELEGRAM_API_HASH,
    { connectionRetries: 5 }
  );
};
let eventFilterFactory = () => {
  const { NewMessage } = require("telegram/events");
  return new NewMessage({ incoming: true });
};

let accountClient = null;
let connecting = null;
let disconnecting = null;
let stopping = null;
const clientHandlers = new WeakMap();
let lifecycleGeneration = 0;
let desiredEnabled = Boolean(CONFIG.ACCOUNT_ASSISTANT_ENABLED);
let controlBot = null;
let started = false;
let handlersRegistered = false;
let autoDowngradeWarned = false;
let accountAssistantEnabled = Boolean(CONFIG.ACCOUNT_ASSISTANT_ENABLED);
let accountAssistantMode = CONFIG.ACCOUNT_ASSISTANT_MODE;
let accountAssistantPrivateOnly = Boolean(CONFIG.ACCOUNT_ASSISTANT_PRIVATE_ONLY);
const accountAssistantAllow = new Set(CONFIG.ACCOUNT_ASSISTANT_ALLOW_CHATS.map(normalizeToken));
const accountAssistantBlock = new Set(CONFIG.ACCOUNT_ASSISTANT_BLOCK_CHATS.map(normalizeToken));

const VALID_MODES = new Set(["approval", "auto", "dry-run"]);
const pendingDrafts = new Map();
let stateStore = null;
let stateLoaded = false;
function journal() {
  stateStore ||= createAccountState(CONFIG.ACCOUNT_ASSISTANT_STATE_FILE);
  return stateStore;
}

function persistDraft(draft, recordIds = []) {
  const saved = { ...draft };
  saved.peerDescriptor = serializePeer(draft.inputChat) || draft.peerDescriptor;
  delete saved.inputChat;
  delete saved.authLease;
  journal().patch({ drafts: { [draft.id]: saved }, incoming: Object.fromEntries(recordIds.map((id) => [id, undefined])) });
}

function deleteDraft(id) {
  journal().update((state) => {
    const now = Date.now();
    for (const recordId of state.drafts[id]?.recordIds || []) {
      state.processed[recordId] = now + CONFIG.PROCESSED_MESSAGE_TTL_MS;
    }
    delete state.drafts[id];
    const retained = Object.entries(state.processed).filter(([, expiry]) => expiry > now).slice(-10000);
    state.processed = Object.fromEntries(retained);
  });
  pendingDrafts.delete(id);
}

function restoreAccountState() {
  if (stateLoaded) { return; }
  const state = journal().snapshot();
  for (const [id, expiry] of Object.entries(state.processed)) {
    if (expiry > Date.now()) { processedMessages.add(id); }
  }
  for (const draft of Object.values(state.drafts)) {
    pendingDrafts.set(draft.id, { ...draft, authLease: null, deliveryUncertain: Boolean(draft.deliveryUncertain || draft.sending), sending: false, redrafting: false });
    for (const id of draft.recordIds || []) { processedMessages.add(id); }
  }
  // Interrupted work is restored for approval only, never automatically sent after a restart.
  for (const entry of Object.values(state.incoming)) {
    const draft = {
      id: createDraftId(), chatId: entry.chatId, senderId: entry.profile.id,
      incomingText: entry.incomingText, reply: "", sendable: false,
      reason: "Работа прервана. Используйте /account_redraft или /account_reply.",
      senderName: entry.profile.name, username: entry.profile.username,
      replyToMessageId: entry.messageId, createdAt: new Date().toISOString(), recordIds: [entry.recordId],
      peerDescriptor: entry.peerDescriptor
    };
    storePendingDraft(draft, [entry.recordId]);
    processedMessages.add(entry.recordId);
  }
  stateLoaded = true;
}
const pendingBursts = new Map();
const lastHandledAt = new Map();
const enqueueChatTask = createKeyedQueue();
const processedMessages = createTtlSet(CONFIG.PROCESSED_MESSAGE_TTL_MS);

// Deterministic guard for the "auto" mode: whatever the model says, a reply that looks like
// money, credentials, a link or contact data is never sent without the owner's approval.
const AUTO_SEND_RISK_RULES = [
  [/https?:\/\/|\bwww\.|\bt\.me\/|\b[a-z0-9-]+\.(?:com|ru|org|net|io|me|ua|by|kz|su)\b/i, "ссылка"],
  [/\b(?:\d{4}[ -]?){3}\d{1,4}\b/, "номер карты"],
  [/\d{10,}/, "длинное число"],
  [/\+\d[\d\s().-]{8,}\d/, "номер телефона"],
  [/\b(?:0x[a-fA-F0-9]{20,}|bc1[a-z0-9]{20,}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})\b/, "криптоадрес"],
  [/\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/, "реквизиты счёта"],
  [/парол|код\s+(?:из\s+)?(?:смс|sms)|\bcvv\b|\bcvc\b|пин-?код|seed|сид-?фраз|секретн/i, "секретные данные"],
  [/перев(?:еди|ожу|ести|од)|деньг|одолж|займ|реквизит|оплат|(?<![\p{L}\p{N}])карт[аыуе](?![\p{L}\p{N}])|\busdt\b|\bbtc\b|биткоин|крипт/iu, "деньги"]
];

// Returns the reason a reply must not be auto-sent, or null when it looks harmless.
function findAutoSendRisk(text) {
  for (const [pattern, reason] of AUTO_SEND_RISK_RULES) {
    if (pattern.test(String(text || ""))) {
      return reason;
    }
  }

  return null;
}

function normalizeToken(value) {
  return String(value || "").trim().replace(/^@/, "").toLowerCase();
}

function normalizeId(value) {
  return value == null ? "" : String(value);
}

function getAccountAssistantMode() {
  return accountAssistantMode;
}

// "auto" sends from the personal account without asking, so it needs a list of people it may talk to.
function getEffectiveMode() {
  if (accountAssistantMode === "auto" && !accountAssistantAllow.size && !CONFIG.ACCOUNT_ASSISTANT_AUTO_ALLOW_ANY) {
    return "approval";
  }

  return accountAssistantMode;
}

function warnIfAutoDowngraded() {
  if (getEffectiveMode() === accountAssistantMode || autoDowngradeWarned) {
    return;
  }

  autoDowngradeWarned = true;
  logger.warn(
    "Режим auto работает как approval, пока пуст allow-list (ACCOUNT_ASSISTANT_ALLOW_CHATS). " +
    "Для автоответов любым контактам задайте ACCOUNT_ASSISTANT_AUTO_ALLOW_ANY=true (небезопасно)."
  );
}

function getAccountAssistantStatus() {
  return {
    enabled: accountAssistantEnabled,
    started,
    connected: Boolean(accountClient?.connected),
    mode: getAccountAssistantMode(),
    effectiveMode: getEffectiveMode(),
    privateOnly: accountAssistantPrivateOnly,
    pendingDrafts: pendingDrafts.size,
    allowListSize: accountAssistantAllow.size,
    blockListSize: accountAssistantBlock.size,
    queuedTasks: enqueueChatTask.getStats().pending,
    queuedBursts: pendingBursts.size,
    storage: stateStore ? stateStore.health() : { ready: false, state: "not-opened" },
    ownerChatIdConfigured: Boolean(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID)
  };
}

function getMissingConfig() {
  const missing = [];

  if (!Number.isFinite(CONFIG.TELEGRAM_API_ID) || CONFIG.TELEGRAM_API_ID <= 0) {
    missing.push("TELEGRAM_API_ID");
  }

  if (!CONFIG.TELEGRAM_API_HASH) {
    missing.push("TELEGRAM_API_HASH");
  }

  if (!CONFIG.TELEGRAM_STRING_SESSION) {
    missing.push("TELEGRAM_STRING_SESSION");
  }

  if (getEffectiveMode() !== "auto" && !CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID) {
    missing.push("ACCOUNT_ASSISTANT_OWNER_CHAT_ID");
  }

  return missing;
}

function buildSenderName(sender) {
  const firstName = sender?.firstName || sender?.first_name || "";
  const lastName = sender?.lastName || sender?.last_name || "";
  const fullName = `${firstName} ${lastName}`.trim();
  return fullName || sender?.title || "unknown";
}

function buildSenderProfile(sender, message) {
  return {
    id: normalizeId(sender?.id || message.senderId),
    chatId: normalizeId(message.chatId || message.senderId || sender?.id),
    username: sender?.username || "",
    name: buildSenderName(sender),
    isBot: Boolean(sender?.bot)
  };
}

// Only stable identifiers: the display name is chosen by the sender and proves nothing.
function getPeerKeys(profile) {
  return [
    profile.chatId,
    profile.id,
    profile.username,
    profile.username ? `@${profile.username}` : ""
  ].map(normalizeToken).filter(Boolean);
}

function isPeerBlocked(profile) {
  const keys = getPeerKeys(profile);
  return keys.some((key) => accountAssistantBlock.has(key));
}

function isPeerAllowed(profile) {
  if (accountAssistantAllow.size === 0) {
    return true;
  }

  const keys = getPeerKeys(profile);
  return keys.some((key) => accountAssistantAllow.has(key));
}

function setAccountAssistantMode(mode) {
  const cleanMode = String(mode || "").trim().toLowerCase();

  if (!VALID_MODES.has(cleanMode)) {
    return false;
  }

  accountAssistantMode = cleanMode;
  lifecycleGeneration += 1;
  return true;
}

function addPeerToSet(set, value) {
  const token = normalizeToken(String(value || ""));

  if (!token) {
    return false;
  }

  set.add(token);
  return true;
}

function removePeerFromSet(set, value) {
  const token = normalizeToken(String(value || ""));

  if (!token) {
    return false;
  }

  return set.delete(token);
}

function shouldHandlePeer(profile) {
  if (profile.isBot) {
    return false;
  }

  if (isPeerBlocked(profile)) {
    return false;
  }

  return isPeerAllowed(profile);
}

function trimText(text, maxLength = TELEGRAM_MESSAGE_LIMIT) {
  const cleanText = String(text || "").trim();

  if (cleanText.length <= maxLength) {
    return cleanText;
  }

  return `${cutSafely(cleanText, maxLength - 3).trim()}...`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatPeerSet(set) {
  return set.size ? Array.from(set).sort().join(", ") : "none";
}

function resolvePeer(value) {
  const raw = String(value || "").trim();

  if (!raw) {
    return null;
  }

  return /^-?\d+$/.test(raw) ? Number(raw) : raw;
}

function describeModes() {
  const effective = getEffectiveMode();
  return effective === getAccountAssistantMode()
    ? effective
    : `${getAccountAssistantMode()} (работает как ${effective}: пуст allow-list)`;
}

function buildAccountAssistantHelpText() {
  return [
    "Account assistant команды для владельца:",
    "/account_help — показать это сообщение",
    "/account_status — статус аккаунт-ассистента",
    "/account_pending [страница] — черновики, состояние и действия",
    "/account_preview id — повторить предпросмотр без новой AI-генерации",
    "/account_send <id> — отправить черновик",
    "/account_drop <id> — отклонить черновик",
    "/account_reply <id> текст — отправить собственный ответ",
    "/account_redraft <id> — получить новый черновик AI",
    "/account_message <chatId|@username> текст — отправить сообщение от аккаунта",
    "/account_mode [approval|auto|dry-run] — просмотреть или сменить режим",
    "/account_private [true|false] — включить/выключить только личные чаты",
    "/account_allow <chatId|@username> — добавить в разрешённые чаты",
    "/account_block <chatId|@username> — добавить в блок-лист",
    "/account_unallow <chatId|@username> — убрать из разрешённых",
    "/account_unblock <chatId|@username> — убрать из блок-листа",
    "/account_config — показать текущие настройки",
    "",
    "Режим, списки и private-only, изменённые командами, действуют до перезапуска бота.",
    "Постоянные значения задаются в .env."
  ].join("\n");
}

function buildAccountAssistantConfigText() {
  return [
    "Account assistant конфигурация:",
    `enabled: ${accountAssistantEnabled}`,
    `mode: ${describeModes()}`,
    `privateOnly: ${accountAssistantPrivateOnly}`,
    `allow list: ${formatPeerSet(accountAssistantAllow)}`,
    `block list: ${formatPeerSet(accountAssistantBlock)}`,
    `pending drafts: ${pendingDrafts.size}`,
    `owner chat id configured: ${Boolean(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID)}`
  ].join("\n");
}

async function sendDirectAccountMessage(chatId, text) {
  if (!auth.authenticated(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID)) throw new Error("AUTH_REQUIRED");
  if (getEffectiveMode() === "dry-run") {
    throw new Error("DRY-RUN: отправка отключена. Сначала выберите режим approval.");
  }
  if (!accountClient) {
    throw new Error("Account client is not connected");
  }

  const peer = resolvePeer(chatId);

  if (!peer) {
    throw new Error("Неверный chatId или @username");
  }

  return accountClient.sendMessage(peer, {
    message: String(text || "").trim(),
    linkPreview: false
  });
}

function createDraftId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

// The owner is a person, not just a chat: in a group the chat id alone would let every member in.
function isOwnerActor(chatId, userId) {
  const ownerId = CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID;

  return Boolean(
    ownerId &&
    String(chatId) === String(ownerId) &&
    userId != null && String(userId) === String(ownerId)
  );
}

function buildDraftNotice(draft, title = "Новый входящий в Telegram-аккаунте") {
  const incomingText = trimText(draft.incomingText, 1200);
  const replyText = trimText(draft.reply || "Черновик не создан.", 1200);
  const reason = trimText(draft.reason || "-", 400);
  const text = [
    title,
    `ID: ${draft.id}`,
    `От: ${draft.senderName}${draft.username ? ` (@${draft.username})` : ""}`,
    `Chat ID: ${draft.chatId}`,
    "",
    "Сообщение:",
    incomingText,
    "",
    "Черновик:",
    replyText,
    "",
    `Решение AI: ${draft.sendable ? "можно отправить" : "нужно подтверждение"}`,
    `Причина: ${reason}`,
    draft.deliveryUncertain ? "Предыдущая отправка прервана: проверьте Telegram перед повтором." : "",
    draft.autoBlockedReason ? `Автоотправка заблокирована: ${draft.autoBlockedReason}` : "",
    "",
    `Свой текст: /account_reply ${draft.id} твой ответ`
  ].filter((line, index, lines) => line !== "" || lines[index - 1] !== "").join("\n");

  return trimText(text, TELEGRAM_MESSAGE_LIMIT);
}

function buildDraftKeyboard(id, revision = 0) {
  const suffix = revision ? `:${revision}` : "";
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "Отправить", callback_data: `account:send:${id}${suffix}` },
          { text: "Редрафт", callback_data: `account:redraft:${id}${suffix}` }
        ],
        [
          { text: "Отклонить", callback_data: `account:drop:${id}${suffix}` },
          { text: "Заблокировать отправителя", callback_data: `account:block:${id}${suffix}` }
        ]
      ]
    }
  };
}

// Blocks by the stable ids as well as by the username: changing a username must not lift the block.
function blockDraftSender(draft) {
  if (!draft) {
    return false;
  }

  const targets = [draft.senderId, draft.username].filter(Boolean);

  if (!targets.length && draft.chatId) {
    targets.push(draft.chatId);
  }

  return targets.map((target) => addPeerToSet(accountAssistantBlock, target)).some(Boolean);
}

async function editOwnerNotice(draft, text, refreshKeyboard = false) {
  if (!auth.valid(draft.authLease)) return false;
  if (!controlBot || !draft.noticeMessageId || !CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID) {
    return false;
  }

  return controlBot.editMessageText(trimText(text, TELEGRAM_MESSAGE_LIMIT), {
    chat_id: CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID,
    message_id: draft.noticeMessageId,
    ...(refreshKeyboard ? {
      reply_markup: buildDraftKeyboard(draft.id, draft.previewRevision).reply_markup
    } : {})
  }).then(() => true, () => false);
}

async function notifyOwner(chatId, text) {
  try { checkContext(); } catch { return; }
  if (!controlBot || !chatId || !auth.authenticated(chatId)) {
    return;
  }

  await controlBot.sendMessage(chatId, trimText(text, TELEGRAM_MESSAGE_LIMIT)).catch(() => {});
}

function storePendingDraft(draft, recordIds = []) {
  persistDraft(draft, recordIds);
  pendingDrafts.set(draft.id, draft);
}

async function notifyOwnerAboutDraft(draft, title) {
  if (!auth.valid(draft.authLease)) throw new Error("AUTH_REQUIRED");
  if (!controlBot || !CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID) {
    logger.warn("Account assistant draft skipped: owner chat id is not configured.");
    return;
  }

  if (pendingDrafts.get(draft.id) !== draft) throw new Error("Draft not found or expired");
  const notice = await controlBot.sendMessage(
    CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID,
    buildDraftNotice(draft, title),
    buildDraftKeyboard(draft.id, draft.previewRevision)
  );

  if (pendingDrafts.get(draft.id) === draft) {
    const notified = { ...draft, noticeMessageId: notice.message_id, requiresPreview: false };
    persistDraft(notified);
    Object.assign(draft, notified);
  }
}

async function sendAccountText(draft, text, automatic) {
  if (!auth.valid(draft.authLease)) throw new Error("AUTH_REQUIRED");
  if (getEffectiveMode() === "dry-run") {
    throw new Error("DRY-RUN: отправка отключена. Сначала выберите режим approval.");
  }
  const message = trimText(text, CONFIG.ACCOUNT_ASSISTANT_MAX_TEXT_CHARS);

  if (!message) {
    throw new Error("Cannot send an empty account reply");
  }

  const client = accountClient;
  if (!client?.connected || !accountAssistantEnabled) {
    throw new Error("Account client is not connected");
  }
  const peer = draft.inputChat || restorePeer(draft.peerDescriptor) || await client.getInputEntity(resolvePeer(draft.chatId));
  function assertSendAllowed() {
    if (!auth.valid(draft.authLease) || client !== accountClient || !accountAssistantEnabled || getEffectiveMode() === "dry-run" ||
        (automatic && (getEffectiveMode() !== "auto" || automatic.generation !== lifecycleGeneration || !desiredEnabled ||
          !shouldHandlePeer(automatic.profile) || (accountAssistantPrivateOnly && !automatic.isPrivate)))) {
      throw new Error("Account send cancelled because the owner changed the assistant state");
    }
  }
  assertSendAllowed();
  try {
    return await client.sendMessage(peer, {
      message,
      replyTo: draft.replyToMessageId,
      linkPreview: false
    });
  } catch (error) {
    if (!draft.replyToMessageId || !/^(?:REPLY_MESSAGE_ID_INVALID|MSG_ID_INVALID)$/.test(error?.errorMessage || "")) {
      throw error;
    }
    assertSendAllowed();

    return client.sendMessage(peer, {
      message,
      linkPreview: false
    });
  }
}

function createBusyError() {
  return Object.assign(new Error("Draft is already being sent"), { code: "DRAFT_BUSY" });
}

// Only one caller at a time may send a draft: a double tap must not message the contact twice.
function getActiveDraft(id) {
  const draft = pendingDrafts.get(id);
  if (!draft) return null;
  // On restart the process has no old login leases. Only a newly authenticated owner can recover a saved draft.
  draft.authLease ??= auth.capture(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID);
  if (!auth.valid(draft.authLease)) return null;
  return draft;
}

function claimDraft(id, allowUnreviewed = false) {
  const draft = getActiveDraft(id);

  if (!draft) {
    throw new Error("Draft not found or expired");
  }

  if (Date.now() - Date.parse(draft.updatedAt || draft.createdAt) >= CONFIG.ACCOUNT_ASSISTANT_DRAFT_TTL_MS) {
    throw new Error("Draft expired; use /account_redraft before sending");
  }

  if (draft.sending) {
    throw createBusyError();
  }
  if (draft.redrafting) { throw createBusyError(); }
  if (draft.requiresPreview && !allowUnreviewed) { throw new Error("Draft preview not delivered; use /account_redraft or /account_reply"); }

  draft.sending = true;
  return draft;
}

async function sendPendingDraft(id, overrideText, automatic) {
  const draft = claimDraft(id, Boolean(overrideText || automatic));

  try {
    persistDraft(draft);
    await sendAccountText(draft, overrideText || draft.reply, automatic);
  } catch (error) {
    draft.sending = false;
    draft.deliveryUncertain = /ECONNRESET|ETIMEDOUT|ECONNABORTED|TIMEOUT/.test(String(error?.code || error?.message || ""));
    persistDraft(draft);
    throw error;
  }

  if (!draft.userRemembered) { remember(`account:${draft.chatId}`, { role: "user", content: draft.incomingText }); }
  remember(`account:${draft.chatId}`, { role: "assistant", content: trimText(overrideText || draft.reply, CONFIG.ACCOUNT_ASSISTANT_MAX_TEXT_CHARS) });
  try {
    if (!flushMemory()) { throw new Error("Conversation memory commit failed"); }
    deleteDraft(id);
  } catch {
    draft.deliveryUncertain = true;
    await notifyOwner(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID, "Telegram подтвердил отправку, но результат не записан в журнал. Не повторяйте отправку; проверьте переписку и восстановите запись журнала.");
    throw new Error("Telegram confirmed delivery; journal commit failed. Do not resend without checking Telegram.");
  }
  await editOwnerNotice(draft, `Отправлено в аккаунт.\n\nID: ${draft.id}\nКому: ${draft.senderName}`);
}

function getRemainingThrottleMs(chatId) {
  const lastHandled = lastHandledAt.get(String(chatId)) || 0;
  return Math.max(0, CONFIG.ACCOUNT_ASSISTANT_MIN_INTERVAL_MS - (Date.now() - lastHandled));
}

function markHandled(chatId) {
  const key = String(chatId);

  lastHandledAt.delete(key);
  lastHandledAt.set(key, Date.now());

  if (lastHandledAt.size > MAX_TRACKED_CHATS) {
    lastHandledAt.delete(lastHandledAt.keys().next().value);
  }
}

// Messages that arrive too soon after the previous one are not dropped: they are collected
// and handled together as one draft once the interval has passed.
function addToBurst(entry, waitMs) {
  const key = String(entry.chatId);
  let burst = pendingBursts.get(key);

  if (!burst) {
    burst = { items: [], timer: null };
    burst.timer = setTimeout(() => flushBurst(key), Math.max(waitMs, 0));
    burst.timer.unref?.();
    pendingBursts.set(key, burst);
  }

  burst.items.push(entry);

  if (burst.items.length > MAX_BURST_ITEMS) {
    clearTimeout(burst.timer);
    flushBurst(key);
  }
}

function flushBurst(key) {
  const burst = pendingBursts.get(key);

  pendingBursts.delete(key);

  if (burst) burst.items = burst.items.filter((entry) => auth.valid(entry.authLease));

  if (!burst?.items.length) {
    return;
  }

  const last = burst.items[burst.items.length - 1];
  const combinedText = burst.items.map((item) => item.incomingText).join("\n");

  const generation = burst.items.every((item) => item.generation === last.generation) ? last.generation : -1;
  dispatchEntry({ ...last, generation, incomingText: combinedText, recordIds: burst.items.flatMap((item) => item.recordIds) })
    .catch((error) => logger.error("Account assistant task failed:", error));
}

function dispatchEntry(entry) {
  markHandled(entry.chatId);
  return enqueueChatTask(entry.chatId, () => runWithLease(entry.authLease, () => processEntry(entry)));
}

function canFinishDraft(authLease) {
  return auth.valid(authLease) && (accountAssistantEnabled || Boolean(stopping)) && stateStore?.health().ready;
}

async function processEntry({ authLease, message, inputChat: acceptedInputChat, incomingText, profile, chatId, generation, isPrivate, recordIds = [] }) {
  if (!canFinishDraft(authLease)) return;
  if (CONFIG.ACCOUNT_ASSISTANT_REPLY_DELAY_MS > 0) {
    await delay(CONFIG.ACCOUNT_ASSISTANT_REPLY_DELAY_MS);
  }

  const inputChat = acceptedInputChat || await message.getInputChat();
  if (!canFinishDraft(authLease)) return;

  if (!inputChat) {
    logger.warn(`Account assistant skipped ${chatId}: could not resolve input chat.`);
    return;
  }

  let draft;

  try {
    draft = await draftAccountReply(`account:${chatId}`, incomingText, profile);
    if (!canFinishDraft(authLease)) return;
  } catch (error) {
    logger.error(`Account assistant could not draft a reply for ${chatId}:`, error);
    await notifyOwner(
      CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID,
      `Не удалось подготовить черновик для ${profile.name}${profile.username ? ` (@${profile.username})` : ""}: сбой AI-запроса, подробности в логе.`
    );
    return;
  }

  const userRemembered = flushMemory();
  const pendingDraft = {
    authLease,
    id: createDraftId(),
    chatId,
    senderId: profile.id,
    inputChat,
    replyTo: message.id,
    replyToMessageId: message.id,
    incomingText,
    reply: draft.reply,
    sendable: draft.sendable,
    reason: draft.reason,
    senderName: profile.name,
    username: profile.username,
    createdAt: new Date().toISOString(),
    recordIds,
    userRemembered,
    requiresPreview: true
  };
  storePendingDraft(pendingDraft, recordIds);

  const mode = getEffectiveMode();
  const stillAllowed = desiredEnabled && accountAssistantEnabled && generation === lifecycleGeneration &&
    shouldHandlePeer(profile) && (!accountAssistantPrivateOnly || isPrivate);
  const autoRisk = mode === "auto" && draft.sendable
    ? (!stillAllowed ? "Настройки или состояние изменились: требуется подтверждение" : findAutoSendRisk(draft.reply))
    : null;

  if (mode === "auto" && draft.sendable && !autoRisk) {
    await sendPendingDraft(pendingDraft.id, undefined, { generation, profile, isPrivate });
    logger.info(`Account assistant auto-replied to ${chatId}`);
    await notifyOwner(
      CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID,
      `Авто-ответ отправлен: ${profile.name}${profile.username ? ` (@${profile.username})` : ""}\n\nСообщение: ${trimText(incomingText, 300)}\nОтвет: ${trimText(draft.reply, 300)}`
    );
  } else if (mode === "dry-run") {
    await notifyOwnerAboutDraft(pendingDraft, "DRY-RUN: черновик без отправки");
  } else {
    pendingDraft.autoBlockedReason = autoRisk || "";
    await notifyOwnerAboutDraft(pendingDraft);
  }
}

async function processIncomingAccountMessage(event) {
  const authLease = auth.capture(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID);
  if (!auth.valid(authLease)) return;
  if (!accountAssistantEnabled || !started || !accountClient) {
    return;
  }
  const generation = lifecycleGeneration;

  const message = event.message;

  if (!message || message.out) {
    return;
  }

  const isPrivate = Boolean(event.isPrivate || message.isPrivate);

  if (accountAssistantPrivateOnly && !isPrivate) {
    return;
  }

  const incomingText = String(message.text || message.message || message.rawText || "").trim();

  if (!incomingText) {
    return;
  }

  const sender = await message.getSender().catch(() => null);
  const profile = buildSenderProfile(sender, message);
  if (!accountAssistantEnabled || !desiredEnabled || stopping) { return; }
  const chatId = profile.chatId || profile.id;

  // A message without an id cannot be deduplicated, so it is let through rather than mistaken for a repeat.
  const isRepeat = message.id ? processedMessages.has(`${chatId}:${message.id}`) : false;

  if (!chatId || !shouldHandlePeer(profile) || isRepeat) {
    return;
  }

  const recordId = message.id ? `${chatId}:${message.id}` : createDraftId();
  const inputChat = await message.getInputChat();
  if (!auth.valid(authLease) || generation !== lifecycleGeneration || !inputChat || !accountAssistantEnabled || !desiredEnabled || stopping) { return; }
  if (processedMessages.has(recordId)) { return; }
  journal().patch({ incoming: { [recordId]: { recordId, chatId, incomingText, profile, messageId: message.id, isPrivate, peerDescriptor: serializePeer(inputChat) } } });
  processedMessages.add(recordId);
  const entry = { authLease, message, inputChat, incomingText, profile, chatId, isPrivate, generation, recordIds: [recordId] };
  const waitMs = getRemainingThrottleMs(chatId);

  if (waitMs > 0 || pendingBursts.has(String(chatId))) {
    addToBurst(entry, waitMs);
    return;
  }

  // Not awaited: a slow AI request for one contact must not hold up the Telegram update loop.
  dispatchEntry(entry).catch((error) => logger.error("Account assistant task failed:", error));
}

async function answerCallback(query, text, showAlert = false) {
  await controlBot.answerCallbackQuery(query.id, { text, show_alert: showAlert }).catch(() => {});
}

function describeSender(draft) {
  return `${draft.senderName}${draft.username ? ` (@${draft.username})` : ""}`;
}

async function handleAccountCallback(query) {
  return runWithLease(auth.capture(query.from?.id), () => handleAuthenticatedAccountCallback(query));
}

async function handleAuthenticatedAccountCallback(query) {
  const data = query.data || "";

  if (!data.startsWith("account:")) {
    return;
  }

  if (!isOwnerActor(query.message?.chat?.id, query.from?.id)) {
    await answerCallback(query, "Эта кнопка доступна только владельцу.");
    return;
  }
  if (!await admitCallback(controlBot, query)) return;

  const [, action, id, revision] = data.split(":");
  if (action === "page") {
    await sendPendingList(query.message.chat.id, id);
    await answerCallback(query, "Список обновлён.");
    return;
  }
  const draft = getActiveDraft(id);

  try {
    if (!draft) {
      await answerCallback(query, "Черновик уже отправлен, отклонен или истек.");
      return;
    }

    if (draft.sending) {
      await answerCallback(query, "Черновик уже отправляется.");
      return;
    }

    if (action === "preview") {
      await previewPendingDraft(id);
      await answerCallback(query, "Предпросмотр показан.");
      return;
    }
    if (String(draft.previewRevision || 0) !== String(revision || 0)) {
      await answerCallback(query, "Кнопка устарела. Откройте актуальный предпросмотр: /account_preview " + id, true);
      return;
    }

    if (action === "send") {
      await sendPendingDraft(id);
      await answerCallback(query, "Отправлено.");
      await notifyOwner(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID, [
        `Сообщение отправлено: ${describeSender(draft)}`,
        `ID: ${draft.id}`,
        `Chat ID: ${draft.chatId}`
      ].join("\n"));
      return;
    }

    if (action === "redraft") {
      const updatedDraft = await redraftPendingDraft(id);
      await answerCallback(query, "Черновик обновлён.");
      await notifyOwner(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID, [
        `Редрафт завершён для ${describeSender(updatedDraft)}`,
        `ID: ${updatedDraft.id}`,
        `Sendable: ${updatedDraft.sendable}`,
        `Причина: ${updatedDraft.reason}`
      ].join("\n"));
      return;
    }

    if (action === "drop") {
      deleteDraft(id);
      await editOwnerNotice(draft, `Отклонено.\n\nID: ${draft.id}\nОт: ${draft.senderName}`);
      await answerCallback(query, "Отклонено.");
      await notifyOwner(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID, [
        `Черновик отклонён: ${describeSender(draft)}`,
        `ID: ${draft.id}`,
        `Chat ID: ${draft.chatId}`
      ].join("\n"));
      return;
    }

    if (action === "block") {
      const blocked = blockDraftSender(draft);
      deleteDraft(id);
      await editOwnerNotice(draft, `Заблокирован отправитель.\n\nID: ${draft.id}\nОт: ${draft.senderName}`);
      await answerCallback(query, blocked ? "Отправитель заблокирован." : "Не удалось заблокировать.");
      await notifyOwner(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID, [
        `Отправитель заблокирован: ${describeSender(draft)}`,
        `ID: ${draft.id}`,
        `Chat ID: ${draft.chatId}`
      ].join("\n"));
      return;
    }
  } catch (error) {
    if (error.code === "DRAFT_BUSY") {
      await answerCallback(query, "Черновик уже отправляется.");
      return;
    }

    logger.error("Account assistant callback error:", error);
    await answerCallback(query, `Ошибка: ${error.message}`, true);
  }
}

async function sendStatus(chatId) {
  const status = getAccountAssistantStatus();
  await controlBot.sendMessage(chatId, [
    "Account assistant:",
    `enabled: ${status.enabled}`,
    `started: ${status.started}`,
    `connected: ${status.connected}`,
    `mode: ${describeModes()}`,
    `privateOnly: ${status.privateOnly}`,
    `pendingDrafts: ${status.pendingDrafts}`,
    `Задач в очереди: ${status.queuedTasks}; ожидают объединения: ${status.queuedBursts}`,
    `Журнал: ${status.storage.ready ? "готов" : "недоступен"}`,
    `allowList: ${accountAssistantAllow.size ? formatPeerSet(accountAssistantAllow) : "all"}`,
    `blockList: ${accountAssistantBlock.size ? formatPeerSet(accountAssistantBlock) : "none"}`,
    `ownerChatIdConfigured: ${status.ownerChatIdConfigured}`
  ].join("\n"));
}

async function sendPendingList(chatId, pageText = "1") {
  const page = Number(pageText);
  if (!/^\d+$/.test(pageText) || !Number.isSafeInteger(page) || page < 1) {
    await controlBot.sendMessage(chatId, "Укажите номер страницы: /account_pending 1");
    return;
  }
  const drafts = Array.from(pendingDrafts.keys(), getActiveDraft).filter(Boolean);
  if (!drafts.length) {
    await controlBot.sendMessage(chatId, "Активных черновиков нет.");
    return;
  }

  const pages = Math.ceil(drafts.length / 10);
  if (page > pages) {
    await controlBot.sendMessage(chatId, `Страницы ${page} нет. Доступно страниц: ${pages}. Начать: /account_pending 1`);
    return;
  }
  const lines = drafts.slice((page - 1) * 10, page * 10).map((draft) => {
    let state = "готов к подтверждению";
    let action = `/account_send ${draft.id}`;
    if (draft.deliveryUncertain) {
      state = "отправка могла состояться; проверьте Telegram перед повтором";
      action = `После сверки: /account_drop ${draft.id} — закрыть запись без повторной отправки`;
    } else if (draft.sending || draft.redrafting) {
      state = draft.sending ? "отправляется" : "обновляется";
      action = "Дождитесь результата операции.";
    } else if (Date.now() - Date.parse(draft.updatedAt || draft.createdAt) >= CONFIG.ACCOUNT_ASSISTANT_DRAFT_TTL_MS) {
      state = "истёк, требуется обновление";
      action = `/account_redraft ${draft.id}`;
    } else if (draft.requiresPreview || !draft.reply) {
      state = "нужен предпросмотр";
      action = draft.reply ? `/account_preview ${draft.id}` : `/account_redraft ${draft.id}`;
    }
    return `${draft.id}: ${describeSender(draft)} — ${state}\n${action}`;
  });

  const notice = ["Черновики:", ...lines, `Страница ${page} из ${pages}`,
    page < pages ? `Следующая: /account_pending ${page + 1}` : "",
    page > 1 ? `Предыдущая: /account_pending ${page - 1}` : ""].filter(Boolean).join("\n\n");
  const keyboard = drafts.slice((page - 1) * 10, page * 10).map((draft) => [
    { text: `Предпросмотр ${draft.id}`, callback_data: `account:preview:${draft.id}` }
  ]);
  const navigation = [];
  if (page > 1) { navigation.push({ text: "← Назад", callback_data: `account:page:${page - 1}` }); }
  if (page < pages) { navigation.push({ text: "Далее →", callback_data: `account:page:${page + 1}` }); }
  if (navigation.length) { keyboard.push(navigation); }
  const parts = splitMessage(notice);
  for (let i = 0; i < parts.length; i += 1) {
    await controlBot.sendMessage(chatId, parts[i], i === parts.length - 1 ? { reply_markup: { inline_keyboard: keyboard } } : undefined);
  }
}

async function previewPendingDraft(id) {
  const draft = getActiveDraft(id);
  if (!draft) { throw new Error("Черновик уже закрыт. Обновите /account_pending."); }
  if (draft.sending || draft.redrafting) { throw createBusyError(); }
  if (!draft.reply) { throw new Error(`Сначала создайте ответ: /account_redraft ${id}`); }
  await notifyOwnerAboutDraft(draft, "Сохранённый предпросмотр");
}

async function redraftPendingDraft(id) {
  const draft = getActiveDraft(id);

  if (!draft) {
    throw new Error("Draft not found or expired");
  }

  if (draft.sending) {
    throw createBusyError();
  }

  const senderProfile = {
    name: draft.senderName,
    username: draft.username,
    id: draft.senderId || draft.chatId
  };
  const revision = (draft.redraftGeneration || 0) + 1;
  draft.redraftGeneration = revision;
  draft.redrafting = true;
  try {
    const newDraft = await draftAccountReply(`account:${draft.chatId}`, draft.incomingText, senderProfile, { rememberUser: !draft.userRemembered });
    if (!auth.valid(draft.authLease) || pendingDrafts.get(id) !== draft || draft.sending || draft.redraftGeneration !== revision) {
      throw new Error("Draft changed or was cancelled while redrafting");
    }
    const updatedDraft = { ...draft, previewRevision: (draft.previewRevision || 0) + 1, userRemembered: flushMemory(), requiresPreview: true, reply: newDraft.reply,
      sendable: newDraft.sendable, reason: newDraft.reason, updatedAt: new Date().toISOString() };
    persistDraft(updatedDraft);
    pendingDrafts.set(id, updatedDraft);
    const edited = await editOwnerNotice(updatedDraft, buildDraftNotice(updatedDraft, "Redraft выполнен."), true);
    if (!edited) { await notifyOwnerAboutDraft(updatedDraft, "Redraft выполнен."); }
    if (!auth.valid(draft.authLease) || pendingDrafts.get(id) !== updatedDraft) { throw new Error("Draft cancelled while delivering preview"); }
    const reviewed = { ...updatedDraft, requiresPreview: false, redrafting: false };
    persistDraft(reviewed);
    pendingDrafts.set(id, reviewed);
    return reviewed;
  } finally {
    const current = pendingDrafts.get(id);
    if (current?.redraftGeneration === revision) { current.redrafting = false; }
  }
}

async function openConnection() {
  const missing = getMissingConfig();

  if (missing.length) {
    throw new Error(`Missing env: ${missing.join(", ")}`);
  }

  await disconnecting;
  if (!desiredEnabled || stopping) { return null; }

  if (accountClient?.connected) {
    return accountClient;
  }

  const client = clientFactory();

  try {
    await client.connect();
    if (!(await client.checkAuthorization())) {
      throw new Error("Account assistant session is not authorized. Run npm run telegram:session.");
    }
    if (!desiredEnabled || stopping) {
      await client.disconnect();
      return null;
    }
    const handler = safeHandler("Account message handler", processIncomingAccountMessage);
    const filter = eventFilterFactory();
    client.addEventHandler(handler, filter);
    clientHandlers.set(client, { handler, filter });
    accountClient = client;
    started = true;
    logger.info(`Account assistant connected in ${describeModes()} mode.`);
    return client;
  } catch (error) {
    await client.disconnect().catch(() => {});
    throw error;
  }
}

// Two quick /account_enable taps must not open two connections with one session.
function connectAccountAssistant() {
  if (!connecting) {
    connecting = openConnection().finally(() => {
      connecting = null;
    });
  }

  return connecting;
}

function disconnectClient() {
  const client = accountClient;

  accountClient = null;
  started = false;

  if (!client) {
    return disconnecting || Promise.resolve();
  }
  const registration = clientHandlers.get(client);
  if (registration) {
    client.removeEventHandler?.(registration.handler, registration.filter);
    clientHandlers.delete(client);
  }
  disconnecting = Promise.resolve().then(() => client.disconnect()).catch((error) => {
    logger.warn("Account assistant disconnect failed:", error);
  }).finally(() => { disconnecting = null; });
  return disconnecting;
}

// The latest /account_enable or /account_disable wins. Opening the connection can take long, and a disable that
// arrives meanwhile finds no client to close: whoever finishes connecting afterwards must notice that and clean up.
async function enableAccountAssistant(chatId) {
  if (stopping) {
    throw new Error("Account assistant is stopping");
  }
  restoreAccountState();
  const generation = ++lifecycleGeneration;

  desiredEnabled = true;

  if (!accountClient) {
    await connectAccountAssistant();
  }
  try { checkContext(); }
  catch (error) {
    desiredEnabled = false;
    accountAssistantEnabled = false;
    await disconnectClient();
    throw error;
  }

  if (generation !== lifecycleGeneration) {
    if (!desiredEnabled) {
      await disconnectClient();
    }

    return;
  }

  accountAssistantEnabled = Boolean(accountClient?.connected);
  if (!accountAssistantEnabled) {
    return;
  }
  warnIfAutoDowngraded();
  await controlBot.sendMessage(chatId, "Account assistant включён и готов к работе.");
}

async function disableAccountAssistant(chatId) {
  lifecycleGeneration += 1;
  desiredEnabled = false;
  accountAssistantEnabled = false;
  await disconnectClient();

  await controlBot.sendMessage(chatId, "Account assistant отключён.");
}

// Lets drafts that are being prepared finish (bounded), so their notices are not lost.
async function waitForAccountTasks(timeoutMs = TASKS_GRACE_MS) {
  await Promise.race([
    enqueueChatTask.whenIdle(),
    new Promise((resolve) => setTimeout(resolve, timeoutMs).unref?.())
  ]);
}

// Called on shutdown: releases the Telegram connection and timers. Messages that were held back by the
// throttle are already consumed from Telegram, so they get their draft now instead of being lost.
function stopAccountAssistant() {
  if (stopping) {
    return stopping;
  }
  lifecycleGeneration += 1;
  desiredEnabled = false;
  accountAssistantEnabled = false;
  stopping = (async () => {
    for (const [key, burst] of Array.from(pendingBursts.entries())) {
      clearTimeout(burst.timer);
      flushBurst(key);
    }
    await waitForAccountTasks();
    await connecting?.catch(() => {});
    await disconnectClient();
    stateStore?.close();
  })();
  return stopping;
}

function registerControlBotHandlers(bot) {
  if (!bot || handlersRegistered) {
    return;
  }

  handlersRegistered = true;

  controlBot = bot;

  bot.on("callback_query", safeHandler("Account callback", handleAccountCallback));

  function ownerCommand(regexp, handler) {
    bot.onText(regexp, safeHandler(`Account command ${regexp.source.slice(0, 24)}`, async (msg, match) => {
      if (msg.from?.is_bot || !isAddressedToThisBot(msg.text) || !isOwnerActor(msg.chat.id, msg.from?.id)) {
        return;
      }
      if (!await admitMessage(bot, msg)) return;

      await withMessageAuth(msg, () => handler(msg, match));
    }));
  }

  ownerCommand(/^\/account_preview(?:@\w+)?(?:\s|$)/, async (msg) => {
    const id = msg.text.trim().split(/\s+/)[1];
    if (!id) { await notifyOwner(msg.chat.id, "Укажите черновик: /account_preview id"); return; }
    try { await previewPendingDraft(id); }
    catch (error) { await notifyOwner(msg.chat.id, error.message); }
  });

  ownerCommand(/^\/account_help(?:@\w+)?(?:\s|$)/, async (msg) => {
    await controlBot.sendMessage(msg.chat.id, buildAccountAssistantHelpText());
  });

  ownerCommand(/^\/account_status(?:@\w+)?(?:\s|$)/, async (msg) => {
    await sendStatus(msg.chat.id);
  });

  ownerCommand(/^\/account_config(?:@\w+)?(?:\s|$)/, async (msg) => {
    await controlBot.sendMessage(msg.chat.id, buildAccountAssistantConfigText());
  });

  ownerCommand(/^\/account_pending(?:@\w+)?(?:\s|$)/, async (msg) => {
    await sendPendingList(msg.chat.id, msg.text.trim().split(/\s+/)[1] || "1");
  });

  ownerCommand(/^\/account_enable(?:@\w+)?(?:\s|$)/, async (msg) => {
    try {
      await enableAccountAssistant(msg.chat.id);
    } catch (error) {
      await controlBot.sendMessage(msg.chat.id, `Не удалось включить: ${error.message}`);
    }
  });

  ownerCommand(/^\/account_disable(?:@\w+)?(?:\s|$)/, async (msg) => {
    await disableAccountAssistant(msg.chat.id);
  });

  ownerCommand(/^\/account_mode(?:@\w+)?(?:\s+([a-z-]+))?\s*$/i, async (msg, match) => {
    const requestedMode = match[1];

    if (!requestedMode) {
      await controlBot.sendMessage(msg.chat.id, `Текущий режим: ${describeModes()}`);
      return;
    }

    if (!setAccountAssistantMode(requestedMode)) {
      await controlBot.sendMessage(msg.chat.id, "Режим не изменён. Допустимые: approval, auto, dry-run.");
      return;
    }

    warnIfAutoDowngraded();
    await controlBot.sendMessage(msg.chat.id, `Режим изменён на ${describeModes()}. Действует до перезапуска.`);
  });

  ownerCommand(/^\/account_private(?:@\w+)?(?:\s+(\S+))?\s*$/i, async (msg, match) => {
    const requested = match[1];

    if (!requested) {
      await controlBot.sendMessage(msg.chat.id, `privateOnly: ${accountAssistantPrivateOnly}`);
      return;
    }

    const value = parseBoolean(requested);

    if (value === null) {
      await controlBot.sendMessage(msg.chat.id, `Не понял «${trimText(requested, 30)}». Используй: /account_private true или /account_private false. Значение не изменено.`);
      return;
    }

    accountAssistantPrivateOnly = value;
    lifecycleGeneration += 1;
    await controlBot.sendMessage(msg.chat.id, `Private-only установлен в ${accountAssistantPrivateOnly}. Действует до перезапуска.`);
  });

  ownerCommand(/^\/account_allow(?:@\w+)?\s+(@?[\S]+)\s*$/i, async (msg, match) => {
    if (!addPeerToSet(accountAssistantAllow, match[1])) {
      await controlBot.sendMessage(msg.chat.id, "Не удалось добавить разрешённый чат.");
      return;
    }

    await controlBot.sendMessage(msg.chat.id, `Добавлено в allow-list: ${normalizeToken(match[1])}`);
  });

  ownerCommand(/^\/account_unallow(?:@\w+)?\s+(@?[\S]+)\s*$/i, async (msg, match) => {
    if (!removePeerFromSet(accountAssistantAllow, match[1])) {
      await controlBot.sendMessage(msg.chat.id, "Элемент не найден в allow-list.");
      return;
    }

    await controlBot.sendMessage(msg.chat.id, `Удалено из allow-list: ${normalizeToken(match[1])}`);
  });

  ownerCommand(/^\/account_block(?:@\w+)?\s+(@?[\S]+)\s*$/i, async (msg, match) => {
    if (!addPeerToSet(accountAssistantBlock, match[1])) {
      await controlBot.sendMessage(msg.chat.id, "Не удалось добавить блокировку.");
      return;
    }

    await controlBot.sendMessage(msg.chat.id, `Добавлено в block-list: ${normalizeToken(match[1])}`);
  });

  ownerCommand(/^\/account_unblock(?:@\w+)?\s+(@?[\S]+)\s*$/i, async (msg, match) => {
    if (!removePeerFromSet(accountAssistantBlock, match[1])) {
      await controlBot.sendMessage(msg.chat.id, "Элемент не найден в block-list.");
      return;
    }

    await controlBot.sendMessage(msg.chat.id, `Удалено из block-list: ${normalizeToken(match[1])}`);
  });

  ownerCommand(/^\/account_message(?:@\w+)?\s+(@?[\S]+)\s+([\s\S]+)$/i, async (msg, match) => {
    try {
      await sendDirectAccountMessage(match[1], match[2]);
      await controlBot.sendMessage(msg.chat.id, `Сообщение отправлено: ${normalizeToken(match[1])}`);
    } catch (error) {
      await controlBot.sendMessage(msg.chat.id, `Не отправлено: ${error.message}`);
    }
  });

  ownerCommand(/^\/account_redraft(?:@\w+)?\s+([a-z0-9]+)\s*$/i, async (msg, match) => {
    try {
      const draft = await redraftPendingDraft(match[1]);
      await controlBot.sendMessage(msg.chat.id, `Черновик обновлён. Sendable: ${draft.sendable}.`);
    } catch (error) {
      await controlBot.sendMessage(msg.chat.id, `Не удалось редрафт: ${error.message}`);
    }
  });

  ownerCommand(/^\/account_send(?:@\w+)?\s+([a-z0-9]+)\s*$/i, async (msg, match) => {
    try {
      await sendPendingDraft(match[1]);
      await controlBot.sendMessage(msg.chat.id, "Отправлено.");
    } catch (error) {
      await controlBot.sendMessage(msg.chat.id, `Не отправил: ${error.message}`);
    }
  });

  ownerCommand(/^\/account_drop(?:@\w+)?\s+([a-z0-9]+)\s*$/i, async (msg, match) => {
    const id = match[1];
    const draft = getActiveDraft(id);

    if (draft?.sending) {
      await controlBot.sendMessage(msg.chat.id, "Черновик уже отправляется.");
      return;
    }

    if (draft) {
      deleteDraft(id);
      await editOwnerNotice(draft, `Отклонено.\n\nID: ${draft.id}\nОт: ${draft.senderName}`);
    }

    await controlBot.sendMessage(msg.chat.id, draft ? "Отклонено." : "Черновик не найден.");
  });

  ownerCommand(/^\/account_reply(?:@\w+)?\s+([a-z0-9]+)\s+([\s\S]+)$/i, async (msg, match) => {
    try {
      await sendPendingDraft(match[1], match[2]);
      await controlBot.sendMessage(msg.chat.id, "Твой текст отправлен.");
    } catch (error) {
      await controlBot.sendMessage(msg.chat.id, `Не отправил: ${error.message}`);
    }
  });
}

// `deps` lets tests replace the Telegram client; production passes nothing.
async function startAccountAssistant(bot, deps = {}) {
  if (deps.createClient) {
    clientFactory = deps.createClient;
  }

  if (deps.createEventFilter) {
    eventFilterFactory = deps.createEventFilter;
  }

  registerControlBotHandlers(bot);

  try {
    restoreAccountState();
  } catch (error) {
    desiredEnabled = false;
    accountAssistantEnabled = false;
    logger.error("Account assistant state could not be loaded; assistant disabled:", error);
    await notifyOwner(CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID, "Ассистент отключён: не удалось прочитать журнал. Сохраните файл и восстановите проверенную копию.");
    return null;
  }

  if (!accountAssistantEnabled) {
    logger.info("Account assistant disabled. Set ACCOUNT_ASSISTANT_ENABLED=true to enable it.");
    return null;
  }

  warnIfAutoDowngraded();

  if (getEffectiveMode() === "auto" && !CONFIG.ACCOUNT_ASSISTANT_OWNER_CHAT_ID) {
    logger.warn("Account assistant auto mode has no owner chat id; unsafe drafts will be skipped silently.");
  }

  try {
    await connectAccountAssistant();
  } catch (error) {
    logger.warn(`Account assistant not started: ${error.message}`);
    return null;
  }

  return accountClient;
}

function belongsToOwner(id) {
  return isOwnerActor(id, id);
}

function revokeAccountDrafts(ownerId) {
  if (!belongsToOwner(ownerId) || !stateStore?.health().ready) return;
  if (!pendingDrafts.size && !Object.keys(stateStore.snapshot().incoming).length) return;
  stateStore.update((state) => {
    const expiry = Date.now() + CONFIG.PROCESSED_MESSAGE_TTL_MS;
    for (const id of Object.keys(state.incoming)) state.processed[id] = expiry;
    for (const draft of Object.values(state.drafts)) {
      for (const id of draft.recordIds || []) state.processed[id] = expiry;
    }
    state.incoming = {};
    state.drafts = {};
    state.processed = Object.fromEntries(Object.entries(state.processed).slice(-10000));
  });
  pendingDrafts.clear();
}

const lifecycleHooks = {
  forgetChat: revokeAccountDrafts,
  revokeUser: revokeAccountDrafts,
  statusLines({ userId, isPrivate }) {
    if (isPrivate && belongsToOwner(userId) && stateStore?.health().ready) {
      return "Черновики ассистента аккаунта: " + Array.from(pendingDrafts.values()).filter(({ authLease }) => !authLease || auth.valid(authLease)).length;
    }
  },
  exportData({ userId }) {
    if (!belongsToOwner(userId) || !stateStore?.health().ready) return;
    const state = stateStore.snapshot();
    const drafts = Object.values(state.drafts).map(({ id, chatId, incomingText, reply, createdAt }) => ({ id, chatId, incomingText, reply, createdAt }));
    const incoming = Object.values(state.incoming).map(({ chatId, incomingText }) => ({ chatId, incomingText }));
    if (drafts.length || incoming.length) return { drafts, incoming };
  }
};

module.exports = {
  startAccountAssistant,
  stopAccountAssistant,
  waitForAccountTasks,
  getAccountAssistantStatus,
  findAutoSendRisk,
  lifecycleHooks
};
