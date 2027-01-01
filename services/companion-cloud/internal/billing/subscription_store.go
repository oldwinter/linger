package billing

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

const fixedWidthUTCTimestampLayout = "2006-01-02T15:04:05.000000000Z"

var errTerminalSubscriptionConflict = errors.New("subscription is already in a terminal state")

func formatSQLTimestamp(t time.Time) string {
	return t.UTC().Format(fixedWidthUTCTimestampLayout)
}

type subscriptionUpsert struct {
	ID                    string
	UserID                string
	Provider              string
	ExternalID            string
	Plan                  string
	Status                string
	CurrentPeriodEnd      any
	GraceUntil            any
	MetadataJSON          string
	LastEventAt           any
	ProviderCustomerID    string
	LatestInvoiceID       string
	LatestChargeID        string
	LatestPaymentIntentID string
	LatestOrderID         string
	Now                   string
}

type existingSubscription struct {
	ID                    string
	UserID                string
	ExternalID            string
	Plan                  string
	Status                string
	CurrentPeriodEnd      *time.Time
	GraceUntil            *time.Time
	LastEventAt           *time.Time
	UpdatedAt             *time.Time
	ProviderCustomerID    string
	LatestInvoiceID       string
	LatestChargeID        string
	LatestPaymentIntentID string
	LatestOrderID         string
}

type revocationTombstone struct {
	Provider   string
	ExternalID string
	Status     string
	EventID    string
	EventAt    time.Time
}

func insertBillingEventIfAbsentSQL() string {
	return `INSERT INTO billing_events (id, provider, event_id, event_type, payload_sha256, processed_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(provider, event_id) DO NOTHING`
}

