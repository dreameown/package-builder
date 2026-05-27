import type { SessionCanonicalMessage, SessionPendingAction, SessionCanonicalStateSnapshot, SessionEntityReference } from '../types';
export declare const sessionStateStore: {
    getOrCreate(sessionId: string, userId: string): Promise<SessionCanonicalStateSnapshot>;
    saveState(sessionId: string, userId: string, state: SessionCanonicalStateSnapshot): Promise<void>;
    appendMessages(sessionId: string, userId: string, messages: SessionCanonicalMessage[]): Promise<void>;
    upsertRecentEntityReference(sessionId: string, userId: string, reference: SessionEntityReference): Promise<void>;
    savePendingAction(sessionId: string, userId: string, pendingAction: SessionPendingAction): Promise<void>;
    clearPendingAction(sessionId: string, userId: string): Promise<void>;
    maybeCompact(sessionId: string, userId: string): Promise<boolean>;
};
//# sourceMappingURL=sessionStateStore.d.ts.map