import { ChatTurn, ContextPolicy } from '../types';
export declare function buildRecentContext(history?: ChatTurn[], policy?: ContextPolicy): {
    turns: ChatTurn[];
    tokenEstimate: number;
    tokenBudget: number;
};
//# sourceMappingURL=contextService.d.ts.map