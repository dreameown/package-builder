"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.runEventStream = void 0;
const uuid_2 = require("uuid");
const db_2 = require("../database/db");
function toStoredEvent(input) {
    return {
        id: (0, uuid_2.v4)(),
        runId: input.runId,
        stepId: input.stepId ?? null,
        eventType: input.type,
        payloadJson: JSON.stringify(input.payload ?? {}),
        createdAt: input.timestamp,
    };
}
function fromStoredEvent(row) {
    return {
        type: row.event_type,
        runId: row.run_id,
        stepId: row.step_id ?? undefined,
        timestamp: row.created_at,
        payload: row.payload_json ? JSON.parse(row.payload_json) : {},
    };
}
class RunEventStream {
    constructor() {
        this.listeners = new Map();
    }
    subscribe(runId, listener) {
        const existingListeners = this.listeners.get(runId) ?? new Set();
        existingListeners.add(listener);
        this.listeners.set(runId, existingListeners);
        return () => {
            const currentListeners = this.listeners.get(runId);
            if (!currentListeners) {
                return;
            }
            currentListeners.delete(listener);
            if (currentListeners.size === 0) {
                this.listeners.delete(runId);
            }
        };
    }
    async publish(event) {
        await db_2.agentRunEventQueries.insert(toStoredEvent(event));
        const currentListeners = this.listeners.get(event.runId);
        if (!currentListeners) {
            return;
        }
        for (const listener of currentListeners) {
            listener(event);
        }
    }
    async getReplayEvents(runId) {
        const rows = await db_2.agentRunEventQueries.findByRunId(runId);
        return rows.map(fromStoredEvent);
    }
}
exports.runEventStream = new RunEventStream();
//# sourceMappingURL=runEventStream.js.map