func insertBillingEventIfAbsentTx(ctx context.Context, tx *storage.Tx, id, provider, eventID, eventType, payloadHash, processedAt string) (bool, error) {
	res, err := tx.Exec(ctx, insertBillingEventIfAbsentSQL(),
		id, provider, eventID, eventType, payloadHash, processedAt,
	)
	if err != nil {
		return false, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return affected > 0, nil
}

func insertSubscriptionIfAbsentSQL() string {
	return `INSERT INTO subscriptions (
			id, user_id, provider, external_id, plan, status,
			current_period_end, grace_until, metadata_json,
			last_event_at, provider_customer_id, latest_invoice_id,
			latest_charge_id, latest_payment_intent_id, latest_order_id,
			created_at, updated_at
		)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(provider, external_id) DO NOTHING`
}

func insertSubscriptionIfAbsentTx(ctx context.Context, tx *storage.Tx, rec subscriptionUpsert) (bool, error) {
	res, err := tx.Exec(ctx, insertSubscriptionIfAbsentSQL(),
		rec.ID, rec.UserID, rec.Provider, rec.ExternalID, rec.Plan, rec.Status,
		rec.CurrentPeriodEnd, rec.GraceUntil, rec.MetadataJSON,
		rec.LastEventAt, nullIfEmpty(rec.ProviderCustomerID), nullIfEmpty(rec.LatestInvoiceID),
		nullIfEmpty(rec.LatestChargeID), nullIfEmpty(rec.LatestPaymentIntentID), nullIfEmpty(rec.LatestOrderID),
		rec.Now, rec.Now,
	)
	if err != nil {
		return false, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return affected > 0, nil
}

func updateActiveSubscriptionTx(ctx context.Context, tx *storage.Tx, existingID string, rec subscriptionUpsert, allowDisputed bool) error {
	statusGuard := `status NOT IN ('refunded', 'expired', 'disputed')`
	if allowDisputed {
		statusGuard = `status NOT IN ('refunded', 'expired')`
	}
	res, err := tx.Exec(ctx,
		`UPDATE subscriptions
		 SET plan = ?,
		     status = ?,
		     current_period_end = COALESCE(?, current_period_end),
		     grace_until = COALESCE(?, grace_until),
		     metadata_json = ?,
		     last_event_at = COALESCE(?, last_event_at),
		     provider_customer_id = COALESCE(NULLIF(?, ''), provider_customer_id),
		     latest_invoice_id = COALESCE(NULLIF(?, ''), latest_invoice_id),
		     latest_charge_id = COALESCE(NULLIF(?, ''), latest_charge_id),
		     latest_payment_intent_id = COALESCE(NULLIF(?, ''), latest_payment_intent_id),
		     latest_order_id = COALESCE(NULLIF(?, ''), latest_order_id),
		     updated_at = ?
		 WHERE id = ? AND user_id = ? AND `+statusGuard,
		rec.Plan, rec.Status,
		rec.CurrentPeriodEnd, rec.GraceUntil,
		rec.MetadataJSON, rec.LastEventAt,
		rec.ProviderCustomerID, rec.LatestInvoiceID,
		rec.LatestChargeID, rec.LatestPaymentIntentID, rec.LatestOrderID,
		rec.Now, existingID, rec.UserID,
	)
	if err != nil {
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return errTerminalSubscriptionConflict
	}
	return nil
}

func upsertSubscriptionSQL() string {
	return `INSERT INTO subscriptions (
			id, user_id, provider, external_id, plan, status,
			current_period_end, grace_until, metadata_json,
			last_event_at, provider_customer_id, latest_invoice_id,
			latest_charge_id, latest_payment_intent_id, latest_order_id,
			created_at, updated_at
		)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(provider, external_id) DO UPDATE SET
		  plan = excluded.plan,
		  status = excluded.status,
		  current_period_end = COALESCE(excluded.current_period_end, subscriptions.current_period_end),
		  grace_until = COALESCE(excluded.grace_until, subscriptions.grace_until),
		  metadata_json = excluded.metadata_json,
		  last_event_at = COALESCE(excluded.last_event_at, subscriptions.last_event_at),
		  provider_customer_id = COALESCE(NULLIF(excluded.provider_customer_id, ''), subscriptions.provider_customer_id),
		  latest_invoice_id = COALESCE(NULLIF(excluded.latest_invoice_id, ''), subscriptions.latest_invoice_id),
		  latest_charge_id = COALESCE(NULLIF(excluded.latest_charge_id, ''), subscriptions.latest_charge_id),
		  latest_payment_intent_id = COALESCE(NULLIF(excluded.latest_payment_intent_id, ''), subscriptions.latest_payment_intent_id),
		  latest_order_id = COALESCE(NULLIF(excluded.latest_order_id, ''), subscriptions.latest_order_id),
		  updated_at = excluded.updated_at
		WHERE subscriptions.user_id = excluded.user_id
		  AND subscriptions.status NOT IN ('refunded', 'expired', 'disputed')
		  AND (subscriptions.last_event_at IS NULL OR (excluded.last_event_at IS NOT NULL AND excluded.last_event_at >= subscriptions.last_event_at))
		  AND (subscriptions.current_period_end IS NULL OR (excluded.current_period_end IS NOT NULL AND excluded.current_period_end >= subscriptions.current_period_end))`
}

func upsertSubscriptionTx(ctx context.Context, tx *storage.Tx, rec subscriptionUpsert) error {
	res, err := tx.Exec(ctx, upsertSubscriptionSQL(),
		rec.ID, rec.UserID, rec.Provider, rec.ExternalID, rec.Plan, rec.Status,
		rec.CurrentPeriodEnd, rec.GraceUntil, rec.MetadataJSON,
		rec.LastEventAt, nullIfEmpty(rec.ProviderCustomerID), nullIfEmpty(rec.LatestInvoiceID),
		nullIfEmpty(rec.LatestChargeID), nullIfEmpty(rec.LatestPaymentIntentID), nullIfEmpty(rec.LatestOrderID),
		rec.Now, rec.Now,
	)
	if err != nil {
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		existing, found, loadErr := loadSubscriptionByExternalTx(ctx, tx, rec.Provider, rec.ExternalID)
		if loadErr != nil {
			return loadErr
		}
		if found {
			if existing.UserID != rec.UserID {
				return ErrSubscriptionOwnershipMismatch
			}
			return errTerminalSubscriptionConflict
		}
		return ErrSubscriptionOwnershipMismatch
	}
	return nil
}

func selectSubscriptionByColumnSQL(column, forUpdateSuffix string) string {
	return fmt.Sprintf(
		`SELECT id, user_id, external_id, plan, status, current_period_end, grace_until,
		        last_event_at, updated_at,
		        COALESCE(provider_customer_id, ''), COALESCE(latest_invoice_id, ''),
		        COALESCE(latest_charge_id, ''), COALESCE(latest_payment_intent_id, ''),
		        COALESCE(latest_order_id, '')
		 FROM subscriptions
		 WHERE provider = ? AND %s = ?
		   AND status NOT IN ('refunded', 'expired')
		 ORDER BY id ASC%s`,
		column,
		forUpdateSuffix,
	)
}

func selectTerminalSubscriptionByColumnSQL(column, forUpdateSuffix string) string {
	return fmt.Sprintf(
		`SELECT id, user_id, external_id, plan, status, current_period_end, grace_until,
		        last_event_at, updated_at,
		        COALESCE(provider_customer_id, ''), COALESCE(latest_invoice_id, ''),
		        COALESCE(latest_charge_id, ''), COALESCE(latest_payment_intent_id, ''),
		        COALESCE(latest_order_id, '')
		 FROM subscriptions
		 WHERE provider = ? AND %s = ?
		   AND status IN ('refunded', 'expired')
		 ORDER BY id ASC%s`,
		column,
		forUpdateSuffix,
	)
}

func scanSubscriptionRow(scanner interface{ Scan(...any) error }) (*existingSubscription, error) {
	var (
		rec          existingSubscription
		periodEndStr sql.NullString
		graceStr     sql.NullString
		lastEventStr sql.NullString
		updatedAtStr sql.NullString
	)
	err := scanner.Scan(
		&rec.ID, &rec.UserID, &rec.ExternalID, &rec.Plan, &rec.Status,
		&periodEndStr, &graceStr, &lastEventStr, &updatedAtStr,
		&rec.ProviderCustomerID, &rec.LatestInvoiceID,
		&rec.LatestChargeID, &rec.LatestPaymentIntentID, &rec.LatestOrderID,
	)
	if err != nil {
		return nil, err
	}
	rec.CurrentPeriodEnd = parseNullTime(periodEndStr)
	rec.GraceUntil = parseNullTime(graceStr)
	rec.LastEventAt = parseNullTime(lastEventStr)
	rec.UpdatedAt = parseNullTime(updatedAtStr)
	return &rec, nil
}

func loadSubscriptionByExternalTx(ctx context.Context, tx *storage.Tx, provider, externalID string) (*existingSubscription, bool, error) {
	if strings.TrimSpace(externalID) == "" {
		return nil, false, nil
	}
	query := `SELECT id, user_id, external_id, plan, status, current_period_end, grace_until,
	                 last_event_at, updated_at,
	                 COALESCE(provider_customer_id, ''), COALESCE(latest_invoice_id, ''),
	                 COALESCE(latest_charge_id, ''), COALESCE(latest_payment_intent_id, ''),
	                 COALESCE(latest_order_id, '')
	          FROM subscriptions
	          WHERE provider = ? AND external_id = ?` + tx.ForUpdateSuffix()
	rec, err := scanSubscriptionRow(tx.QueryRow(ctx, query, provider, externalID))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return rec, true, nil
}

func querySubscriptionsByQueryTx(ctx context.Context, tx *storage.Tx, query, provider, value string) ([]*existingSubscription, error) {
	rows, err := tx.Query(ctx, query, provider, value)
	if err != nil {
		return nil, err
	}

	var matches []*existingSubscription
	for rows.Next() {
		rec, scanErr := scanSubscriptionRow(rows)
		if scanErr != nil {
			_ = rows.Close()
			return nil, scanErr
		}
		matches = append(matches, rec)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	return matches, nil
}

func collectSubscriptionUserIDsByColumnTx(ctx context.Context, tx *storage.Tx, provider, column, value string, seen map[string]struct{}) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return nil
	}
	query := fmt.Sprintf(
		`SELECT DISTINCT user_id FROM subscriptions WHERE provider = ? AND %s = ?`,
		column,
	)
	rows, err := tx.Query(ctx, query, provider, trimmed)
	if err != nil {
		return err
	}
	for rows.Next() {
		var uid string
		if scanErr := rows.Scan(&uid); scanErr != nil {
			_ = rows.Close()
			return scanErr
		}
		if uid = strings.TrimSpace(uid); uid != "" {
			seen[uid] = struct{}{}
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	return rows.Close()
}

// collectCandidateUserIDsForEventTx performs unlocked read-only discovery of
// every user_id that an event may touch so HandleWebhook can acquire row locks
// in the global companion-cloud order: users(id ASC) -> subscriptions(id ASC).
func collectCandidateUserIDsForEventTx(ctx context.Context, tx *storage.Tx, event *WebhookEvent, extraUserIDs []string) ([]string, error) {
	seen := make(map[string]struct{}, 4)
	if uid := strings.TrimSpace(event.UserID); uid != "" {
		seen[uid] = struct{}{}
	}
	for _, uid := range extraUserIDs {
		if uid = strings.TrimSpace(uid); uid != "" {
			seen[uid] = struct{}{}
		}
	}

	if subID := strings.TrimSpace(event.SubscriptionID); subID != "" {
		if err := collectSubscriptionUserIDsByColumnTx(ctx, tx, event.Provider, "external_id", subID, seen); err != nil {
			return nil, err
		}
	} else {
		if !event.IsStateTransition {
			if err := collectSubscriptionUserIDsByColumnTx(ctx, tx, event.Provider, "external_id", event.ExternalID, seen); err != nil {
				return nil, err
			}
		}
		linkageChecks := []struct {
			column string
			value  string
		}{
			{column: "latest_charge_id", value: event.ChargeID},
			{column: "latest_payment_intent_id", value: event.PaymentIntentID},
			{column: "latest_invoice_id", value: event.InvoiceID},
			{column: "latest_order_id", value: event.OrderID},
		}
		for _, check := range linkageChecks {
			if err := collectSubscriptionUserIDsByColumnTx(ctx, tx, event.Provider, check.column, check.value, seen); err != nil {
				return nil, err
			}
		}
		if canFallbackToCustomerID(event) {
			if err := collectSubscriptionUserIDsByColumnTx(ctx, tx, event.Provider, "provider_customer_id", event.CustomerID, seen); err != nil {
				return nil, err
			}
		}
	}

	if len(seen) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(seen))
	for uid := range seen {
		out = append(out, uid)
	}
	sort.Strings(out)
	return out, nil
}

// lockUsersOrderedTx locks the specified user rows in strictly ascending id
// order (matching companion-cloud's global users -> child-table lock DAG).
func lockUsersOrderedTx(ctx context.Context, tx *storage.Tx, userIDs []string) (map[string]bool, error) {
	locked := make(map[string]bool, len(userIDs))
	if len(userIDs) == 0 {
		return locked, nil
	}
	sorted := make([]string, 0, len(userIDs))
	seen := make(map[string]struct{}, len(userIDs))
	for _, uid := range userIDs {
		uid = strings.TrimSpace(uid)
		if uid == "" {
			continue
		}
		if _, dup := seen[uid]; dup {
			continue
		}
		seen[uid] = struct{}{}
		sorted = append(sorted, uid)
	}
	if len(sorted) == 0 {
		return locked, nil
	}
	sort.Strings(sorted)

	placeholders := make([]string, len(sorted))
	args := make([]any, len(sorted))
	for i, uid := range sorted {
		placeholders[i] = "?"
		args[i] = uid
	}
	query := `SELECT id FROM users WHERE id IN (` + strings.Join(placeholders, ", ") + `) ORDER BY id ASC` + tx.ForUpdateSuffix()
	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id string
		if scanErr := rows.Scan(&id); scanErr != nil {
			_ = rows.Close()
			return nil, scanErr
		}
		locked[id] = true
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	return locked, nil
}

func loadUniqueSubscriptionByColumnTx(ctx context.Context, tx *storage.Tx, provider, column, value string) (*existingSubscription, bool, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return nil, false, nil
	}
	// Lock all non-terminal candidate rows deterministically by immutable primary
	// key (ORDER BY id ASC FOR UPDATE) so concurrent updates to mutable columns
	// such as updated_at can never invert row-lock acquisition order.
	nonTerminal, err := querySubscriptionsByQueryTx(ctx, tx, selectSubscriptionByColumnSQL(column, tx.ForUpdateSuffix()), provider, trimmed)
	if err != nil {
		return nil, false, err
	}
	if len(nonTerminal) == 1 {
		return nonTerminal[0], true, nil
	}
	if len(nonTerminal) > 1 {
		return nil, false, ErrAmbiguousWebhookTarget
	}

	// Only fall back to terminal rows when 0 non-terminal subscriptions match,
	// so idempotent/late events for already-terminal rows resolve cleanly.
	terminal, err := querySubscriptionsByQueryTx(ctx, tx, selectTerminalSubscriptionByColumnSQL(column, tx.ForUpdateSuffix()), provider, trimmed)
	if err != nil {
		return nil, false, err
	}
	if len(terminal) == 0 {
		return nil, false, nil
	}
	if len(terminal) == 1 {
		return terminal[0], true, nil
	}
	return nil, false, ErrAmbiguousWebhookTarget
}

func canFallbackToCustomerID(event *WebhookEvent) bool {
	if strings.TrimSpace(event.CustomerID) == "" {
		return false
	}
	// When an event carries an explicit order_id (e.g. LemonSqueezy
	// order_refunded, dispute_created, dispute_resolved), latest_order_id is
	// authoritative and must not fall back to provider_customer_id on mismatch.
	if strings.TrimSpace(event.OrderID) != "" {
		return false
	}
	evLower := strings.ToLower(strings.TrimSpace(event.EventType))
	// Paddle transaction.refunded and adjustment.created/updated without
	// subscription_id represent one-off or transaction-scoped refunds unless
	// their transaction ID directly matches latest_charge_id.
	if event.Provider == "paddle" {
		switch evLower {
		case "transaction.refunded", "adjustment.created", "adjustment.updated":
			return false
		}
	}
	// Refuse customer fallback when an explicit charge/transaction ID failed to
	// match latest_charge_id, except for Stripe charge.refunded where a
	// customer-only fallback is still used for subscriptions without stored
	// invoice/charge linkage (guarded by hasConflictingCustomerFallbackLinkage).
	if strings.TrimSpace(event.ChargeID) != "" && !(event.Provider == "stripe" && evLower == "charge.refunded") {
		return false
	}
	return true
}

func hasConflictingCustomerFallbackLinkage(event *WebhookEvent, sub *existingSubscription) bool {
	if sub == nil {
		return false
	}
	if orderID := strings.TrimSpace(event.OrderID); orderID != "" && sub.LatestOrderID != "" && sub.LatestOrderID != orderID {
		return true
	}
	if invoiceID := strings.TrimSpace(event.InvoiceID); invoiceID != "" && sub.LatestInvoiceID != "" && sub.LatestInvoiceID != invoiceID {
		return true
	}
	if piID := strings.TrimSpace(event.PaymentIntentID); piID != "" && sub.LatestPaymentIntentID != "" && sub.LatestPaymentIntentID != piID {
		return true
	}
	if chargeID := strings.TrimSpace(event.ChargeID); chargeID != "" && sub.LatestChargeID != "" && sub.LatestChargeID != chargeID {
		return true
	}
	// Stripe subscription charges carry an invoice ID whereas one-off charges
	// do not. Refuse customer-only fallback for a non-invoice charge.refunded
	// or charge.dispute.created when the matched subscription has explicit
	// invoice linkage.
	evLower := strings.ToLower(strings.TrimSpace(event.EventType))
	if event.Provider == "stripe" &&
		(evLower == "charge.refunded" || evLower == "charge.dispute.created") &&
		strings.TrimSpace(event.InvoiceID) == "" &&
		sub.LatestInvoiceID != "" {
		return true
	}
	return false
}

func resolveSubscriptionForEventTx(ctx context.Context, tx *storage.Tx, event *WebhookEvent) (*existingSubscription, bool, error) {
	// 1. Explicit subscription ID is authoritative and must never cross-match another subscription.
	if strings.TrimSpace(event.SubscriptionID) != "" {
		return loadSubscriptionByExternalTx(ctx, tx, event.Provider, event.SubscriptionID)
	}

	// 2. Non-transition events (such as checkout sessions without a subscription ID)
	//    can match their own external_id directly.
	if !event.IsStateTransition && strings.TrimSpace(event.ExternalID) != "" {
		sub, found, err := loadSubscriptionByExternalTx(ctx, tx, event.Provider, event.ExternalID)
		if err != nil || found {
			return sub, found, err
		}
	}

	// 3. Explicit payment/order/invoice/charge linkage (never user_id fallback).
	linkageChecks := []struct {
		column string
		value  string
	}{
		{column: "latest_charge_id", value: event.ChargeID},
		{column: "latest_payment_intent_id", value: event.PaymentIntentID},
		{column: "latest_invoice_id", value: event.InvoiceID},
		{column: "latest_order_id", value: event.OrderID},
	}
	for _, check := range linkageChecks {
		if strings.TrimSpace(check.value) == "" {
			continue
		}
		sub, found, err := loadUniqueSubscriptionByColumnTx(ctx, tx, event.Provider, check.column, check.value)
		if err != nil {
			return nil, false, err
		}
		if found {
			return sub, true, nil
		}
	}

	// 4. Customer fallback only when no authoritative order/one-off linkage
	//    precludes it and the matched subscription has no conflicting linkage.
	if canFallbackToCustomerID(event) {
		sub, found, err := loadUniqueSubscriptionByColumnTx(ctx, tx, event.Provider, "provider_customer_id", event.CustomerID)
		if err != nil {
			return nil, false, err
		}
		if found && !hasConflictingCustomerFallbackLinkage(event, sub) {
			return sub, true, nil
		}
	}
	return nil, false, nil
}

func loadTombstoneTx(ctx context.Context, tx *storage.Tx, provider, externalID string) (*revocationTombstone, bool, error) {
	if strings.TrimSpace(externalID) == "" {
		return nil, false, nil
	}
	var (
		tomb       revocationTombstone
		eventAtStr string
	)
	query := `SELECT provider, external_id, status, event_id, event_at
	          FROM billing_revocation_tombstones
	          WHERE provider = ? AND external_id = ?` + tx.ForUpdateSuffix()
	err := tx.QueryRow(ctx, query, provider, externalID).Scan(
		&tomb.Provider, &tomb.ExternalID, &tomb.Status, &tomb.EventID, &eventAtStr,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, false, nil
		}
		return nil, false, err
	}
	if ts := parseTimestampPtr(eventAtStr); ts != nil {
		tomb.EventAt = *ts
	}
	return &tomb, true, nil
}

