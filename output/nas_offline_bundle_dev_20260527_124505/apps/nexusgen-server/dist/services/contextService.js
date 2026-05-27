"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildRecentContext = buildRecentContext;
const DEFAULT_RECENT_TURNS = 20;
const DEFAULT_TOKEN_BUDGET = 6000;
function estimateTokens(text) {
    // Lightweight estimate for mixed zh/en content.
    return Math.ceil(String(text || '').length / 2);
}
function turnTokenCost(turn) {
    return estimateTokens(`${turn.role}:${turn.content}`);
}
function buildRecentContext(history = [], policy = {}) {
    const recentTurns = Number(policy.recentTurns || DEFAULT_RECENT_TURNS);
    const tokenBudget = Number(policy.tokenBudget || DEFAULT_TOKEN_BUDGET);
    const sliced = history.slice(Math.max(0, history.length - recentTurns));
    const selected = [];
    let total = 0;
    // Keep newest context first within budget.
    for (let i = sliced.length - 1; i >= 0; i--) {
        const turn = sliced[i];
        const cost = turnTokenCost(turn);
        if (selected.length > 0 && total + cost > tokenBudget) {
            break;
        }
        selected.push(turn);
        total += cost;
    }
    selected.reverse();
    return { turns: selected, tokenEstimate: total, tokenBudget };
}
//# sourceMappingURL=contextService.js.map