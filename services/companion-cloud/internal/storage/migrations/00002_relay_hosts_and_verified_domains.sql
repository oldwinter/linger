CREATE TABLE IF NOT EXISTS relay_hosts (
    host_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL DEFAULT '',
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_relay_hosts_owner_user_id ON relay_hosts(owner_user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_gardens_verified_custom_domain
    ON gardens(custom_domain)
    WHERE domain_verified_at IS NOT NULL;
