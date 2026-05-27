"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.photoQueries = void 0;
exports.initPhotoStore = initPhotoStore;
const db_2 = require("../database/db");
let initPromise = null;
async function initPhotoStore() {
    if (initPromise)
        return initPromise;
    initPromise = (async () => {
        await (0, db_2.dbExec)(`
      CREATE TABLE IF NOT EXISTS photo_favorites (
        user_id TEXT NOT NULL,
        path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, path)
      )
    `);
        await (0, db_2.dbExec)(`
      CREATE TABLE IF NOT EXISTS photo_albums (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        event_label TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
        await (0, db_2.dbExec)(`
      CREATE TABLE IF NOT EXISTS photo_album_items (
        album_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        path TEXT NOT NULL,
        added_at TEXT NOT NULL,
        PRIMARY KEY (album_id, path),
        FOREIGN KEY (album_id) REFERENCES photo_albums(id) ON DELETE CASCADE
      )
    `);
        await (0, db_2.dbExec)(`
      CREATE TABLE IF NOT EXISTS photo_events (
        user_id TEXT NOT NULL,
        path TEXT NOT NULL,
        event_label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, path, event_label)
      )
    `);
        await (0, db_2.dbExec)(`
      CREATE TABLE IF NOT EXISTS photo_trash (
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
      CREATE INDEX IF NOT EXISTS idx_photo_favorites_user ON photo_favorites(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_photo_albums_user ON photo_albums(user_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_photo_album_items_album ON photo_album_items(album_id, added_at);
      CREATE INDEX IF NOT EXISTS idx_photo_album_items_user_path ON photo_album_items(user_id, path);
      CREATE INDEX IF NOT EXISTS idx_photo_events_user_event ON photo_events(user_id, event_label);
      CREATE INDEX IF NOT EXISTS idx_photo_events_user_path ON photo_events(user_id, path);
      CREATE INDEX IF NOT EXISTS idx_photo_trash_user ON photo_trash(user_id, deleted_at);
    `);
    })();
    return initPromise;
}
exports.photoQueries = {
    listFavoritePaths: async (userId, limit, offset) => {
        await initPhotoStore();
        return await (0, db_2.dbAll)(`SELECT path FROM photo_favorites WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`, [userId, limit, offset]);
    },
    countFavorites: async (userId) => {
        await initPhotoStore();
        const row = await (0, db_2.dbGet)(`SELECT COUNT(*) as count FROM photo_favorites WHERE user_id = ?`, [userId]);
        return Number(row?.count || 0);
    },
    listAllFavoritePaths: async (userId) => {
        await initPhotoStore();
        return await (0, db_2.dbAll)(`SELECT path FROM photo_favorites WHERE user_id = ?`, [userId]);
    },
    favorite: async (userId, photoPath, createdAt) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`INSERT INTO photo_favorites (user_id, path, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id, path) DO UPDATE SET created_at = excluded.created_at`, [userId, photoPath, createdAt]);
    },
    unfavorite: async (userId, photoPath) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`DELETE FROM photo_favorites WHERE user_id = ? AND path = ?`, [userId, photoPath]);
    },
    listAlbums: async (userId) => {
        await initPhotoStore();
        return await (0, db_2.dbAll)(`SELECT a.*,
              (SELECT COUNT(*) FROM photo_album_items i WHERE i.album_id = a.id) AS item_count
       FROM photo_albums a
       WHERE a.user_id = ?
       ORDER BY a.updated_at DESC`, [userId]);
    },
    createAlbum: async (input) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`INSERT INTO photo_albums (id, user_id, name, description, event_label, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`, [input.id, input.userId, input.name, input.description, input.eventLabel, input.createdAt, input.createdAt]);
    },
    findAlbum: async (albumId, userId) => {
        await initPhotoStore();
        return await (0, db_2.dbGet)(`SELECT * FROM photo_albums WHERE id = ? AND user_id = ?`, [albumId, userId]);
    },
    updateAlbum: async (albumId, userId, name, description, eventLabel, updatedAt) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`UPDATE photo_albums SET name = ?, description = ?, event_label = ?, updated_at = ? WHERE id = ? AND user_id = ?`, [name, description, eventLabel, updatedAt, albumId, userId]);
    },
    deleteAlbum: async (albumId, userId) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`DELETE FROM photo_album_items WHERE album_id = ? AND user_id = ?`, [albumId, userId]);
        await (0, db_2.dbRun)(`DELETE FROM photo_albums WHERE id = ? AND user_id = ?`, [albumId, userId]);
    },
    listAlbumItemPaths: async (albumId, userId, limit, offset) => {
        await initPhotoStore();
        return await (0, db_2.dbAll)(`SELECT path FROM photo_album_items WHERE album_id = ? AND user_id = ? ORDER BY added_at DESC LIMIT ? OFFSET ?`, [albumId, userId, limit, offset]);
    },
    countAlbumItems: async (albumId, userId) => {
        await initPhotoStore();
        const row = await (0, db_2.dbGet)(`SELECT COUNT(*) as count FROM photo_album_items WHERE album_id = ? AND user_id = ?`, [albumId, userId]);
        return Number(row?.count || 0);
    },
    addAlbumItem: async (albumId, userId, photoPath, addedAt) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`INSERT INTO photo_album_items (album_id, user_id, path, added_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(album_id, path) DO UPDATE SET added_at = excluded.added_at`, [albumId, userId, photoPath, addedAt]);
    },
    removeAlbumItem: async (albumId, userId, photoPath) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`DELETE FROM photo_album_items WHERE album_id = ? AND user_id = ? AND path = ?`, [albumId, userId, photoPath]);
    },
    touchAlbum: async (albumId, userId, updatedAt) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`UPDATE photo_albums SET updated_at = ? WHERE id = ? AND user_id = ?`, [updatedAt, albumId, userId]);
    },
    tagEvent: async (userId, photoPath, eventLabel, createdAt) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`INSERT INTO photo_events (user_id, path, event_label, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, path, event_label) DO NOTHING`, [userId, photoPath, eventLabel, createdAt]);
    },
    untagEvent: async (userId, photoPath, eventLabel) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`DELETE FROM photo_events WHERE user_id = ? AND path = ? AND event_label = ?`, [userId, photoPath, eventLabel]);
    },
    listEventPaths: async (userId, eventLabel) => {
        await initPhotoStore();
        return await (0, db_2.dbAll)(`SELECT path FROM photo_events WHERE user_id = ? AND event_label = ? ORDER BY created_at DESC`, [userId, eventLabel]);
    },
    listSearchSeedPaths: async (userId) => {
        await initPhotoStore();
        return await (0, db_2.dbAll)(`SELECT path FROM photo_album_items WHERE user_id = ?
       UNION SELECT path FROM photo_favorites WHERE user_id = ?
       UNION SELECT path FROM photo_events WHERE user_id = ?`, [userId, userId, userId]);
    },
    createTrashItem: async (input) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`INSERT INTO photo_trash (id, user_id, original_path, trash_path, deleted_at, expires_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`, [input.id, input.userId, input.originalPath, input.trashPath, input.deletedAt, input.expiresAt, input.metadataJson]);
    },
    listTrash: async (userId, limit, offset) => {
        await initPhotoStore();
        return await (0, db_2.dbAll)(`SELECT * FROM photo_trash WHERE user_id = ? ORDER BY deleted_at DESC LIMIT ? OFFSET ?`, [userId, limit, offset]);
    },
    countTrash: async (userId) => {
        await initPhotoStore();
        const row = await (0, db_2.dbGet)(`SELECT COUNT(*) as count FROM photo_trash WHERE user_id = ?`, [userId]);
        return Number(row?.count || 0);
    },
    findTrashItem: async (id, userId) => {
        await initPhotoStore();
        return await (0, db_2.dbGet)(`SELECT * FROM photo_trash WHERE id = ? AND user_id = ?`, [id, userId]);
    },
    deleteTrashItem: async (id, userId) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`DELETE FROM photo_trash WHERE id = ? AND user_id = ?`, [id, userId]);
    },
    deleteAllForUser: async (userId) => {
        await initPhotoStore();
        await (0, db_2.dbRun)(`DELETE FROM photo_favorites WHERE user_id = ?`, [userId]);
        await (0, db_2.dbRun)(`DELETE FROM photo_album_items WHERE user_id = ?`, [userId]);
        await (0, db_2.dbRun)(`DELETE FROM photo_albums WHERE user_id = ?`, [userId]);
        await (0, db_2.dbRun)(`DELETE FROM photo_events WHERE user_id = ?`, [userId]);
        await (0, db_2.dbRun)(`DELETE FROM photo_trash WHERE user_id = ?`, [userId]);
    },
};
//# sourceMappingURL=photoStore.js.map