func deleteTombstoneTx(ctx context.Context, tx *storage.Tx, provider, externalID string) error {
	_, err := tx.Exec(ctx,
		`DELETE FROM billing_revocation_tombstones WHERE provider = ? AND external_id = ?`,
		provider, externalID,
	)
	return err
}

func (s *Service) recordRevocationTombstone(ctx context.Context, tomb revocationTombstone, nowStr string) error {
	_, err := s.db.Exec(ctx,
		`INSERT INTO billing_revocation_tombstones (provider, external_id, status, event_id, event_at, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(provider, external_id) DO UPDATE SET
		   status = CASE
		     WHEN billing_revocation_tombstones.status IN ('refunded', 'expired') THEN billing_revocation_tombstones.status
		     ELSE excluded.status
		   END,
		   event_id = excluded.event_id,
		   event_at = CASE
		     WHEN excluded.event_at > billing_revocation_tombstones.event_at THEN excluded.event_at
		     ELSE billing_revocation_tombstones.event_at
		   END`,
		tomb.Provider, tomb.ExternalID, tomb.Status, tomb.EventID,
		formatSQLTimestamp(tomb.EventAt), nowStr,
	)
	return err
}

func isTerminalSubscriptionStatus(status string) bool {
	return status == "refunded" || status == "expired"
}

