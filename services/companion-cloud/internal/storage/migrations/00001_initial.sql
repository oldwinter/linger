CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'free',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    platform TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_devices_user_id ON devices(user_id);

CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    external_id TEXT NOT NULL,
    plan TEXT NOT NULL,
    status TEXT NOT NULL,
    current_period_end TEXT,
    grace_until TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(provider, external_id)
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);

CREATE TABLE IF NOT EXISTS billing_events (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    processed_at TEXT NOT NULL,
    UNIQUE(provider, event_id)
);

CREATE TABLE IF NOT EXISTS redeem_codes (
    code_hash TEXT PRIMARY KEY,
    code_prefix TEXT NOT NULL,
    plan TEXT NOT NULL,
    duration_days INTEGER NOT NULL,
    max_uses INTEGER NOT NULL DEFAULT 1,
    use_count INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT,
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT 'cli'
);

CREATE TABLE IF NOT EXISTS redeem_redemptions (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL REFERENCES redeem_codes(code_hash) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redeemed_at TEXT NOT NULL,
    UNIQUE(code_hash, user_id)
);

CREATE TABLE IF NOT EXISTS sync_vaults (
    vault_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    header_version INTEGER NOT NULL DEFAULT 1,
    kdf_params_json TEXT NOT NULL,
    wrapped_vmk_passphrase TEXT NOT NULL,
    wrapped_vmk_recovery TEXT NOT NULL,
    key_check TEXT NOT NULL,
    latest_seq BIGINT NOT NULL DEFAULT 0,
    latest_commit_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_vaults_user_id ON sync_vaults(user_id);

CREATE TABLE IF NOT EXISTS sync_blobs (
    vault_id TEXT NOT NULL REFERENCES sync_vaults(vault_id) ON DELETE CASCADE,
    blob_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    size_bytes BIGINT NOT NULL,
    storage_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(vault_id, blob_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_blobs_user_id ON sync_blobs(user_id);

CREATE TABLE IF NOT EXISTS sync_commits (
    vault_id TEXT NOT NULL REFERENCES sync_vaults(vault_id) ON DELETE CASCADE,
    server_seq BIGINT NOT NULL,
    commit_id TEXT NOT NULL,
    parent_commit_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    ciphertext_b64 TEXT NOT NULL,
    blob_refs_json TEXT NOT NULL DEFAULT '[]',
    snapshot_meta_json TEXT NOT NULL DEFAULT '',
    size_bytes BIGINT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(vault_id, server_seq),
    UNIQUE(vault_id, commit_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_commits_vault_seq ON sync_commits(vault_id, server_seq);

CREATE TABLE IF NOT EXISTS sync_snapshots (
    snapshot_id TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL REFERENCES sync_vaults(vault_id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    server_seq BIGINT NOT NULL,
    commit_id TEXT NOT NULL,
    manifest_ciphertext_b64 TEXT NOT NULL,
    size_bytes BIGINT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_snapshots_vault_created ON sync_snapshots(vault_id, created_at);

CREATE TABLE IF NOT EXISTS gardens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slug TEXT NOT NULL UNIQUE,
    active_version TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    custom_domain TEXT,
    domain_verify_token TEXT NOT NULL DEFAULT '',
    domain_verified_at TEXT,
    total_bytes BIGINT NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gardens_user_id ON gardens(user_id);
CREATE INDEX IF NOT EXISTS idx_gardens_custom_domain ON gardens(custom_domain);

CREATE TABLE IF NOT EXISTS garden_releases (
    id TEXT PRIMARY KEY,
    garden_id TEXT NOT NULL REFERENCES gardens(id) ON DELETE CASCADE,
    version TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    total_bytes BIGINT NOT NULL,
    file_count INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(garden_id, version)
);
