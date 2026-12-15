-- Remove exact duplicate of sync_commits PRIMARY KEY (vault_id, server_seq).
DROP INDEX IF EXISTS idx_sync_commits_vault_seq;

-- Partial index for active unacknowledged peer mailbox lookups (DepositEnvelope and ListEnvelopes).
CREATE INDEX IF NOT EXISTS idx_peer_envelopes_recipient_unacked
    ON peer_envelopes(recipient_host_id, sender_host_id, created_at)
    WHERE acked_at IS NULL;

-- Partial index for retention sweeps (PruneExpiredSnapshots).
CREATE INDEX IF NOT EXISTS idx_sync_snapshots_expires_at
    ON sync_snapshots(expires_at)
    WHERE expires_at IS NOT NULL;