func isDowngradeSubscriptionStatus(status string) bool {
	return status == "canceled" || status == "cancelled" || status == "paused" || status == "past_due"
}

func isTombstoneStatus(status string) bool {
	return status == "canceled" || status == "expired" || status == "refunded" || status == "disputed"
}

func isImmediateRevocationStatus(status string) bool {
	return status == "refunded" || status == "expired"
}

func nullIfEmpty(s string) any {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return nil
	}
	return trimmed
}

func maxEventTime(existing *time.Time, candidate time.Time) time.Time {
	utc := candidate.UTC()
	if existing != nil && existing.After(utc) {
		return existing.UTC()
	}
	return utc
}

func billingPlanRank(plan string) int {
	switch plan {
	case config.PlanSelfHosted:
		return 3
	case config.PlanCompanionPro:
		return 2
	case config.PlanCompanionSync:
		return 1
	default:
		return 0
	}
}

func isBoundedSubscriptionPeriod(periodEnd, now time.Time, updatedAt *time.Time) bool {
	if periodEnd.After(now.Add(config.MaxSubscriptionPeriodHorizon)) {
		return false
	}
	if updatedAt != nil && periodEnd.After(updatedAt.Add(config.MaxSubscriptionPeriodHorizon)) {
		return false
	}
	return true
}

