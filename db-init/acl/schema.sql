PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE acl_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
CREATE INDEX idx_acl_users_name ON acl_users(name);

CREATE TABLE acl_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
CREATE INDEX idx_acl_groups_name ON acl_groups(name);

CREATE TABLE acl_user_group (
  user_id INTEGER NOT NULL REFERENCES acl_users(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES acl_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, group_id)
);
CREATE INDEX idx_acl_user_group_user ON acl_user_group(user_id);
CREATE INDEX idx_acl_user_group_group ON acl_user_group(group_id);

CREATE TABLE acl_dir (
  dir_id INTEGER NOT NULL,
  principal_type TEXT NOT NULL CHECK(principal_type IN ('user','group')),
  principal_id INTEGER NOT NULL,
  acl_mask INTEGER NOT NULL,
  PRIMARY KEY (dir_id, principal_type, principal_id)
);
CREATE INDEX idx_acl_dir_dir ON acl_dir(dir_id);

CREATE TABLE acl_path_rules (
  principal_type TEXT NOT NULL CHECK(principal_type IN ('user','group')),
  principal_id INTEGER NOT NULL,
  path_prefix TEXT NOT NULL,
  acl_mask INTEGER NOT NULL,
  PRIMARY KEY (principal_type, principal_id, path_prefix)
);
CREATE INDEX idx_acl_path_rules_principal ON acl_path_rules(principal_type, principal_id);
CREATE INDEX idx_acl_path_rules_prefix ON acl_path_rules(path_prefix);

CREATE TABLE acl_file_effective (
  file_id INTEGER PRIMARY KEY,
  parent_dir_id INTEGER NOT NULL,
  override_acl_mask INTEGER
);
CREATE INDEX idx_acl_file_parent ON acl_file_effective(parent_dir_id);

CREATE TABLE file_policy (
  file_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  visibility INTEGER NOT NULL DEFAULT 1,
  editability INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
CREATE INDEX idx_file_policy_owner ON file_policy(owner_user_id);
CREATE INDEX idx_file_policy_visibility ON file_policy(visibility);
