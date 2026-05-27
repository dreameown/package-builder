export type SessionCanonicalRole = 'user' | 'assistant' | 'tool';
export type SessionCanonicalMessageType = 'user_text' | 'assistant_text' | 'tool_call' | 'tool_result' | 'confirmation';
export interface SessionCanonicalMessage {
    role: SessionCanonicalRole;
    type: SessionCanonicalMessageType;
    content: string;
    createdAt: string;
    metadata?: Record<string, unknown>;
}
export interface SessionEntityReference {
    entityType: 'todo' | 'diary' | 'file';
    entityId: string;
    label: string;
    source: 'tool_result' | 'confirmation' | 'manual';
}
export interface SessionCanonicalSummary {
    facts: string[];
    openIntents: string[];
    recentToolOutcomes: string[];
    recentEntityReferences: SessionEntityReference[];
    styleNotes: string[];
    sourceMessageCount: number;
    updatedAt: string;
}
export interface PendingTodoDraftAction {
    kind: 'pending_todo_create';
    text: string;
    priority: 'normal' | 'important' | 'urgent';
    dueDate: string | null;
    createdAt: string;
}
export type SessionPendingAction = PendingTodoDraftAction;
export interface SessionCanonicalStateSnapshot {
    messages: SessionCanonicalMessage[];
    recentEntityReferences: SessionEntityReference[];
    summary: SessionCanonicalSummary | null;
    pendingAction?: SessionPendingAction | null;
    updatedAt: string;
}
//# sourceMappingURL=sessionCanonicalState.d.ts.map