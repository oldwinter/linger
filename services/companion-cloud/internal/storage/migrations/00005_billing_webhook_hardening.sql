ALTER TABLE subscriptions ADD COLUMN last_event_at TEXT;
ALTER TABLE subscriptions ADD COLUMN provider_customer_id TEXT;
ALTER TABLE subscriptions ADD COLUMN latest_invoice_id TEXT;
ALTER TABLE subscriptions ADD COLUMN latest_charge_id TEXT;
ALTER TABLE subscriptions ADD COLUMN latest_payment_intent_id TEXT;
ALTER TABLE subscriptions ADD COLUMN latest_order_id TEXT;

CREATE INDEX IF NOT EXISTS idx_subscriptions_provider_customer
    ON subscriptions(provider, provider_customer_id)
    WHERE provider_customer_id IS NOT NULL AND provider_customer_id != '';

CREATE INDEX IF NOT EXISTS idx_subscriptions_provider_invoice
    ON subscriptions(provider, latest_invoice_id)
    WHERE latest_invoice_id IS NOT NULL AND latest_invoice_id != '';

CREATE INDEX IF NOT EXISTS idx_subscriptions_provider_charge
    ON subscriptions(provider, latest_charge_id)
    WHERE latest_charge_id IS NOT NULL AND latest_charge_id != '';

CREATE INDEX IF NOT EXISTS idx_subscriptions_provider_payment_intent
    ON subscriptions(provider, latest_payment_intent_id)
    WHERE latest_payment_intent_id IS NOT NULL AND latest_payment_intent_id != '';

CREATE INDEX IF NOT EXISTS idx_subscriptions_provider_order
    ON subscriptions(provider, latest_order_id)
    WHERE latest_order_id IS NOT NULL AND latest_order_id != '';

CREATE TABLE IF NOT EXISTS billing_revocation_tombstones (
    provider TEXT NOT NULL,
    external_id TEXT NOT NULL,
    status TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (provider, external_id)
);
