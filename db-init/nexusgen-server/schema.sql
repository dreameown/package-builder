PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE files (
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
  preview_path TEXT,
  user_id TEXT,
  FOREIGN KEY (parent_id) REFERENCES files(id) ON DELETE CASCADE
);
CREATE INDEX idx_parent_id ON files(parent_id);
CREATE INDEX idx_filename ON files(filename);
CREATE INDEX idx_created_at ON files(created_at);
CREATE INDEX idx_files_user_id ON files(user_id);

CREATE TABLE todos (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  completed INTEGER DEFAULT 0,
  priority INTEGER DEFAULT 0,
  due_date TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  user_id TEXT
);
CREATE INDEX idx_todos_due_date ON todos(due_date);
CREATE INDEX idx_todos_user_id ON todos(user_id);

CREATE TABLE diary_entries (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  user_id TEXT
);
CREATE INDEX idx_diary_created_at ON diary_entries(created_at);
CREATE INDEX idx_diary_user_id ON diary_entries(user_id);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  is_active INTEGER DEFAULT 1
);
CREATE INDEX idx_users_username ON users(username);

CREATE TABLE dir_acls (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  path_prefix TEXT NOT NULL,
  mask INTEGER NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_dir_acls_user_id ON dir_acls(user_id);
CREATE INDEX idx_dir_acls_prefix ON dir_acls(path_prefix);

CREATE TABLE acl_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE acl_user_group (
  user_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, group_id),
  FOREIGN KEY (group_id) REFERENCES acl_groups(id) ON DELETE CASCADE
);
CREATE INDEX idx_acl_user_group_user_id ON acl_user_group(user_id);
CREATE INDEX idx_acl_user_group_group_id ON acl_user_group(group_id);

CREATE TABLE acl_path_acls (
  id TEXT PRIMARY KEY,
  principal_type TEXT NOT NULL CHECK(principal_type IN ('user','group')),
  principal_id TEXT NOT NULL,
  path_prefix TEXT NOT NULL,
  mask INTEGER NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_acl_path_acls_principal ON acl_path_acls(principal_type, principal_id);
CREATE INDEX idx_acl_path_acls_prefix ON acl_path_acls(path_prefix);

CREATE TABLE chat_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  messages TEXT NOT NULL,
  canonical_messages_json TEXT DEFAULT '[]',
  recent_entity_refs_json TEXT DEFAULT '[]',
  canonical_summary_json TEXT,
  canonical_summary_updated_at TEXT,
  pending_action_json TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX idx_chat_sessions_user_id ON chat_sessions(user_id);
CREATE INDEX idx_chat_sessions_updated_at ON chat_sessions(updated_at);

CREATE TABLE agent_runs (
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
);
CREATE INDEX idx_agent_runs_user_id ON agent_runs(user_id);
CREATE INDEX idx_agent_runs_status ON agent_runs(status);
CREATE INDEX idx_agent_runs_created_at ON agent_runs(created_at);
CREATE INDEX idx_agent_runs_parent_run_id ON agent_runs(parent_run_id);

CREATE TABLE agent_steps (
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
);
CREATE INDEX idx_agent_steps_run_id ON agent_steps(run_id);
CREATE INDEX idx_agent_steps_run_step_index ON agent_steps(run_id, step_index);

CREATE TABLE agent_tool_calls (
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
);
CREATE INDEX idx_agent_tool_calls_run_id ON agent_tool_calls(run_id);
CREATE INDEX idx_agent_tool_calls_step_id ON agent_tool_calls(step_id);

CREATE TABLE agent_run_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_id TEXT,
  event_type INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (step_id) REFERENCES agent_steps(id) ON DELETE SET NULL
);
CREATE INDEX idx_agent_run_events_run_id ON agent_run_events(run_id);
CREATE INDEX idx_agent_run_events_created_at ON agent_run_events(created_at);

CREATE TABLE store_installed (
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
);

CREATE TABLE store_app_sizes (
  app_id TEXT PRIMARY KEY,
  size TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE agent_skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  source_type TEXT NOT NULL,
  relative_path TEXT,
  install_path TEXT NOT NULL,
  state TEXT NOT NULL,
  source_url TEXT,
  skill_md_url TEXT,
  cli_dependencies_json TEXT NOT NULL DEFAULT '[]',
  installed_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_agent_skills_state ON agent_skills(state);
CREATE INDEX idx_agent_skills_category ON agent_skills(category);

CREATE TABLE agent_user_skill_states (
  user_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  version TEXT,
  installed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, skill_id)
);
CREATE INDEX idx_agent_user_skill_states_user ON agent_user_skill_states(user_id);

CREATE TABLE photo_favorites (
  user_id TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, path)
);

CREATE TABLE photo_albums (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  event_label TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE photo_album_items (
  album_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  path TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (album_id, path),
  FOREIGN KEY (album_id) REFERENCES photo_albums(id) ON DELETE CASCADE
);

CREATE TABLE photo_events (
  user_id TEXT NOT NULL,
  path TEXT NOT NULL,
  event_label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, path, event_label)
);

CREATE TABLE photo_trash (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  original_path TEXT NOT NULL,
  trash_path TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  expires_at TEXT,
  metadata_json TEXT
);

CREATE TABLE file_trash (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  original_path TEXT NOT NULL,
  trash_path TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  expires_at TEXT,
  metadata_json TEXT
);

CREATE INDEX idx_photo_favorites_user ON photo_favorites(user_id, created_at);
CREATE INDEX idx_photo_albums_user ON photo_albums(user_id, updated_at);
CREATE INDEX idx_photo_album_items_album ON photo_album_items(album_id, added_at);
CREATE INDEX idx_photo_album_items_user_path ON photo_album_items(user_id, path);
CREATE INDEX idx_photo_events_user_event ON photo_events(user_id, event_label);
CREATE INDEX idx_photo_events_user_path ON photo_events(user_id, path);
CREATE INDEX idx_photo_trash_user ON photo_trash(user_id, deleted_at);
CREATE INDEX idx_file_trash_user ON file_trash(user_id, deleted_at);
