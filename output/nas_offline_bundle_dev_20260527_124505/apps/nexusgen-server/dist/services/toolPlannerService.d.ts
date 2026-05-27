import type { SessionEntityReference } from '../types';
export interface ToolPlanningInput {
    prompt: string;
    recentEntityReference?: SessionEntityReference | null;
    messages?: Array<{
        role?: string;
        type?: string;
        content?: unknown;
    }>;
}
/**
 * 按会话和当前意图选择工具域，避免普通聊天默认注入完整工具集合。
 * 命中域后仍给该域完整闭环，避免模型只看到 search 却缺少 read/update/delete 等工具。
 * 破坏性工具的确认和拦截由 toolRegistry/执行层负责，这里只决定模型可见工具。
 */
export declare function planModelToolNames(input: ToolPlanningInput): string[];
/**
 * 上游模型/网关仍可能临时暴露很小的 context window。降级重试沿用同一套
 * domain planner，确保小上下文下仍只暴露当前意图需要的工具闭环。
 */
export declare function planCompactModelToolNames(input: ToolPlanningInput): string[];
//# sourceMappingURL=toolPlannerService.d.ts.map