/**
 * AI 聊天服务 - 工具执行
 */
export declare const AGENT_MAX_ITERATIONS = 5;
/**
 * 工具入参摘要：长文本字段只记长度 + 短预览，避免刷屏与泄露全文。
 */
export declare function summarizeToolArgsForLog(toolName: string, args: Record<string, any> | null | undefined): Record<string, unknown>;
/**
 * 工具返回摘要：条数、success、截断 message；不输出大段正文/base64。
 */
export declare function summarizeToolResultForLog(toolName: string, result: any): Record<string, unknown>;
/**
 * 执行工具调用（含核心数据日志：入参摘要、结果摘要、耗时 ms）
 */
export declare function executeToolCall(toolName: string, args: Record<string, any>, userId: string): Promise<any>;
//# sourceMappingURL=chatService.d.ts.map