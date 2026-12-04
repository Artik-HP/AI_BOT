const { IDEA_STATUSES, STATUS_ICONS } = require("./bank");
const { cutSafely } = require("../utils/text");
const { formatTime } = require("../utils/time");

const STATUS_NAMES = { new: "новые", exploring: "в работе", done: "готово", parked: "отложены" };

function bankStatusLine({ total, counts }, showAll = false) {
  const parts = IDEA_STATUSES
    .filter((status) => showAll || counts[status])
    .map((status) => `${STATUS_NAMES[status]} ${counts[status]}`);

  return `Банк идей: ${total}${parts.length ? ` (${parts.join(", ")})` : ""}`;
}

function ideaHeading(idea) {
  return `${STATUS_ICONS[idea.status]} ${idea.id} · ${idea.title}`;
}

function renderIdeaCard(idea, { reminder, timeZone, pitchLimit = Infinity } = {}) {
  return [
    ideaHeading(idea),
    idea.pitch.length > pitchLimit ? `${cutSafely(idea.pitch, pitchLimit)}…` : idea.pitch,
    idea.next_step ? `Шаг: ${idea.next_step}` : null,
    reminder ? `⏰ ${formatTime(reminder, timeZone)}` : null,
    idea.tags.length ? idea.tags.map((tag) => `#${tag}`).join(" ") : null
  ].filter(Boolean).join("\n");
}

function renderIdeaReadResult(name, result) {
  switch (name) {
    case "idea_get":
      return renderIdeaCard(result.idea);
    case "idea_stats":
      return bankStatusLine(result, true);
    case "idea_list":
      return [
        `Найдено идей: ${result.matched}.`,
        ...result.ideas.map(ideaHeading),
        result.ideas.length ? "Открыть полную карточку: /ideas show код." : null,
        result.has_more ? "Посмотреть остальные идеи: /ideas." : null
      ].filter(Boolean).join("\n");
    default:
      return "";
  }
}

module.exports = { STATUS_NAMES, bankStatusLine, renderIdeaCard, renderIdeaReadResult };
