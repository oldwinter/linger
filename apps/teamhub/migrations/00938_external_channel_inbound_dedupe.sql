-- +goose Up
CREATE TABLE external_channel_inbound_dedupes (
    binding_id text NOT NULL REFERENCES external_channel_bindings(id) ON DELETE CASCADE,
    dedupe_key text NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (binding_id, dedupe_key)
);

CREATE INDEX external_channel_inbound_dedupes_received_at_idx
    ON external_channel_inbound_dedupes (received_at);

-- +goose Down
DROP TABLE IF EXISTS external_channel_inbound_dedupes;