func clampBillingGrace(rawGrace, now time.Time, periodEnd, updatedAt *time.Time, maxGrace time.Duration) time.Time {
	capped := rawGrace.UTC()
	if periodEnd != nil {
		bound := periodEnd.Add(maxGrace)
		if capped.After(bound) {
			capped = bound
		}
		return capped
	}
	if updatedAt != nil {
		bound := updatedAt.Add(maxGrace)
		if capped.After(bound) {
			capped = bound
		}
	}
	if nowBound := now.Add(maxGrace); capped.After(nowBound) {
		capped = nowBound
	}
	return capped
}

func evaluateEffectiveSubscriptionState(plan, status string, periodEnd, graceUntil, updatedAt *time.Time, now time.Time, maxGrace time.Duration) (effectivePlan, effectiveStatus string) {
	if !config.IsValidPlan(plan) || plan == config.PlanFree {
		if status == "paused" || status == "disputed" || status == "refunded" || status == "expired" {
			return config.PlanFree, status
		}
		return config.PlanFree, "expired"
	}
	if periodEnd != nil && !isBoundedSubscriptionPeriod(*periodEnd, now, updatedAt) {
		return config.PlanFree, "expired"
	}

	switch status {
	case "active", "trialing":
		if periodEnd != nil {
			if periodEnd.After(now) {
				return plan, status
			}
			graceEnd := periodEnd.Add(maxGrace)
			if graceUntil != nil {
				graceEnd = clampBillingGrace(*graceUntil, now, periodEnd, updatedAt, maxGrace)
			}
			if graceEnd.After(now) {
				return plan, status
			}
			return config.PlanFree, "expired"
		}
		if graceUntil != nil {
			graceEnd := clampBillingGrace(*graceUntil, now, nil, updatedAt, maxGrace)
			if graceEnd.After(now) {
				return plan, status
			}
		}
		return config.PlanFree, "expired"
	case "past_due":
		if periodEnd != nil && periodEnd.After(now) {
			return plan, status
		}
		if graceUntil != nil {
			graceEnd := clampBillingGrace(*graceUntil, now, periodEnd, updatedAt, maxGrace)
			if graceEnd.After(now) {
				return plan, status
			}
		}
		return config.PlanFree, "expired"
	case "canceled", "cancelled":
		if periodEnd != nil && periodEnd.After(now) {
			return plan, status
		}
		if periodEnd == nil && graceUntil != nil {
			graceEnd := clampBillingGrace(*graceUntil, now, nil, updatedAt, maxGrace)
			if graceEnd.After(now) {
				return plan, status
			}
		}
		return config.PlanFree, "expired"
	case "paused", "disputed", "refunded", "expired":
		return config.PlanFree, status
	default:
		return config.PlanFree, "expired"
	}
}

