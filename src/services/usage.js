const { ApiError } = require("../utils/errors");

// Token accounting for the chat requests to OpenRouter: how many requests, prompt and completion tokens (and the cost,
// when the provider reports it) the bot spent today, and an optional daily budget. Only numbers are kept: no texts, no
// people. The counters live in process memory and start from zero after a restart, so the budget is a guard against a
// runaway loop or a flood, not an accounting system (the provider's dashboard is). The day is a UTC day.

function dayOf(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function emptyDay(day) {
  return { day, requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0, refused: 0 };
}

function finite(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

// `budget()` returns the daily token budget (0 = no limit); a function, so the meter follows the config it is given.
function createUsageMeter({ budget = () => 0, now = Date.now } = {}) {
  let current = emptyDay(dayOf(now()));
  const byModel = new Map();

  function today() {
    const day = dayOf(now());

    if (current.day !== day) {
      current = emptyDay(day);
      byModel.clear();
    }

    return current;
  }

  return {
    // `usage` is the provider's usage object ({ prompt_tokens, completion_tokens, total_tokens, cost }); a missing or
    // odd one still counts the request.
    record(model, usage = {}) {
      const day = today();
      const prompt = finite(usage?.prompt_tokens);
      const completion = finite(usage?.completion_tokens);
      const total = finite(usage?.total_tokens) || prompt + completion;

      day.requests += 1;
      day.promptTokens += prompt;
      day.completionTokens += completion;
      day.totalTokens += total;
      day.cost += finite(usage?.cost);

      const name = String(model || "unknown").slice(0, 120);

      byModel.set(name, (byModel.get(name) || 0) + total);
    },
    // Throws before a request when today's tokens already reached the budget.
    assertBudget() {
      const limit = budget();
      const day = today();

      if (limit > 0 && day.totalTokens >= limit) {
        day.refused += 1;
        throw new ApiError("Daily AI token budget is spent", { code: "AI_BUDGET_EXCEEDED" });
      }
    },
    snapshot() {
      const day = today();
      const limit = budget();

      return {
        ...day,
        cost: Math.round(day.cost * 1e6) / 1e6,
        budget: limit,
        budgetLeft: limit > 0 ? Math.max(0, limit - day.totalTokens) : null,
        byModel: Object.fromEntries(byModel)
      };
    }
  };
}

module.exports = { createUsageMeter };
