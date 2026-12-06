-- 0027: Scope usage_replacements and usage_rebuild_guard per (user_id, device_id)
-- so rebuilding or upgrading one computer never blocks or rejects other computers on the same account.
CREATE TABLE usage_replacements_next (
  user_id INTEGER NOT NULL,
  id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  source_at INTEGER NOT NULL,
  total_days INTEGER NOT NULL,
  batch_count INTEGER NOT NULL,
  client_version TEXT NOT NULL,
  collector_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('collecting','committing','complete')),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id)
);
INSERT OR REPLACE INTO usage_replacements_next (
  user_id, id, device_id, source_at, total_days, batch_count,
  client_version, collector_version, status, expires_at
)
SELECT user_id, id, device_id, source_at, total_days, batch_count,
  client_version, collector_version, status, expires_at
FROM usage_replacements;
DROP TABLE usage_replacements;
ALTER TABLE usage_replacements_next RENAME TO usage_replacements;

CREATE TRIGGER IF NOT EXISTS usage_replacements_account_insert
BEFORE INSERT ON usage_replacements
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'ACCOUNT_NOT_FOUND'); END;

CREATE TRIGGER IF NOT EXISTS usage_replacements_account_update
BEFORE UPDATE ON usage_replacements
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'ACCOUNT_NOT_FOUND'); END;

CREATE TABLE usage_rebuild_guard_next (
  user_id INTEGER NOT NULL,
  device_id TEXT NOT NULL DEFAULT '',
  client_version TEXT NOT NULL,
  collector_version TEXT NOT NULL,
  source_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id)
);
INSERT OR REPLACE INTO usage_rebuild_guard_next (
  user_id, device_id, client_version, collector_version, source_at
)
SELECT g.user_id, COALESCE(s.device_id, ''), g.client_version, g.collector_version, g.source_at
FROM usage_rebuild_guard g
LEFT JOIN usage_sync_state s ON s.user_id = g.user_id;
DROP TABLE usage_rebuild_guard;
ALTER TABLE usage_rebuild_guard_next RENAME TO usage_rebuild_guard;

CREATE TRIGGER IF NOT EXISTS usage_rebuild_guard_account_insert
BEFORE INSERT ON usage_rebuild_guard
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'ACCOUNT_NOT_FOUND'); END;

CREATE TRIGGER IF NOT EXISTS usage_rebuild_guard_account_update
BEFORE UPDATE ON usage_rebuild_guard
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'ACCOUNT_NOT_FOUND'); END;