func syncUserPlanTx(ctx context.Context, tx *storage.Tx, userID string, now time.Time, maxGrace time.Duration) error {
	rows, err := tx.Query(ctx,
		`SELECT plan, status, current_period_end, grace_until, updated_at
		 FROM subscriptions
		 WHERE user_id = ?
		 ORDER BY id ASC`,
		userID,
	)
	if err != nil {
		return err
	}

	bestPlan := config.PlanFree
	for rows.Next() {
		var (
			plan         string
			status       string
			periodEndStr sql.NullString
			graceStr     sql.NullString
			updatedAtStr sql.NullString
		)
		if scanErr := rows.Scan(&plan, &status, &periodEndStr, &graceStr, &updatedAtStr); scanErr != nil {
			_ = rows.Close()
			return scanErr
		}
		effPlan, _ := evaluateEffectiveSubscriptionState(
			plan,
			status,
			parseNullTime(periodEndStr),
			parseNullTime(graceStr),
			parseNullTime(updatedAtStr),
			now,
			maxGrace,
		)
		if billingPlanRank(effPlan) > billingPlanRank(bestPlan) {
			bestPlan = effPlan
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}

	_, err = tx.Exec(ctx,
		`UPDATE users SET plan = ?, updated_at = ? WHERE id = ?`,
		bestPlan, formatSQLTimestamp(now), userID,
	)
	return err
}
