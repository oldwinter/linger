CREATE TABLE IF NOT EXISTS peer_hosts (
    host_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_peer_hosts_owner_user_id ON peer_hosts(owner_user_id);

CREATE TABLE IF NOT EXISTS peer_invites (
    invite_code_hash TEXT PRIMARY KEY,
    creator_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    creator_host_id TEXT NOT NULL,
    creator_public_key TEXT NOT NULL,
    opaque_metadata_b64 TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    claimed_by_user_id TEXT NOT NULL DEFAULT '',
    claimed_by_host_id TEXT NOT NULL DEFAULT '',
    claimed_public_key TEXT NOT NULL DEFAULT '',
    claim_envelope_b64 TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_peer_invites_creator_user_id ON peer_invites(creator_user_id, created_at);

CREATE TABLE IF NOT EXISTS peer_envelopes (
    envelope_id TEXT PRIMARY KEY,
    sender_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sender_host_id TEXT NOT NULL,
    recipient_host_id TEXT NOT NULL,
    cipher_kind TEXT NOT NULL,
    ciphertext_b64 TEXT NOT NULL,
    size_bytes BIGINT NOT NULL,
    acked_at TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_peer_envelopes_recipient_pending
    ON peer_envelopes(recipient_host_id, created_at);

CREATE TABLE IF NOT EXISTS peer_trust_blocks (
    owner_host_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    revoked_peer_host_id TEXT NOT NULL,
    revoked_at TEXT NOT NULL,
    PRIMARY KEY (owner_host_id, revoked_peer_host_id)
);

CREATE INDEX IF NOT EXISTS idx_peer_trust_blocks_owner_user_id
    ON peer_trust_blocks(owner_user_id);
