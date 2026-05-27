"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.fileTrashQueries = void 0;
exports.initFileTrashStore = initFileTrashStore;
const db_2 = require("../database/db");
let initPromise = null;
async function initFileTrashStore() {
    if (initPromise)
        return initPromise;
    initPromise = (async () => {
        await (0, db_2.dbExec)(`
      CREATE TABLE IF NOT EXISTS file_trash (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        original_path TEXT NOT NULL,
        trash_path TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        expires_at TEXT,
        metadata_json TEXT
      )
    `);
        await (0, db_2.dbExec)(`
      CREATE INDEX IF NOT EXISTS idx_file_trash_user ON file_trash(user_id, deleted_at);
    `);
    })();
    return initPromise;
}
exports.fileTrashQueries = {
    createTrashItem: async (input) => {
        await initFileTrashStore();
        await (0, db_2.dbRun)(`INSERT INTO file_trash (id, user_id, original_path, trash_path, deleted_at, expires_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`, [input.id, input.userId, input.originalPath, input.trashPath, input.deletedAt, input.expiresAt, input.metadataJson]);
    },
    listTrash: async (userId, limit, offset) => {
        await initFileTrashStore();
        return await (0, db_2.dbAll)(`SELECT * FROM file_trash WHERE user_id = ? ORDER BY deleted_at DESC LIMIT ? OFFSET ?`, [userId, limit, offset]);
    },
    countTrash: async (userId) => {
        await initFileTrashStore();
        const row = await (0, db_2.dbGet)(`SELECT COUNT(*) as count FROM file_trash WHERE user_id = ?`, [userId]);
        return Number(row?.count || 0);
    },
    findTrashItem: async (id, userId) => {
        await initFileTrashStore();
        return await (0, db_2.dbGet)(`SELECT * FROM file_trash WHERE id = ? AND user_id = ?`, [id, userId]);
    },
    deleteTrashItem: async (id, userId) => {
        await initFileTrashStore();
        await (0, db_2.dbRun)(`DELETE FROM file_trash WHERE id = ? AND user_id = ?`, [id, userId]);
    },
};
//# sourceMappingURL=fileTrashStore.js.map