"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.chatSessionQueries = exports.userQueries = exports.agentRunEventQueries = exports.agentToolCallQueries = exports.agentStepQueries = exports.agentRunQueries = exports.storeSizeQueries = exports.storeQueries = exports.diaryQueries = exports.todoQueries = exports.fileQueries = exports.pathAclQueries = exports.groupQueries = exports.dirAclQueries = exports.dbExec = exports.dbAll = exports.dbGet = exports.dbRun = void 0;
exports.initDatabase = initDatabase;
exports.rowToFileMetadata = rowToFileMetadata;
exports.closeDatabase = closeDatabase;
exports.rowToUser = rowToUser;
const better_sqlite3_1 = __importDefault(require("better-sqlite3"));
const path_2 = __importDefault(require("path"));
const fs_2 = __importDefault(require("fs"));
const synonymService_1 = require("../services/synonymService");
const nasConfigClient_1 = require("../services/nasConfigClient");
function enumToCode(map, value, fallback) {
    const key = String(value || '').trim();
    return map[key] ?? map[fallback];
}
function codeToEnum(map, code, fallback) {
    const n = Number(code);
    const hit = Object.entries(map).find(([, value]) => value === n);
    return hit?.[0] ?? fallback;
}
const todoPriorityCodes = {
    normal: 0,
    important: 1,
    urgent: 2,
};
const userRoleCodes = {
    user: 0,
    admin: 1,
};
const storeTypeCodes = {
    docker: 1,
    ai_model: 2,
    dockerfile: 3,
};
const storeStatusCodes = {
    available: 0,
    installing: 1,
    running: 2,
    stopped: 3,
    error: 4,
    installed: 5,
};
const storeAccessStatusCodes = {
    not_applicable: 0,
    ready: 1,
    forbidden: 2,
    error: 3,
};
const agentRunKindCodes = {
    primary: 1,
    child_draft_file: 2,
    child_draft_diary: 3,
    child_expand_image_prompt: 4,
};
const agentRunStatusCodes = {
    queued: 1,
    running: 2,
    awaiting_confirmation: 3,
    completed: 4,
    failed: 5,
    cancelled: 6,
};
const agentStepRoleCodes = {
    assistant: 1,
    user: 2,
    system: 3,
    tool: 4,
};
const agentActionTypeCodes = {
    model_response: 1,
    tool_call: 2,
    confirmation: 3,
    final_response: 4,
};
const agentStepStatusCodes = {
    running: 1,
    completed: 2,
    failed: 3,
    skipped: 4,
};
const agentRunEventTypeCodes = {
    run_started: 1,
    step_started: 2,
    context_compacted: 3,
    thinking_delta: 4,
    text_delta: 5,
    provider_retrying: 6,
    tool_called: 7,
    tool_succeeded: 8,
    tool_failed: 9,
    awaiting_confirmation: 10,
    child_run_started: 11,
    child_run_completed: 12,
    child_run_failed: 13,
    run_completed: 14,
    run_failed: 15,
};
function normalizeTodoRow(row) {
    if (!row)
        return row;
    return { ...row, priority: codeToEnum(todoPriorityCodes, row.priority, 'normal') };
}
function normalizeUserRow(row) {
    if (!row)
        return row;
    return { ...row, role: codeToEnum(userRoleCodes, row.role, 'user') };
}
function normalizeStoreInstallRow(row) {
    if (!row)
        return row;
    return {
        ...row,
        type: codeToEnum(storeTypeCodes, row.type, 'docker'),
        status: codeToEnum(storeStatusCodes, row.status, 'available'),
        access_status: codeToEnum(storeAccessStatusCodes, row.access_status, 'not_applicable'),
    };
}
function normalizeAgentRunRow(row) {
    if (!row)
        return row;
    return {
        ...row,
        run_kind: codeToEnum(agentRunKindCodes, row.run_kind, 'primary'),
        status: codeToEnum(agentRunStatusCodes, row.status, 'failed'),
    };
}
function normalizeAgentRunEventRow(row) {
    if (!row)
        return row;
    return { ...row, event_type: codeToEnum(agentRunEventTypeCodes, row.event_type, 'run_failed') };
}
// 计算两个字符串的 Jaccard 相似度
function calculateSimilarity(str1, str2) {
    if (!str1 || !str2)
        return 0;
    const s1 = str1.toLowerCase();
    const s2 = str2.toLowerCase();
    // 分词：按字符和空格分割
    const chars1 = new Set(s1.split(''));
    const chars2 = new Set(s2.split(''));
    // 计算交集
    const intersection = new Set([...chars1].filter(x => chars2.has(x)));
    // 计算并集
    const union = new Set([...chars1, ...chars2]);
    return intersection.size / union.size;
}
// 计算文件与搜索词的最大相似度
function getFileSimilarity(file, searchTerm) {
    const query = searchTerm.toLowerCase();
    let maxSim = 0;
    // 与文件名比较
    if (file.original_name) {
        maxSim = Math.max(maxSim, calculateSimilarity(file.original_name, query));
    }
    // 与摘要比较
    if (file.ai_summary) {
        maxSim = Math.max(maxSim, calculateSimilarity(file.ai_summary, query));
    }
    // 与标签比较
    if (file.tags) {
        try {
            const tags = JSON.parse(file.tags);
            for (const tag of tags) {
                maxSim = Math.max(maxSim, calculateSimilarity(tag, query));
            }
        }
        catch { }
    }
    return maxSim;
}
let db = null;
let dbInitPromise = null;
async function resolveDbPathFromNasConfig() {
    const envDbPath = process.env.DB_PATH?.trim();
    if (envDbPath) {
        return envDbPath;
    }
    // 优先从 nas-config 读取数据库路径
    // Key 优先级：NAS_SQLITE_DB_PATH（nas_all_in_one 标准）> NAS_DB_PATH > DB_PATH
    const keys = ['NAS_SQLITE_DB_PATH', 'NAS_DB_PATH', 'DB_PATH'];
    for (const key of keys) {
        const value = (await (0, nasConfigClient_1.getNasConfigValue)(key)) || '';
        if (value.trim())
            return value.trim();
    }
    return './data/nas.db';
}
function getCurrentIsoTimestamp() {
    return new Date().toISOString();
}
async function ensureDb() {
    if (db)
        return db;
    if (dbInitPromise)
        return dbInitPromise;
    dbInitPromise = (async () => {
        const dbPath = await resolveDbPathFromNasConfig();
        console.log('\n========== 数据库连接 ==========');
        console.log('📁 数据库路径:', dbPath);
        console.log('📂 数据库目录:', path_2.default.dirname(dbPath));
        // 仅保证 DB 父目录存在；不管理用户数据目录。
        const dbDir = path_2.default.dirname(dbPath);
        if (!fs_2.default.existsSync(dbDir)) {
            fs_2.default.mkdirSync(dbDir, { recursive: true });
        }
        const conn = new better_sqlite3_1.default(dbPath);
        try {
            // 设置数据库编码为UTF-8（通常仅对新建库生效；这里保留与旧实现一致）
            conn.pragma("encoding = 'UTF-8'");
        }
        catch (err) {
            console.warn('数据库 PRAGMA 设置警告:', err);
        }
        db = conn;
        return conn;
    })();
    return dbInitPromise;
}
const dbRun = async (sql, params) => {
    try {
        const dbConn = await ensureDb();
        const stmt = dbConn.prepare(sql);
        const p = params ?? [];
        stmt.run(...p);
    }
    catch (err) {
        // 保持调用方的 async/await 语义（抛出即可）
        throw err;
    }
};
exports.dbRun = dbRun;
const dbGet = async (sql, params) => {
    try {
        const dbConn = await ensureDb();
        const stmt = dbConn.prepare(sql);
        const p = params ?? [];
        return stmt.get(...p);
    }
    catch (err) {
        throw err;
    }
};
exports.dbGet = dbGet;
const dbAll = async (sql, params) => {
    try {
        const dbConn = await ensureDb();
        const stmt = dbConn.prepare(sql);
        const p = params ?? [];
        return stmt.all(...p);
    }
    catch (err) {
        throw err;
    }
};
exports.dbAll = dbAll;
const dbExec = async (sql) => {
    try {
        const dbConn = await ensureDb();
        dbConn.exec(sql);
    }
    catch (err) {
        throw err;
    }
};
exports.dbExec = dbExec;
// 初始化数据库表
async function initDatabase() {
    // 文件元数据表
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      size INTEGER NOT NULL,
      mime_type TEXT NOT NULL,
      extension TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      parent_id TEXT,
      is_directory INTEGER DEFAULT 0,
      thumbnail_path TEXT,
      ai_summary TEXT,
      extracted_text TEXT,
      ai_embedding TEXT,
      tags TEXT,
      aesthetic_score INTEGER,
      FOREIGN KEY (parent_id) REFERENCES files(id) ON DELETE CASCADE
    )
  `);
    // 数据库迁移：添加ai_embedding字段（如果不存在）
    try {
        await (0, exports.dbExec)(`ALTER TABLE files ADD COLUMN ai_embedding TEXT`);
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    // 数据库迁移：添加aesthetic_score字段（如果不存在）
    try {
        await (0, exports.dbExec)(`ALTER TABLE files ADD COLUMN aesthetic_score INTEGER`);
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    // 数据库迁移：添加preview_path字段（如果不存在）
    try {
        await (0, exports.dbExec)(`ALTER TABLE files ADD COLUMN preview_path TEXT`);
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    // 创建索引
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_parent_id ON files(parent_id);
    CREATE INDEX IF NOT EXISTS idx_filename ON files(filename);
    CREATE INDEX IF NOT EXISTS idx_created_at ON files(created_at);
  `);
    // 待办事项表
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS todos (
	      id TEXT PRIMARY KEY,
	      text TEXT NOT NULL,
	      completed INTEGER DEFAULT 0,
	      priority INTEGER DEFAULT 0,
      due_date TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
    // 灵感日记表
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS diary_entries (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
    // 创建索引
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_todos_due_date ON todos(due_date);
    CREATE INDEX IF NOT EXISTS idx_diary_created_at ON diary_entries(created_at);
  `);
    // 用户表
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS users (
	      id TEXT PRIMARY KEY,
	      username TEXT NOT NULL UNIQUE,
	      password_hash TEXT NOT NULL,
	      role INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      is_active INTEGER DEFAULT 1
    )
  `);
    // 目录 ACL 表（路径前缀粒度，最长前缀匹配）
    // mask: 1=read, 2=write, 4=delete, 8=admin
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS dir_acls (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      path_prefix TEXT NOT NULL,
      mask INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_dir_acls_user_id ON dir_acls(user_id);
    CREATE INDEX IF NOT EXISTS idx_dir_acls_prefix ON dir_acls(path_prefix);
  `);
    // 用户组（组 + 成员 + 路径前缀 ACL：支持 user/group 两类主体）
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS acl_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS acl_user_group (
      user_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, group_id),
      FOREIGN KEY (group_id) REFERENCES acl_groups(id) ON DELETE CASCADE
    )
  `);
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_acl_user_group_user_id ON acl_user_group(user_id);
    CREATE INDEX IF NOT EXISTS idx_acl_user_group_group_id ON acl_user_group(group_id);
  `);
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS acl_path_acls (
      id TEXT PRIMARY KEY,
      principal_type TEXT NOT NULL CHECK(principal_type IN ('user','group')),
      principal_id TEXT NOT NULL,
      path_prefix TEXT NOT NULL,
      mask INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_acl_path_acls_principal ON acl_path_acls(principal_type, principal_id);
    CREATE INDEX IF NOT EXISTS idx_acl_path_acls_prefix ON acl_path_acls(path_prefix);
  `);
    // 数据库迁移：为 files 表添加 user_id 字段
    try {
        await (0, exports.dbExec)(`ALTER TABLE files ADD COLUMN user_id TEXT`);
        console.log('数据库迁移: 添加 files.user_id 字段');
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    // 数据库迁移：为 todos 表添加 user_id 字段
    try {
        await (0, exports.dbExec)(`ALTER TABLE todos ADD COLUMN user_id TEXT`);
        console.log('数据库迁移: 添加 todos.user_id 字段');
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    // 数据库迁移：为 diary_entries 表添加 user_id 字段
    try {
        await (0, exports.dbExec)(`ALTER TABLE diary_entries ADD COLUMN user_id TEXT`);
        console.log('数据库迁移: 添加 diary_entries.user_id 字段');
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    // 创建用户索引
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
    CREATE INDEX IF NOT EXISTS idx_files_user_id ON files(user_id);
    CREATE INDEX IF NOT EXISTS idx_todos_user_id ON todos(user_id);
    CREATE INDEX IF NOT EXISTS idx_diary_user_id ON diary_entries(user_id);
  `);
    // 聊天会话表
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      messages TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
    try {
        await (0, exports.dbExec)(`ALTER TABLE chat_sessions ADD COLUMN canonical_messages_json TEXT DEFAULT '[]'`);
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    try {
        await (0, exports.dbExec)(`ALTER TABLE chat_sessions ADD COLUMN recent_entity_refs_json TEXT DEFAULT '[]'`);
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    try {
        await (0, exports.dbExec)(`ALTER TABLE chat_sessions ADD COLUMN canonical_summary_json TEXT`);
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    try {
        await (0, exports.dbExec)(`ALTER TABLE chat_sessions ADD COLUMN canonical_summary_updated_at TEXT`);
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    try {
        await (0, exports.dbExec)(`ALTER TABLE chat_sessions ADD COLUMN pending_action_json TEXT`);
    }
    catch (error) {
        if (!error.message.includes('duplicate column')) {
            console.warn('数据库迁移警告:', error.message);
        }
    }
    // 创建聊天会话索引
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_id ON chat_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_updated_at ON chat_sessions(updated_at);
  `);
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS agent_runs (
	      id TEXT PRIMARY KEY,
	      session_id TEXT,
	      parent_run_id TEXT,
	      parent_step_id TEXT,
	      run_kind INTEGER NOT NULL DEFAULT 1,
	      user_id TEXT NOT NULL,
	      status INTEGER NOT NULL,
      goal TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      max_steps INTEGER NOT NULL,
      max_tool_calls INTEGER NOT NULL,
      current_step_index INTEGER DEFAULT 0,
      confirmation_payload TEXT,
      error_message TEXT,
      started_at TEXT,
      finished_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE SET NULL
    )
  `);
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_agent_runs_user_id ON agent_runs(user_id);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs(status);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_created_at ON agent_runs(created_at);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_parent_run_id ON agent_runs(parent_run_id);
  `);
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS agent_steps (
	      id TEXT PRIMARY KEY,
	      run_id TEXT NOT NULL,
	      step_index INTEGER NOT NULL,
	      role INTEGER NOT NULL,
	      action_type INTEGER NOT NULL,
	      status INTEGER NOT NULL,
      thought_summary TEXT,
      text_output TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
    )
  `);
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_agent_steps_run_id ON agent_steps(run_id);
    CREATE INDEX IF NOT EXISTS idx_agent_steps_run_step_index ON agent_steps(run_id, step_index);
  `);
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS agent_tool_calls (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
	      tool_name TEXT NOT NULL,
	      tool_args_json TEXT NOT NULL,
	      tool_result_json TEXT,
	      status INTEGER NOT NULL,
      latency_ms INTEGER,
      error_message TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE,
      FOREIGN KEY (step_id) REFERENCES agent_steps(id) ON DELETE CASCADE
    )
  `);
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_run_id ON agent_tool_calls(run_id);
    CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_step_id ON agent_tool_calls(step_id);
  `);
    await (0, exports.dbExec)(`
    CREATE TABLE IF NOT EXISTS agent_run_events (
	      id TEXT PRIMARY KEY,
	      run_id TEXT NOT NULL,
	      step_id TEXT,
	      event_type INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE,
      FOREIGN KEY (step_id) REFERENCES agent_steps(id) ON DELETE SET NULL
    )
  `);
    await (0, exports.dbExec)(`
    CREATE INDEX IF NOT EXISTS idx_agent_run_events_run_id ON agent_run_events(run_id);
    CREATE INDEX IF NOT EXISTS idx_agent_run_events_created_at ON agent_run_events(created_at);
  `);
    // 应用商店已安装表
    await exports.storeQueries.initTable();
    await exports.storeSizeQueries.initTable();
}
// 目录 ACL 查询（最长前缀匹配由应用层完成）
exports.dirAclQueries = {
    upsert: async (id, userId, pathPrefix, mask) => {
        await (0, exports.dbRun)(`INSERT INTO dir_acls (id, user_id, path_prefix, mask)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         user_id = excluded.user_id,
         path_prefix = excluded.path_prefix,
         mask = excluded.mask,
         updated_at = CURRENT_TIMESTAMP`, [id, userId, pathPrefix, mask]);
    },
    delete: async (id) => {
        await (0, exports.dbRun)(`DELETE FROM dir_acls WHERE id = ?`, [id]);
    },
    listByUser: async (userId) => {
        return await (0, exports.dbAll)(`SELECT * FROM dir_acls WHERE user_id = ? ORDER BY LENGTH(path_prefix) DESC`, [userId]);
    },
    listAll: async () => {
        return await (0, exports.dbAll)(`SELECT * FROM dir_acls ORDER BY user_id ASC, LENGTH(path_prefix) DESC`);
    },
};
exports.groupQueries = {
    create: async (id, name) => {
        await (0, exports.dbRun)(`INSERT INTO acl_groups (id, name) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         updated_at = CURRENT_TIMESTAMP`, [id, name]);
    },
    rename: async (id, name) => {
        await (0, exports.dbRun)(`UPDATE acl_groups SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [name, id]);
    },
    delete: async (id) => {
        await (0, exports.dbRun)(`DELETE FROM acl_groups WHERE id = ?`, [id]);
    },
    list: async () => {
        return await (0, exports.dbAll)(`SELECT * FROM acl_groups ORDER BY name ASC`);
    },
    get: async (id) => {
        return await (0, exports.dbGet)(`SELECT * FROM acl_groups WHERE id = ?`, [id]);
    },
    addUser: async (userId, groupId) => {
        await (0, exports.dbRun)(`INSERT OR IGNORE INTO acl_user_group (user_id, group_id) VALUES (?, ?)`, [userId, groupId]);
    },
    removeUser: async (userId, groupId) => {
        await (0, exports.dbRun)(`DELETE FROM acl_user_group WHERE user_id = ? AND group_id = ?`, [userId, groupId]);
    },
    listMembers: async (groupId) => {
        return (await (0, exports.dbAll)(`SELECT user_id FROM acl_user_group WHERE group_id = ? ORDER BY user_id ASC`, [groupId]));
    },
    listUserGroups: async (userId) => {
        return (await (0, exports.dbAll)(`SELECT group_id FROM acl_user_group WHERE user_id = ? ORDER BY group_id ASC`, [userId]));
    },
};
exports.pathAclQueries = {
    upsert: async (id, principalType, principalId, pathPrefix, mask) => {
        await (0, exports.dbRun)(`INSERT INTO acl_path_acls (id, principal_type, principal_id, path_prefix, mask)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         principal_type = excluded.principal_type,
         principal_id = excluded.principal_id,
         path_prefix = excluded.path_prefix,
         mask = excluded.mask,
         updated_at = CURRENT_TIMESTAMP`, [id, principalType, principalId, pathPrefix, mask]);
    },
    delete: async (id) => {
        await (0, exports.dbRun)(`DELETE FROM acl_path_acls WHERE id = ?`, [id]);
    },
    deleteAllForPrincipal: async (principalType, principalId) => {
        await (0, exports.dbRun)(`DELETE FROM acl_path_acls WHERE principal_type = ? AND principal_id = ?`, [principalType, principalId]);
    },
    deleteForPrincipalPath: async (principalType, principalId, pathPrefix) => {
        await (0, exports.dbRun)(`DELETE FROM acl_path_acls WHERE principal_type = ? AND principal_id = ? AND path_prefix = ?`, [principalType, principalId, pathPrefix]);
    },
    listByPathPrefix: async (pathPrefix) => {
        return await (0, exports.dbAll)(`SELECT * FROM acl_path_acls WHERE path_prefix = ? ORDER BY principal_type ASC, principal_id ASC`, [pathPrefix]);
    },
    listByPrincipal: async (principalType, principalId) => {
        return await (0, exports.dbAll)(`SELECT * FROM acl_path_acls WHERE principal_type = ? AND principal_id = ? ORDER BY LENGTH(path_prefix) DESC`, [principalType, principalId]);
    },
    listForPrincipals: async (principalType, principalIds) => {
        if (principalIds.length === 0)
            return [];
        const ph = principalIds.map(() => '?').join(',');
        return await (0, exports.dbAll)(`SELECT * FROM acl_path_acls WHERE principal_type = ? AND principal_id IN (${ph}) ORDER BY principal_id ASC, LENGTH(path_prefix) DESC`, [principalType, ...principalIds]);
    },
};
// 文件操作 - 使用Promise包装的查询函数
exports.fileQueries = {
    insert: async (id, filename, originalName, path, size, mimeType, extension, parentId, isDirectory, thumbnailPath, aiSummary, extractedText, aiEmbedding, tags, userId = null, previewPath = null) => {
        await (0, exports.dbRun)(`INSERT INTO files (
        id, filename, original_name, path, size, mime_type, extension,
        parent_id, is_directory, thumbnail_path, ai_summary, extracted_text, ai_embedding, tags, user_id, preview_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            id, filename, originalName, path, size, mimeType, extension,
            parentId, isDirectory, thumbnailPath, aiSummary, extractedText, aiEmbedding, tags, userId, previewPath
        ]);
    },
    findById: async (id) => {
        return await (0, exports.dbGet)('SELECT * FROM files WHERE id = ?', [id]);
    },
    findByPath: async (filePath) => {
        return await (0, exports.dbGet)('SELECT * FROM files WHERE path = ?', [filePath]);
    },
    /** 按路径列表批量查询，并保持与 paths 相同的顺序（去重路径）；用于 nas-index-system 搜索结果回填 */
    findByPathsOrdered: async (paths, userId) => {
        const orderedIn = paths.map((p) => String(p || '').replace(/\\/g, '/').trim()).filter(Boolean);
        if (orderedIn.length === 0)
            return [];
        const uniqForQuery = [...new Set(orderedIn)];
        const chunkSize = 400;
        const byPath = new Map();
        for (let i = 0; i < uniqForQuery.length; i += chunkSize) {
            const chunk = uniqForQuery.slice(i, i + chunkSize);
            const ph = chunk.map(() => '?').join(',');
            const params = [...chunk];
            let sql = `SELECT id, filename, original_name, path, size, mime_type, extension,
              created_at, updated_at, parent_id, is_directory, thumbnail_path,
              preview_path, ai_summary, ai_embedding, tags, aesthetic_score, user_id
       FROM files WHERE path IN (${ph}) AND original_name NOT LIKE '%.bak'`;
            if (userId) {
                sql += ` AND user_id = ?`;
                params.push(userId);
            }
            const rows = (await (0, exports.dbAll)(sql, params));
            for (const r of rows) {
                byPath.set(r.path, r);
            }
        }
        const seen = new Set();
        const out = [];
        for (const p of orderedIn) {
            if (seen.has(p))
                continue;
            seen.add(p);
            const row = byPath.get(p);
            if (row)
                out.push(row);
        }
        return out;
    },
    /** 按文件 ID 列表批量查询，并保持与 ids 相同的顺序；用于向量网关 file_id/asset_id 回填 */
    findByIdsOrdered: async (ids, userId) => {
        const orderedIn = ids.map((id) => String(id || '').trim()).filter(Boolean);
        if (orderedIn.length === 0)
            return [];
        const uniqForQuery = [...new Set(orderedIn)];
        const chunkSize = 400;
        const byId = new Map();
        for (let i = 0; i < uniqForQuery.length; i += chunkSize) {
            const chunk = uniqForQuery.slice(i, i + chunkSize);
            const ph = chunk.map(() => '?').join(',');
            const params = [...chunk];
            let sql = `SELECT id, filename, original_name, path, size, mime_type, extension,
              created_at, updated_at, parent_id, is_directory, thumbnail_path,
              preview_path, ai_summary, ai_embedding, tags, aesthetic_score, user_id
       FROM files WHERE id IN (${ph}) AND original_name NOT LIKE '%.bak'`;
            if (userId) {
                sql += ` AND user_id = ?`;
                params.push(userId);
            }
            const rows = (await (0, exports.dbAll)(sql, params));
            for (const r of rows) {
                byId.set(r.id, r);
            }
        }
        const seen = new Set();
        const out = [];
        for (const id of orderedIn) {
            if (seen.has(id))
                continue;
            seen.add(id);
            const row = byId.get(id);
            if (row)
                out.push(row);
        }
        return out;
    },
    // 通过路径或原始文件名查找（用于 WebDAV）
    findByPathOrName: async (pathOrName, parentId, userId) => {
        const userCondition = userId ? `AND user_id = ?` : '';
        const params = [pathOrName, pathOrName, parentId, parentId];
        if (userId)
            params.push(userId);
        return await (0, exports.dbGet)(`SELECT * FROM files
       WHERE (path = ? OR original_name = ?)
       AND (parent_id = ? OR (parent_id IS NULL AND ? IS NULL))
       ${userCondition}`, params);
    },
    findByParentId: async (parentId, limit, offset, minAestheticScore, userId) => {
        // 列表查询不返回 extracted_text，避免前端卡顿
        // 过滤掉 .bak 备份文件
        const scoreCondition = minAestheticScore ? `AND aesthetic_score >= ?` : '';
        const userCondition = userId ? `AND user_id = ?` : '';
        const params = [parentId, parentId];
        if (minAestheticScore)
            params.push(minAestheticScore);
        if (userId)
            params.push(userId);
        params.push(limit, offset);
        return await (0, exports.dbAll)(`SELECT id, filename, original_name, path, size, mime_type, extension,
              created_at, updated_at, parent_id, is_directory, thumbnail_path,
              preview_path, ai_summary, ai_embedding, tags, aesthetic_score, user_id
       FROM files
       WHERE (parent_id = ? OR (parent_id IS NULL AND ? IS NULL))
         AND original_name NOT LIKE '%.bak'
         ${scoreCondition} ${userCondition}
       ORDER BY is_directory DESC, filename ASC
       LIMIT ? OFFSET ?`, params);
    },
    updateAestheticScore: async (id, score) => {
        await (0, exports.dbRun)(`UPDATE files SET aesthetic_score = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [score, id]);
    },
    updatePreviewPath: async (id, previewPath) => {
        await (0, exports.dbRun)(`UPDATE files SET preview_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [previewPath, id]);
    },
    updateSize: async (id, size) => {
        await (0, exports.dbRun)(`UPDATE files SET size = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [size, id]);
    },
    update: async (filename, filePath, parentId, thumbnailPath, aiSummary, extractedText, aiEmbedding, tags, id) => {
        // 注意：不更新 original_name，保持原始文件名不变
        // 只有 renameFile 操作才应该更新 original_name
        await (0, exports.dbRun)(`UPDATE files 
       SET filename = ?, path = ?, updated_at = CURRENT_TIMESTAMP,
           parent_id = ?, thumbnail_path = ?, ai_summary = ?, 
           extracted_text = ?, ai_embedding = ?, tags = ?
       WHERE id = ?`, [filename, filePath, parentId, thumbnailPath, aiSummary, extractedText, aiEmbedding, tags, id]);
    },
    delete: async (id) => {
        await (0, exports.dbRun)('DELETE FROM files WHERE id = ?', [id]);
    },
    // 重命名文件（同时更新 filename, original_name, path）
    rename: async (id, newFilename, newPath) => {
        await (0, exports.dbRun)(`UPDATE files 
       SET filename = ?, original_name = ?, path = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`, [newFilename, newFilename, newPath, id]);
    },
    search: async (searchTerm, limit, offset, fileType, minAestheticScore, userId, useSynonyms = false) => {
        console.log('\n========== 文件搜索开始 ==========');
        console.log('📝 原始搜索词:', searchTerm);
        console.log('📊 分页参数: limit =', limit, ', offset =', offset);
        console.log('🤖 同义词扩展:', useSynonyms ? '开启' : '关闭');
        if (fileType) {
            console.log('📎 文件类型过滤:', fileType);
        }
        if (userId) {
            console.log('👤 用户ID:', userId);
        }
        // 只有 chat 搜索才走 AI 同义词扩展
        let expandedTerms;
        if (useSynonyms) {
            console.log('🤖 正在调用 AI 生成同义词...');
            expandedTerms = await (0, synonymService_1.generateSynonyms)(searchTerm);
            console.log('✅ AI 返回的扩展搜索词:', expandedTerms);
        }
        else {
            expandedTerms = [searchTerm];
        }
        // 提取关键词：按空格、逗号、"的"、"一下"等分隔符拆分
        const allKeywords = [];
        expandedTerms.forEach(term => {
            const keywords = term
                .replace(/[，,。！？、]/g, ' ') // 中文标点转空格
                .replace(/的|一下|帮我|搜索|查找|查询|本地/g, ' ') // 移除常见停用词
                .split(/\s+/)
                .map(k => k.trim())
                .filter(k => k.length >= 2); // 只保留2字符以上的词
            allKeywords.push(...keywords);
        });
        // 去重
        const searchKeywords = [...new Set(allKeywords)];
        // 如果关键词提取后为空（如单字符搜索），回退到原始搜索词
        if (searchKeywords.length === 0) {
            searchKeywords.push(searchTerm.trim());
        }
        console.log('🔍 最终搜索关键词:', searchKeywords);
        // 为每个关键词生成 LIKE 条件
        const keywordConditions = searchKeywords.map(() => `(original_name LIKE ? OR filename LIKE ? OR extracted_text LIKE ? OR ai_summary LIKE ? OR tags LIKE ?)`).join(' OR ');
        // 生成参数数组
        const params = [];
        searchKeywords.forEach(keyword => {
            const pattern = `%${keyword}%`;
            params.push(pattern, pattern, pattern, pattern, pattern);
        });
        // 添加标签双向匹配条件的参数
        params.push(searchTerm);
        // 添加文件类型过滤条件
        const fileTypeCondition = fileType ? `AND (extension = ? OR mime_type LIKE ?)` : '';
        if (fileType) {
            params.push(fileType, `%${fileType}%`);
        }
        // 添加美学评分过滤条件
        const scoreCondition = minAestheticScore ? `AND aesthetic_score >= ?` : '';
        if (minAestheticScore) {
            params.push(minAestheticScore);
        }
        // 添加用户过滤条件
        const userCondition = userId ? `AND user_id = ?` : '';
        if (userId) {
            params.push(userId);
        }
        // 先获取所有匹配的文件（不分页），然后计算相似度排序
        // 过滤掉 .bak 备份文件
        const files = await (0, exports.dbAll)(`SELECT id, filename, original_name, path, size, mime_type, extension,
              created_at, updated_at, parent_id, is_directory, thumbnail_path,
              preview_path, ai_summary, ai_embedding, tags, aesthetic_score, user_id
       FROM files
       WHERE (
         ${keywordConditions}
         OR (tags IS NOT NULL AND EXISTS (
           SELECT 1 FROM json_each(tags)
           WHERE ? LIKE '%' || json_each.value || '%'
         ))
       )
       AND original_name NOT LIKE '%.bak'
       ${fileTypeCondition} ${scoreCondition} ${userCondition}`, params);
        // 计算每个文件的相似度并排序
        const filesWithSimilarity = files.map(file => ({
            ...file,
            similarity: Math.round(getFileSimilarity(file, searchTerm) * 100)
        }));
        // 按相似度降序排序，然后分页
        filesWithSimilarity.sort((a, b) => b.similarity - a.similarity);
        return { files: filesWithSimilarity.slice(offset, offset + limit), total: filesWithSimilarity.length };
    },
    // 搜索总数统计（使用与 search 相同的逻辑）
    searchCount: async (searchTerm, fileType, minAestheticScore) => {
        // 使用 AI 生成同义词扩展查询（与 search 函数保持一致）
        const expandedTerms = await (0, synonymService_1.generateSynonyms)(searchTerm);
        // 提取关键词：与 search 函数保持一致
        const allKeywords = [];
        expandedTerms.forEach(term => {
            const keywords = term
                .replace(/[，,。！？、]/g, ' ')
                .replace(/的|一下|帮我|搜索|查找|查询|本地/g, ' ')
                .split(/\s+/)
                .map(k => k.trim())
                .filter(k => k.length >= 2);
            allKeywords.push(...keywords);
        });
        const searchKeywords = [...new Set(allKeywords)];
        const keywordConditions = searchKeywords.map(() => `(original_name LIKE ? OR filename LIKE ? OR extracted_text LIKE ? OR ai_summary LIKE ? OR tags LIKE ?)`).join(' OR ');
        const params = [];
        searchKeywords.forEach(keyword => {
            const pattern = `%${keyword}%`;
            params.push(pattern, pattern, pattern, pattern, pattern);
        });
        params.push(searchTerm);
        // 添加文件类型过滤条件
        const fileTypeCondition = fileType ? `AND (extension = ? OR mime_type LIKE ?)` : '';
        if (fileType) {
            params.push(fileType, `%${fileType}%`);
        }
        // 添加美学评分过滤条件
        const scoreCondition = minAestheticScore ? `AND aesthetic_score >= ?` : '';
        if (minAestheticScore) {
            params.push(minAestheticScore);
        }
        // 过滤掉 .bak 备份文件
        const result = await (0, exports.dbGet)(`SELECT COUNT(*) as count FROM files
       WHERE (
         ${keywordConditions}
         OR (tags IS NOT NULL AND EXISTS (
           SELECT 1 FROM json_each(tags)
           WHERE ? LIKE '%' || json_each.value || '%'
         ))
       )
       AND original_name NOT LIKE '%.bak'
       ${fileTypeCondition} ${scoreCondition}`, params);
        return result?.count || 0;
    },
    countByParentId: async (parentId, minAestheticScore, userId) => {
        // 过滤掉 .bak 备份文件
        const scoreCondition = minAestheticScore ? `AND aesthetic_score >= ?` : '';
        const userCondition = userId ? `AND user_id = ?` : '';
        const params = [parentId, parentId];
        if (minAestheticScore)
            params.push(minAestheticScore);
        if (userId)
            params.push(userId);
        const result = await (0, exports.dbGet)(`SELECT COUNT(*) as count FROM files
       WHERE (parent_id = ? OR (parent_id IS NULL AND ? IS NULL))
         AND original_name NOT LIKE '%.bak'
         ${scoreCondition} ${userCondition}`, params);
        return result?.count || 0;
    },
    // 按美学评分筛选图片
    findImagesByAestheticScore: async (minScore, limit, offset, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = [minScore];
        if (userId)
            params.push(userId);
        params.push(limit, offset);
        // 过滤掉 .bak 备份文件
        return await (0, exports.dbAll)(`SELECT id, filename, original_name, path, size, mime_type, extension,
              created_at, updated_at, parent_id, is_directory, thumbnail_path,
              preview_path, ai_summary, ai_embedding, tags, aesthetic_score, user_id
       FROM files
       WHERE mime_type LIKE 'image/%'
         AND aesthetic_score >= ?
         AND original_name NOT LIKE '%.bak'
         ${userCondition}
       ORDER BY aesthetic_score DESC, created_at DESC
       LIMIT ? OFFSET ?`, params);
    },
    countImagesByAestheticScore: async (minScore, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = [minScore];
        if (userId)
            params.push(userId);
        // 过滤掉 .bak 备份文件
        const result = await (0, exports.dbGet)(`SELECT COUNT(*) as count FROM files
       WHERE mime_type LIKE 'image/%'
         AND aesthetic_score >= ?
         AND original_name NOT LIKE '%.bak'
         ${userCondition}`, params);
        return result?.count || 0;
    },
    // 将所有 user_id 为 NULL 的文件分配给指定用户
    migrateOrphanFilesToUser: async (userId) => {
        const result = await (0, exports.dbGet)(`SELECT COUNT(*) as count FROM files WHERE user_id IS NULL`);
        const count = result?.count || 0;
        if (count > 0) {
            await (0, exports.dbRun)(`UPDATE files SET user_id = ? WHERE user_id IS NULL`, [userId]);
        }
        return count;
    },
    // 按扩展名搜索文件
    findByExtensions: async (extensions, limit, offset, minAestheticScore, userId, tag) => {
        const placeholders = extensions.map(() => '?').join(', ');
        const scoreCondition = minAestheticScore ? ` AND aesthetic_score >= ?` : '';
        const userCondition = userId ? ` AND user_id = ?` : '';
        const tagCondition = tag ? ` AND tags LIKE ?` : '';
        const params = [...extensions];
        if (minAestheticScore)
            params.push(minAestheticScore);
        if (userId)
            params.push(userId);
        if (tag)
            params.push(`%"${tag}"%`);
        params.push(limit, offset);
        // 过滤掉 .bak 备份文件
        return await (0, exports.dbAll)(`SELECT id, filename, original_name, path, size, mime_type, extension,
              created_at, updated_at, parent_id, is_directory, thumbnail_path,
              preview_path, ai_summary, ai_embedding, tags, aesthetic_score, user_id
       FROM files
       WHERE extension IN (${placeholders})
         AND original_name NOT LIKE '%.bak'
         ${scoreCondition}
         ${userCondition}
         ${tagCondition}
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`, params);
    },
};
// 辅助函数：将数据库行转换为FileMetadata
function rowToFileMetadata(row) {
    return {
        id: row.id,
        filename: row.filename,
        originalName: row.original_name,
        path: row.path,
        size: row.size,
        mimeType: row.mime_type,
        extension: row.extension || '',
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
        parentId: row.parent_id || undefined,
        isDirectory: Boolean(row.is_directory),
        thumbnailPath: row.thumbnail_path || undefined,
        previewPath: row.preview_path || undefined,
        aiSummary: row.ai_summary || undefined,
        extractedText: row.extracted_text || undefined,
        aiEmbedding: row.ai_embedding ? JSON.parse(row.ai_embedding) : undefined,
        tags: row.tags ? JSON.parse(row.tags) : undefined,
        aestheticScore: row.aesthetic_score || undefined,
        userId: row.user_id || undefined,
        similarity: row.similarity,
    };
}
// 待办事项查询
exports.todoQueries = {
    insert: async (id, text, completed, priority, dueDate, userId) => {
        await (0, exports.dbRun)(`INSERT INTO todos (id, text, completed, priority, due_date, user_id) VALUES (?, ?, ?, ?, ?, ?)`, [id, text, completed, enumToCode(todoPriorityCodes, priority, 'normal'), dueDate, userId || null]);
    },
    findAll: async (limit, offset, userId) => {
        const userCondition = userId ? `WHERE user_id = ?` : '';
        const params = userId ? [userId, limit, offset] : [limit, offset];
        return (await (0, exports.dbAll)(`SELECT * FROM todos ${userCondition} ORDER BY due_date ASC LIMIT ? OFFSET ?`, params)).map(normalizeTodoRow);
    },
    findById: async (id, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = userId ? [id, userId] : [id];
        return normalizeTodoRow(await (0, exports.dbGet)(`SELECT * FROM todos WHERE id = ?${userCondition}`, params));
    },
    update: async (id, text, completed, priority, dueDate, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = [text, completed, enumToCode(todoPriorityCodes, priority, 'normal'), dueDate, id];
        if (userId)
            params.push(userId);
        await (0, exports.dbRun)(`UPDATE todos SET text = ?, completed = ?, priority = ?, due_date = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?${userCondition}`, params);
    },
    delete: async (id, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = userId ? [id, userId] : [id];
        await (0, exports.dbRun)(`DELETE FROM todos WHERE id = ?${userCondition}`, params);
    },
    search: async (searchTerm, limit, offset, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = userId ? [`%${searchTerm}%`, userId] : [`%${searchTerm}%`];
        const todos = (await (0, exports.dbAll)(`SELECT * FROM todos WHERE text LIKE ?${userCondition} ORDER BY due_date ASC`, params)).map(normalizeTodoRow);
        // 计算相似度
        const todosWithSimilarity = todos.map(todo => ({
            ...todo,
            similarity: Math.round(calculateSimilarity(todo.text, searchTerm) * 100)
        }));
        todosWithSimilarity.sort((a, b) => b.similarity - a.similarity);
        return todosWithSimilarity.slice(offset, offset + limit);
    },
    count: async (userId) => {
        const userCondition = userId ? ` WHERE user_id = ?` : '';
        const params = userId ? [userId] : [];
        const result = await (0, exports.dbGet)(`SELECT COUNT(*) as count FROM todos${userCondition}`, params);
        return result?.count || 0;
    },
};
// 灵感日记查询
exports.diaryQueries = {
    insert: async (id, title, content, tags, userId) => {
        await (0, exports.dbRun)(`INSERT INTO diary_entries (id, title, content, tags, user_id) VALUES (?, ?, ?, ?, ?)`, [id, title, content, tags, userId || null]);
    },
    findAll: async (limit, offset, userId) => {
        const userCondition = userId ? `WHERE user_id = ?` : '';
        const params = userId ? [userId, limit, offset] : [limit, offset];
        return await (0, exports.dbAll)(`SELECT * FROM diary_entries ${userCondition} ORDER BY created_at DESC LIMIT ? OFFSET ?`, params);
    },
    findById: async (id, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = userId ? [id, userId] : [id];
        return await (0, exports.dbGet)(`SELECT * FROM diary_entries WHERE id = ?${userCondition}`, params);
    },
    update: async (id, title, content, tags, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = [title, content, tags, id];
        if (userId)
            params.push(userId);
        await (0, exports.dbRun)(`UPDATE diary_entries SET title = ?, content = ?, tags = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?${userCondition}`, params);
    },
    delete: async (id, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = userId ? [id, userId] : [id];
        await (0, exports.dbRun)(`DELETE FROM diary_entries WHERE id = ?${userCondition}`, params);
    },
    search: async (searchTerm, limit, offset, userId) => {
        const userCondition = userId ? ` AND user_id = ?` : '';
        const params = [`%${searchTerm}%`, `%${searchTerm}%`, `%${searchTerm}%`];
        if (userId)
            params.push(userId);
        const entries = await (0, exports.dbAll)(`SELECT * FROM diary_entries WHERE (title LIKE ? OR content LIKE ? OR tags LIKE ?)${userCondition}`, params);
        // 计算相似度（综合标题、内容、标签）
        const entriesWithSimilarity = entries.map(entry => {
            const titleSim = calculateSimilarity(entry.title, searchTerm);
            const contentSim = calculateSimilarity(entry.content, searchTerm);
            let tagsSim = 0;
            if (entry.tags) {
                try {
                    const tags = JSON.parse(entry.tags);
                    for (const tag of tags) {
                        tagsSim = Math.max(tagsSim, calculateSimilarity(tag, searchTerm));
                    }
                }
                catch { }
            }
            return {
                ...entry,
                similarity: Math.round(Math.max(titleSim, contentSim, tagsSim) * 100)
            };
        });
        entriesWithSimilarity.sort((a, b) => b.similarity - a.similarity);
        return entriesWithSimilarity.slice(offset, offset + limit);
    },
    count: async (userId) => {
        const userCondition = userId ? ` WHERE user_id = ?` : '';
        const params = userId ? [userId] : [];
        const result = await (0, exports.dbGet)(`SELECT COUNT(*) as count FROM diary_entries${userCondition}`, params);
        return result?.count || 0;
    },
};
// ==================== 应用商店 ====================
exports.storeQueries = {
    initTable: async () => {
        await (0, exports.dbRun)(`
	      CREATE TABLE IF NOT EXISTS store_installed (
	        id TEXT PRIMARY KEY,
	        app_id TEXT NOT NULL,
	        type INTEGER NOT NULL,
	        status INTEGER DEFAULT 0,
	        config TEXT DEFAULT '{}',
	        container_id TEXT,
	        installed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
	        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
	        user_id TEXT,
	        access_status INTEGER DEFAULT 0,
	        access_error TEXT
	      )
	    `);
        // 兼容旧数据库：增量添加 access 列
        try {
            await (0, exports.dbRun)("ALTER TABLE store_installed ADD COLUMN access_status INTEGER DEFAULT 0");
        }
        catch { }
        try {
            await (0, exports.dbRun)("ALTER TABLE store_installed ADD COLUMN access_error TEXT");
        }
        catch { }
    },
    // 全量列出已安装记录（用于“设备级安装 + 多用户可见”的场景）
    getAll: async () => {
        return (await (0, exports.dbAll)('SELECT * FROM store_installed ORDER BY installed_at DESC')).map(normalizeStoreInstallRow);
    },
    // 按 app_id 获取最新一条安装记录（同一 app 只允许安装一次时使用）
    getByApp: async (appId) => {
        return normalizeStoreInstallRow(await (0, exports.dbGet)('SELECT * FROM store_installed WHERE app_id = ? ORDER BY installed_at DESC LIMIT 1', [appId]));
    },
    getByUser: async (userId) => {
        return (await (0, exports.dbAll)('SELECT * FROM store_installed WHERE user_id = ?', [userId])).map(normalizeStoreInstallRow);
    },
    getByAppAndUser: async (appId, userId) => {
        return normalizeStoreInstallRow(await (0, exports.dbGet)('SELECT * FROM store_installed WHERE app_id = ? AND user_id = ?', [appId, userId]));
    },
    getById: async (id) => {
        return normalizeStoreInstallRow(await (0, exports.dbGet)('SELECT * FROM store_installed WHERE id = ?', [id]));
    },
    insert: async (id, appId, type, status, config, userId) => {
        await (0, exports.dbRun)('INSERT INTO store_installed (id, app_id, type, status, config, user_id) VALUES (?, ?, ?, ?, ?, ?)', [
            id,
            appId,
            enumToCode(storeTypeCodes, type, 'docker'),
            enumToCode(storeStatusCodes, status, 'available'),
            config,
            userId,
        ]);
    },
    updateStatus: async (id, status, containerId) => {
        if (containerId !== undefined) {
            await (0, exports.dbRun)('UPDATE store_installed SET status = ?, container_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [enumToCode(storeStatusCodes, status, 'error'), containerId, id]);
        }
        else {
            await (0, exports.dbRun)('UPDATE store_installed SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [enumToCode(storeStatusCodes, status, 'error'), id]);
        }
    },
    updateConfig: async (id, config) => {
        await (0, exports.dbRun)('UPDATE store_installed SET config = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [config, id]);
    },
    delete: async (id) => {
        await (0, exports.dbRun)('DELETE FROM store_installed WHERE id = ?', [id]);
    },
    updateAccessStatus: async (id, accessStatus, accessError) => {
        await (0, exports.dbRun)('UPDATE store_installed SET access_status = ?, access_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [enumToCode(storeAccessStatusCodes, accessStatus, 'error'), accessError ?? null, id]);
    },
};
// ==================== 应用大小缓存 ====================
exports.storeSizeQueries = {
    initTable: async () => {
        await (0, exports.dbRun)(`
      CREATE TABLE IF NOT EXISTS store_app_sizes (
        app_id TEXT PRIMARY KEY,
        size TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    },
    getAll: async () => {
        return await (0, exports.dbAll)('SELECT app_id, size FROM store_app_sizes');
    },
    upsert: async (appId, size) => {
        await (0, exports.dbRun)(`INSERT INTO store_app_sizes (app_id, size, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(app_id) DO UPDATE SET size = ?, updated_at = CURRENT_TIMESTAMP`, [appId, size, size]);
    },
};
exports.agentRunQueries = {
    insert: async (input) => {
        const now = getCurrentIsoTimestamp();
        await (0, exports.dbRun)(`INSERT INTO agent_runs (
        id, session_id, parent_run_id, parent_step_id, run_kind, user_id, status, goal, provider, model,
        max_steps, max_tool_calls, current_step_index, confirmation_payload,
        error_message, started_at, finished_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            input.id,
            input.sessionId,
            input.parentRunId,
            input.parentStepId,
            enumToCode(agentRunKindCodes, input.runKind, 'primary'),
            input.userId,
            enumToCode(agentRunStatusCodes, input.status, 'failed'),
            input.goal,
            input.provider,
            input.model,
            input.maxSteps,
            input.maxToolCalls,
            input.currentStepIndex,
            input.confirmationPayload,
            input.errorMessage,
            input.startedAt,
            input.finishedAt,
            now,
            now,
        ]);
    },
    findById: async (id) => {
        return normalizeAgentRunRow(await (0, exports.dbGet)('SELECT * FROM agent_runs WHERE id = ?', [id]));
    },
    findByParentRunId: async (parentRunId) => {
        return (await (0, exports.dbAll)('SELECT * FROM agent_runs WHERE parent_run_id = ? ORDER BY created_at ASC', [parentRunId])).map(normalizeAgentRunRow);
    },
    updateStatus: async (id, status, currentStepIndex) => {
        const now = getCurrentIsoTimestamp();
        if (currentStepIndex === undefined) {
            await (0, exports.dbRun)('UPDATE agent_runs SET status = ?, started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?', [enumToCode(agentRunStatusCodes, status, 'failed'), now, now, id]);
            return;
        }
        await (0, exports.dbRun)('UPDATE agent_runs SET status = ?, current_step_index = ?, started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?', [enumToCode(agentRunStatusCodes, status, 'failed'), currentStepIndex, now, now, id]);
    },
    updateConfirmationState: async (id, input) => {
        await (0, exports.dbRun)('UPDATE agent_runs SET confirmation_payload = ?, status = ?, updated_at = ? WHERE id = ?', [input.confirmationPayload, enumToCode(agentRunStatusCodes, input.status, 'failed'), getCurrentIsoTimestamp(), id]);
    },
    complete: async (id, input) => {
        await (0, exports.dbRun)('UPDATE agent_runs SET status = ?, finished_at = ?, error_message = ?, updated_at = ? WHERE id = ?', [enumToCode(agentRunStatusCodes, input.status, 'failed'), input.finishedAt, input.errorMessage, getCurrentIsoTimestamp(), id]);
    },
};
exports.agentStepQueries = {
    insert: async (input) => {
        await (0, exports.dbRun)(`INSERT INTO agent_steps (
        id, run_id, step_index, role, action_type, status,
        thought_summary, text_output, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            input.id,
            input.runId,
            input.stepIndex,
            enumToCode(agentStepRoleCodes, input.role, 'assistant'),
            enumToCode(agentActionTypeCodes, input.actionType, 'model_response'),
            enumToCode(agentStepStatusCodes, input.status, 'failed'),
            input.thoughtSummary,
            input.textOutput,
            input.startedAt,
            input.finishedAt,
        ]);
    },
    complete: async (id, input) => {
        await (0, exports.dbRun)(`UPDATE agent_steps
	       SET status = ?, thought_summary = ?, text_output = ?, finished_at = ?
	       WHERE id = ?`, [enumToCode(agentStepStatusCodes, input.status, 'failed'), input.thoughtSummary, input.textOutput, input.finishedAt, id]);
    },
};
exports.agentToolCallQueries = {
    insert: async (input) => {
        await (0, exports.dbRun)(`INSERT INTO agent_tool_calls (
        id, run_id, step_id, tool_name, tool_args_json, tool_result_json,
        status, latency_ms, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            input.id,
            input.runId,
            input.stepId,
            input.toolName,
            input.toolArgsJson,
            input.toolResultJson,
            enumToCode(agentStepStatusCodes, input.status, 'failed'),
            input.latencyMs,
            input.errorMessage,
            input.createdAt,
        ]);
    },
    complete: async (id, input) => {
        await (0, exports.dbRun)(`UPDATE agent_tool_calls
	       SET status = ?, tool_result_json = ?, latency_ms = ?, error_message = ?
	       WHERE id = ?`, [enumToCode(agentStepStatusCodes, input.status, 'failed'), input.toolResultJson, input.latencyMs, input.errorMessage, id]);
    },
};
exports.agentRunEventQueries = {
    insert: async (input) => {
        await (0, exports.dbRun)(`INSERT INTO agent_run_events (
        id, run_id, step_id, event_type, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`, [
            input.id,
            input.runId,
            input.stepId,
            enumToCode(agentRunEventTypeCodes, input.eventType, 'run_failed'),
            input.payloadJson,
            input.createdAt,
        ]);
    },
    findByRunId: async (runId) => {
        return (await (0, exports.dbAll)(`SELECT * FROM agent_run_events
       WHERE run_id = ?
       ORDER BY created_at ASC, id ASC`, [runId])).map(normalizeAgentRunEventRow);
    },
};
// 关闭数据库连接
function closeDatabase() {
    try {
        if (db)
            db.close();
        db = null;
        dbInitPromise = null;
        return Promise.resolve();
    }
    catch (err) {
        return Promise.reject(err);
    }
}
// 用户查询
exports.userQueries = {
    insert: async (id, username, passwordHash, role) => {
        await (0, exports.dbRun)(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)`, [id, username, passwordHash, enumToCode(userRoleCodes, role, 'user')]);
    },
    findById: async (id) => {
        return normalizeUserRow(await (0, exports.dbGet)('SELECT * FROM users WHERE id = ?', [id]));
    },
    findByUsername: async (username) => {
        return normalizeUserRow(await (0, exports.dbGet)('SELECT * FROM users WHERE username = ?', [username]));
    },
    findAll: async () => {
        return (await (0, exports.dbAll)('SELECT * FROM users ORDER BY created_at DESC')).map(normalizeUserRow);
    },
    update: async (id, username, role, isActive) => {
        await (0, exports.dbRun)(`UPDATE users SET username = ?, role = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [username, enumToCode(userRoleCodes, role, 'user'), isActive, id]);
    },
    updatePassword: async (id, passwordHash) => {
        await (0, exports.dbRun)(`UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [passwordHash, id]);
    },
    delete: async (id) => {
        await (0, exports.dbRun)('DELETE FROM users WHERE id = ?', [id]);
    },
    count: async () => {
        const result = await (0, exports.dbGet)('SELECT COUNT(*) as count FROM users');
        return result?.count || 0;
    },
};
// 辅助函数：将数据库行转换为 User
function rowToUser(row) {
    return {
        id: row.id,
        username: row.username,
        passwordHash: row.password_hash,
        role: row.role,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
        isActive: Boolean(row.is_active),
    };
}
// 聊天会话查询
exports.chatSessionQueries = {
    insert: async (id, userId, title, messages) => {
        await (0, exports.dbRun)(`INSERT INTO chat_sessions (id, user_id, title, messages) VALUES (?, ?, ?, ?)`, [id, userId, title, messages]);
    },
    findByUserId: async (userId, limit, offset) => {
        return await (0, exports.dbAll)(`SELECT * FROM chat_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [userId, limit, offset]);
    },
    findSummariesByUserId: async (userId, limit, offset) => {
        return await (0, exports.dbAll)(`SELECT id, user_id, title, created_at, updated_at,
              CASE
                WHEN json_valid(messages) THEN json_array_length(messages)
                ELSE 0
              END AS message_count
       FROM chat_sessions
       WHERE user_id = ?
       ORDER BY updated_at DESC
       LIMIT ? OFFSET ?`, [userId, limit, offset]);
    },
    findById: async (id) => {
        return await (0, exports.dbGet)('SELECT * FROM chat_sessions WHERE id = ?', [id]);
    },
    findByIdAndUserId: async (id, userId) => {
        return await (0, exports.dbGet)('SELECT * FROM chat_sessions WHERE id = ? AND user_id = ?', [id, userId]);
    },
    getCanonicalStateRaw: async (id, userId) => {
        return await (0, exports.dbGet)(`SELECT canonical_messages_json, recent_entity_refs_json, canonical_summary_json, canonical_summary_updated_at, pending_action_json, updated_at
       FROM chat_sessions
       WHERE id = ? AND user_id = ?`, [id, userId]);
    },
    update: async (id, title, messages) => {
        await (0, exports.dbRun)(`UPDATE chat_sessions SET title = ?, messages = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [title, messages, id]);
    },
    updateCanonicalStateRaw: async (id, userId, canonicalMessagesJson, recentEntityRefsJson, canonicalSummaryJson, canonicalSummaryUpdatedAt, pendingActionJson) => {
        await (0, exports.dbRun)(`UPDATE chat_sessions
       SET canonical_messages_json = ?, recent_entity_refs_json = ?, canonical_summary_json = ?, canonical_summary_updated_at = ?, pending_action_json = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND user_id = ?`, [canonicalMessagesJson, recentEntityRefsJson, canonicalSummaryJson, canonicalSummaryUpdatedAt, pendingActionJson, id, userId]);
    },
    delete: async (id) => {
        await (0, exports.dbRun)('DELETE FROM chat_sessions WHERE id = ?', [id]);
    },
    countByUserId: async (userId) => {
        const result = await (0, exports.dbGet)('SELECT COUNT(*) as count FROM chat_sessions WHERE user_id = ?', [userId]);
        return result?.count || 0;
    },
};
exports.default = db;
//# sourceMappingURL=db.js.map