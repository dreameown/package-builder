PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE dm_jobs (
  job_id TEXT PRIMARY KEY,
  kind TEXT,
  scope INTEGER,
  tenant_id TEXT,
  source_url TEXT,
  dest_path TEXT,
  phase INTEGER,
  error_message TEXT,
  expected_bytes INTEGER,
  expected_sha256 TEXT,
  downloaded_bytes INTEGER,
  total_bytes INTEGER,
  started_at_unix INTEGER,
  finished_at_unix INTEGER
);

CREATE TABLE dm_tenant_usage (
  tenant_id TEXT PRIMARY KEY,
  used_bytes INTEGER NOT NULL
);
