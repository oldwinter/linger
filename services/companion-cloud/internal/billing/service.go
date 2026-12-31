package billing

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/httpx"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

// WebhookResult reports whether a verified webhook event was newly applied or
// skipped by the billing_events idempotency ledger.
type WebhookResult struct {
	Provider  string        `json:"provider"`
	EventID   string        `json:"event_id"`
	Processed bool          `json:"processed"`
	Duplicate bool          `json:"duplicate"`
	Ignored   bool          `json:"ignored,omitempty"`
	Event     *WebhookEvent `json:"event,omitempty"`
}

// Service coordinates pluggable billing providers, redemption codes, and
// idempotent webhook processing.
type Service struct {
	db                 *storage.DB
	cfg                config.Config
	providers          map[string]Provider
	redeem             *RedeemCodeProvider
	entitlementIssuer  func(ctx context.Context, userID string) (string, error)
	now                func() time.Time
	beforeInsertTxHook func(ctx context.Context, tx *storage.Tx, event *WebhookEvent) error
}

// NewService constructs a billing Service pre-registered with all built-in
// providers (self_hosted, redeem_code, lemon_squeezy, paddle, stripe).
func NewService(db *storage.DB, cfg config.Config) *Service {
	redeem := NewRedeemCodeProvider(db, cfg.GracePeriod)
	svc := &Service{
		db:        db,
		cfg:       cfg,
		providers: map[string]Provider{},
		redeem:    redeem,
		now:       func() time.Time { return time.Now().UTC() },
	}
	svc.RegisterProvider(NewSelfHostedProvider())
	svc.RegisterProvider(redeem)
	svc.RegisterProvider(NewLemonSqueezyProvider(cfg.Billing, cfg.GracePeriod))
	svc.RegisterProvider(NewPaddleProvider(cfg.Billing, cfg.GracePeriod))
	svc.RegisterProvider(NewStripeProvider(cfg.Billing, cfg.GracePeriod))
	return svc
}

// RegisterProvider installs or replaces a billing Provider by Name().
func (s *Service) RegisterProvider(p Provider) {
	if p != nil {
		s.providers[p.Name()] = p
	}
}

// Provider looks up a registered billing Provider by name.
func (s *Service) Provider(name string) (Provider, bool) {
	p, ok := s.providers[strings.ToLower(strings.TrimSpace(name))]
	return p, ok
}

// RedeemProvider exposes the built-in RedeemCodeProvider for CLI batch generation.
func (s *Service) RedeemProvider() *RedeemCodeProvider {
	return s.redeem
}

// SetEntitlementIssuer registers a callback that mints a fresh signed LGRENT1
// token after successful redemption so clients receive it in one round trip.
func (s *Service) SetEntitlementIssuer(fn func(ctx context.Context, userID string) (string, error)) {
	s.entitlementIssuer = fn
}

// SetClock overrides the wall clock across the billing service and providers.
func (s *Service) SetClock(fn func() time.Time) {
	if fn == nil {
		return
	}
	s.now = fn
	s.redeem.SetClock(fn)
	if p, ok := s.providers["lemon_squeezy"].(*LemonSqueezyProvider); ok {
		p.SetClock(fn)
	}
	if p, ok := s.providers["paddle"].(*PaddleProvider); ok {
		p.SetClock(fn)
	}
	if p, ok := s.providers["stripe"].(*StripeProvider); ok {
		p.SetClock(fn)
	}
}

// CreateCheckout creates a checkout session via the selected or default provider.
func (s *Service) CreateCheckout(ctx context.Context, req CheckoutRequest) (*CheckoutSession, error) {
	providerName := strings.TrimSpace(req.Provider)
	if providerName == "" {
		providerName = s.cfg.Billing.DefaultProvider
	}
	p, ok := s.Provider(providerName)
	if !ok {
		return nil, ErrProviderNotFound
	}
	return p.CreateCheckoutSession(ctx, req)
}

// Redeem redeems a prepaid code for userID via the built-in redeem_code provider.
func (s *Service) Redeem(ctx context.Context, userID, code string) (*RedeemResult, error) {
	if s.cfg.Mode == config.ModeSelfHosted {
		return s.providers["self_hosted"].RedeemCode(ctx, RedeemRequest{UserID: userID, Code: code})
	}
	return s.redeem.RedeemCode(ctx, RedeemRequest{UserID: userID, Code: code})
}

func hasExplicitCatalogItemID(metadata map[string]string) bool {
	if len(metadata) == 0 {
		return false
	}
	return strings.TrimSpace(metadata["price_id"]) != "" || strings.TrimSpace(metadata["variant_id"]) != ""
}

type errMissingUserLock struct {
	userID string
}

func (e *errMissingUserLock) Error() string {
	return "billing webhook requires user row lock retry"
}

// HandleWebhook verifies signature, enforces idempotency via billing_events,
// and projects the subscription state update atomically.
func (s *Service) HandleWebhook(ctx context.Context, providerName string, headers http.Header, body []byte) (*WebhookResult, error) {
	p, ok := s.Provider(providerName)
	if !ok {
		return nil, ErrProviderNotFound
	}
	event, err := p.ParseAndVerifyWebhook(ctx, headers, body)
	if err != nil {
		return nil, err
	}

	payloadSum := sha256.Sum256(body)
	payloadHash := hex.EncodeToString(payloadSum[:])
	now := s.now().UTC()
	nowStr := formatSQLTimestamp(now)
	maxGrace := config.EffectiveGracePeriod(s.cfg.GracePeriod)
	eventAt := now
	if event.EventTime != nil {
		eventAt = event.EventTime.UTC()
	}

	var (
		duplicate        bool
		ignored          = event.Ignored
		pendingTombstone *revocationTombstone
		extraUserIDs     []string
	)
	const maxUserLockRetries = 8
	for lockRetry := 0; lockRetry < maxUserLockRetries; lockRetry++ {
		duplicate = false
		ignored = event.Ignored
		pendingTombstone = nil

		err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
			eventRowID, err := randomHexID("evt_")
			if err != nil {
				return err
			}
			inserted, err := insertBillingEventIfAbsentTx(
				ctx, tx, eventRowID, event.Provider, event.EventID, event.EventType, payloadHash, nowStr,
			)
			if err != nil {
				return err
			}
			if !inserted {
				duplicate = true
				return nil
			}

			if event.Ignored {
				ignored = true
				return nil
			}

			candidateUsers, err := collectCandidateUserIDsForEventTx(ctx, tx, event, extraUserIDs)
			if err != nil {
				return err
			}
			lockedUsers, err := lockUsersOrderedTx(ctx, tx, candidateUsers)
			if err != nil {
				return err
			}

			existing, foundExisting, err := resolveSubscriptionForEventTx(ctx, tx, event)
			if err != nil {
				return err
			}

			for attempt := 0; attempt < 2; attempt++ {
				userID := strings.TrimSpace(event.UserID)
				if foundExisting {
					if userID != "" && existing.UserID != userID {
						return ErrSubscriptionOwnershipMismatch
					}
					userID = existing.UserID
					if !lockedUsers[userID] {
						return &errMissingUserLock{userID: userID}
					}
				}

				// Never silently swallow unresolved state-transition or refund/dispute
				// events into billing_events: return a retryable error without committing
				// billing_events, and record a tombstone for explicit subscription
				// revocations so a late-arriving creation event cannot activate it.
				if !foundExisting && (event.IsStateTransition || event.Status == "refunded" || event.Status == "disputed") {
					if event.Status == "active" && !event.DisputeWon {
						// E.g. LemonSqueezy subscription_payment_success for a free/unknown user
						// without an existing subscription fails closed without creating a row.
						if event.Plan == "" || event.CurrentPeriodEnd == nil {
							if strings.TrimSpace(event.SubscriptionID) != "" {
								return ErrUnresolvedWebhookTarget
							}
							ignored = true
							event.Ignored = true
							return nil
						}
					} else {
						if strings.TrimSpace(event.SubscriptionID) != "" && isTombstoneStatus(event.Status) {
							pendingTombstone = &revocationTombstone{
								Provider:   event.Provider,
								ExternalID: strings.TrimSpace(event.SubscriptionID),
								Status:     event.Status,
								EventID:    event.EventID,
								EventAt:    eventAt,
							}
						}
						return ErrUnresolvedWebhookTarget
					}
				}

				if userID == "" {
					if isImmediateRevocationStatus(event.Status) || event.Status == "disputed" {
						return ErrUnresolvedWebhookTarget
					}
					ignored = true
					event.Ignored = true
					return nil
				}

				metaBytes, _ := json.Marshal(event.Metadata)
				if len(metaBytes) == 0 || string(metaBytes) == "null" {
					metaBytes = []byte("{}")
				}

				if foundExisting {
					// If this is a retry of a previously tombstoned pre-activation
					// revocation after the creation event materialized the row in
					// revoked state, confirm idempotently and clear the tombstone.
					if tomb, hasTomb, tombErr := loadTombstoneTx(ctx, tx, event.Provider, existing.ExternalID); tombErr != nil {
						return tombErr
					} else if hasTomb {
						if tomb.EventID == event.EventID {
							if err := deleteTombstoneTx(ctx, tx, event.Provider, existing.ExternalID); err != nil {
								return err
							}
							nextEventAt := formatSQLTimestamp(maxEventTime(existing.LastEventAt, eventAt))
							if _, err := tx.Exec(ctx,
								`UPDATE subscriptions
							 SET metadata_json = ?,
							     last_event_at = ?,
							     provider_customer_id = COALESCE(NULLIF(?, ''), provider_customer_id),
							     latest_invoice_id = COALESCE(NULLIF(?, ''), latest_invoice_id),
							     latest_charge_id = COALESCE(NULLIF(?, ''), latest_charge_id),
							     latest_payment_intent_id = COALESCE(NULLIF(?, ''), latest_payment_intent_id),
							     latest_order_id = COALESCE(NULLIF(?, ''), latest_order_id),
							     updated_at = ?
							 WHERE id = ? AND user_id = ?`,
								string(metaBytes), nextEventAt,
								event.CustomerID, event.InvoiceID, event.ChargeID, event.PaymentIntentID, event.OrderID,
								nowStr, existing.ID, userID,
							); err != nil {
								return err
							}
							return syncUserPlanTx(ctx, tx, userID, now, maxGrace)
						}
						if event.Status == "active" || event.Status == "past_due" {
							ignored = true
							event.Ignored = true
							return nil
						}
					}

					// Sticky terminal states: refunded and expired rows can never be
					// resurrected by subsequent active/past_due/canceled/paused events.
					if isTerminalSubscriptionStatus(existing.Status) {
						ignored = true
						event.Ignored = true
						return nil
					}

					// Disputed rows can only be resolved to refunded (dispute lost) or
					// restored to active by an explicit won dispute_resolved event.
					if existing.Status == "disputed" && event.Status != "refunded" && !(event.Status == "active" && event.DisputeWon) {
						ignored = true
						event.Ignored = true
						return nil
					}

					// Reject stale/out-of-order events whose provider timestamp is older
					// than the last applied event on this subscription. Fall back to
					// updated_at for legacy rows created before last_event_at existed.
					// Always allow fail-closed refund/dispute revocations through.
					lastEventAt := existing.LastEventAt
					if lastEventAt == nil {
						lastEventAt = existing.UpdatedAt
					}
					if lastEventAt != nil && event.EventTime != nil {
						if event.EventTime.Before(*lastEventAt) {
							if event.Status != "refunded" && event.Status != "disputed" {
								ignored = true
								event.Ignored = true
								return nil
							}
						} else if event.Status == "active" &&
							isDowngradeSubscriptionStatus(existing.Status) &&
							!event.EventTime.After(*lastEventAt) {
							// Fail closed on same-timestamp reactivation of any
							// non-active downgrade state (canceled, paused, past_due)
							// so out-of-order active updates sharing a provider
							// timestamp never resurrect or extend it.
							ignored = true
							event.Ignored = true
							return nil
						}
					}
				}

				switch event.Status {
				case "active":
					targetExternalID := event.ExternalID
					if foundExisting {
						targetExternalID = existing.ExternalID
					} else if strings.TrimSpace(event.SubscriptionID) != "" {
						targetExternalID = strings.TrimSpace(event.SubscriptionID)
					}

					// Check for a pre-activation revocation tombstone before creating a
					// new subscription row so out-of-order creation never resurrects it.
					if !foundExisting {
						tomb, hasTomb, tombErr := loadTombstoneTx(ctx, tx, event.Provider, targetExternalID)
						if tombErr != nil {
							return tombErr
						}
						if hasTomb {
							subID, err := randomHexID("sub_")
							if err != nil {
								return err
							}
							tombAt := tomb.EventAt
							if tombAt.IsZero() {
								tombAt = now
							}
							inserted, err := insertSubscriptionIfAbsentTx(ctx, tx, subscriptionUpsert{
								ID:                    subID,
								UserID:                userID,
								Provider:              event.Provider,
								ExternalID:            targetExternalID,
								Plan:                  config.PlanFree,
								Status:                tomb.Status,
								CurrentPeriodEnd:      nil,
								GraceUntil:            nil,
								MetadataJSON:          string(metaBytes),
								LastEventAt:           formatSQLTimestamp(tombAt),
								ProviderCustomerID:    event.CustomerID,
								LatestInvoiceID:       event.InvoiceID,
								LatestChargeID:        event.ChargeID,
								LatestPaymentIntentID: event.PaymentIntentID,
								LatestOrderID:         event.OrderID,
								Now:                   nowStr,
							})
							if err != nil {
								return err
							}
							if !inserted {
								if attempt == 0 {
									existing, foundExisting, err = loadSubscriptionByExternalTx(ctx, tx, event.Provider, targetExternalID)
									if err != nil {
										return err
									}
									if foundExisting {
										continue
									}
								}
								return ErrSubscriptionOwnershipMismatch
							}
							ignored = true
							event.Ignored = true
							event.Status = tomb.Status
							return syncUserPlanTx(ctx, tx, userID, now, maxGrace)
						}
					}

					effectivePlan := event.Plan
					if effectivePlan != "" && !isPaidCloudPlan(effectivePlan) {
						ignored = true
						event.Ignored = true
						event.Status = "ignored"
						return nil
					}
					if effectivePlan == "" {
						if hasExplicitCatalogItemID(event.Metadata) {
							ignored = true
							event.Ignored = true
							event.Status = "ignored"
							return nil
						}
						if foundExisting && isPaidCloudPlan(existing.Plan) {
							effectivePlan = existing.Plan
						} else {
							ignored = true
							event.Ignored = true
							event.Status = "ignored"
							return nil
						}
					}

					effectivePeriodEnd := event.CurrentPeriodEnd
					if effectivePeriodEnd != nil {
						if effectivePeriodEnd.After(now.Add(config.MaxSubscriptionPeriodHorizon)) {
							return fmt.Errorf("%w: current_period_end exceeds maximum subscription horizon", ErrInvalidWebhookPayload)
						}
						if foundExisting && existing.CurrentPeriodEnd != nil && effectivePeriodEnd.Before(*existing.CurrentPeriodEnd) {
							// Require monotonic current_period_end on active updates.
							ignored = true
							event.Ignored = true
							return nil
						}
					} else if foundExisting {
						effectivePeriodEnd = existing.CurrentPeriodEnd
						if effectivePeriodEnd != nil && effectivePeriodEnd.After(now.Add(config.MaxSubscriptionPeriodHorizon)) {
							return fmt.Errorf("%w: current_period_end exceeds maximum subscription horizon", ErrInvalidWebhookPayload)
						}
					}
					if effectivePeriodEnd == nil {
						// Never persist an unbounded active cloud subscription.
						ignored = true
						event.Ignored = true
						event.Status = "ignored"
						return nil
					}

					// A won dispute can only restore access if the paid period is still active.
					if event.DisputeWon && !effectivePeriodEnd.After(now) {
						nextEventAt := formatSQLTimestamp(maxEventTime(existing.LastEventAt, eventAt))
						if _, err := tx.Exec(ctx,
							`UPDATE subscriptions
						 SET plan = ?, status = 'expired', current_period_end = NULL, grace_until = NULL,
						     metadata_json = ?, last_event_at = ?, updated_at = ?
						 WHERE id = ? AND user_id = ?`,
							config.PlanFree, string(metaBytes), nextEventAt, nowStr, existing.ID, userID,
						); err != nil {
							return err
						}
						event.Status = "expired"
						return syncUserPlanTx(ctx, tx, userID, now, maxGrace)
					}

					maxGraceBound := effectivePeriodEnd.Add(maxGrace)
					effectiveGrace := event.GraceUntil
					if effectiveGrace == nil || effectiveGrace.After(maxGraceBound) {
						g := maxGraceBound
						effectiveGrace = &g
					}

					var existingLastEventAt *time.Time
					if foundExisting {
						existingLastEventAt = existing.LastEventAt
					}
					nextEventAt := formatSQLTimestamp(maxEventTime(existingLastEventAt, eventAt))
					upsertRec := subscriptionUpsert{
						UserID:                userID,
						Provider:              event.Provider,
						ExternalID:            targetExternalID,
						Plan:                  effectivePlan,
						Status:                "active",
						CurrentPeriodEnd:      formatSQLTimestamp(*effectivePeriodEnd),
						GraceUntil:            formatSQLTimestamp(*effectiveGrace),
						MetadataJSON:          string(metaBytes),
						LastEventAt:           nextEventAt,
						ProviderCustomerID:    event.CustomerID,
						LatestInvoiceID:       event.InvoiceID,
						LatestChargeID:        event.ChargeID,
						LatestPaymentIntentID: event.PaymentIntentID,
						LatestOrderID:         event.OrderID,
						Now:                   nowStr,
					}
					if !foundExisting {
						subID, err := randomHexID("sub_")
						if err != nil {
							return err
						}
						upsertRec.ID = subID
						if s.beforeInsertTxHook != nil && attempt == 0 {
							if hookErr := s.beforeInsertTxHook(ctx, tx, event); hookErr != nil {
								return hookErr
							}
						}
						inserted, err := insertSubscriptionIfAbsentTx(ctx, tx, upsertRec)
						if err != nil {
							return err
						}
						if !inserted {
							if attempt == 0 {
								existing, foundExisting, err = loadSubscriptionByExternalTx(ctx, tx, event.Provider, targetExternalID)
								if err != nil {
									return err
								}
								if foundExisting {
									continue
								}
							}
							return ErrSubscriptionOwnershipMismatch
						}
					} else {
						if err := updateActiveSubscriptionTx(ctx, tx, existing.ID, upsertRec, event.DisputeWon); err != nil {
							if errors.Is(err, errTerminalSubscriptionConflict) {
								ignored = true
								event.Ignored = true
								return nil
							}
							return err
						}
					}
					event.Plan = effectivePlan
					event.CurrentPeriodEnd = effectivePeriodEnd
					event.GraceUntil = effectiveGrace
					return syncUserPlanTx(ctx, tx, userID, now, maxGrace)

				case "past_due", "canceled":
					if !foundExisting {
						// Non-activating creation events (e.g. subscription.created with
						// canceled/past_due) must never create a paid subscription.
						ignored = true
						event.Ignored = true
						return nil
					}
					if event.CurrentPeriodEnd != nil && event.CurrentPeriodEnd.After(now.Add(config.MaxSubscriptionPeriodHorizon)) {
						return fmt.Errorf("%w: current_period_end exceeds maximum subscription horizon", ErrInvalidWebhookPayload)
					}

					var (
						effectivePlan      string
						effectivePeriodEnd *time.Time
						effectiveGrace     *time.Time
					)
					if existing.Status == "paused" {
						// A paused subscription has no active entitlement; canceling or
						// failing payment while paused must never resurrect paid access
						// via a pre-pause plan, current_period_end, or grace window.
						// Only an explicit active resume event may restore paid access.
						effectivePlan = config.PlanFree
					} else {
						// Always preserve existing.Plan on non-active events; never allow a
						// payment failure or cancellation webhook to upgrade the plan tier.
						effectivePlan = existing.Plan
						effectivePeriodEnd = existing.CurrentPeriodEnd
						if event.CurrentPeriodEnd != nil && effectivePeriodEnd != nil && event.CurrentPeriodEnd.Before(*effectivePeriodEnd) {
							effectivePeriodEnd = event.CurrentPeriodEnd
						}

						if event.Status == "canceled" {
							if effectivePeriodEnd != nil {
								g := *effectivePeriodEnd
								effectiveGrace = &g
							}
						} else {
							// Never adopt event.GraceUntil from incoming past_due webhooks
							// (which derives from a failed renewal's future period) and never
							// anchor past_due grace to now. Anchor strictly to effectivePeriodEnd
							// and never extend an existing grace deadline.
							if effectivePeriodEnd != nil {
								g := effectivePeriodEnd.Add(maxGrace)
								if existing.GraceUntil != nil && existing.GraceUntil.Before(g) {
									g = existing.GraceUntil.UTC()
								}
								effectiveGrace = &g
							} else if existing.GraceUntil != nil {
								g := existing.GraceUntil.UTC()
								if existing.UpdatedAt != nil {
									if bound := existing.UpdatedAt.Add(maxGrace); g.After(bound) {
										g = bound
									}
								}
								if nowBound := now.Add(maxGrace); g.After(nowBound) {
									g = nowBound
								}
								effectiveGrace = &g
							}
						}
					}

					var periodEndVal, graceUntilVal any
					if effectivePeriodEnd != nil {
						periodEndVal = formatSQLTimestamp(*effectivePeriodEnd)
					}
					if effectiveGrace != nil {
						graceUntilVal = formatSQLTimestamp(*effectiveGrace)
					}
					nextEventAt := formatSQLTimestamp(maxEventTime(existing.LastEventAt, eventAt))
					if _, err := tx.Exec(ctx,
						`UPDATE subscriptions
					 SET plan = ?, status = ?, current_period_end = ?, grace_until = ?, metadata_json = ?,
					     last_event_at = ?,
					     provider_customer_id = COALESCE(NULLIF(?, ''), provider_customer_id),
					     latest_invoice_id = COALESCE(NULLIF(?, ''), latest_invoice_id),
					     latest_charge_id = COALESCE(NULLIF(?, ''), latest_charge_id),
					     latest_payment_intent_id = COALESCE(NULLIF(?, ''), latest_payment_intent_id),
					     latest_order_id = COALESCE(NULLIF(?, ''), latest_order_id),
					     updated_at = ?
					 WHERE id = ? AND user_id = ?`,
						effectivePlan, event.Status, periodEndVal, graceUntilVal, string(metaBytes),
						nextEventAt,
						event.CustomerID, event.InvoiceID, event.ChargeID, event.PaymentIntentID, event.OrderID,
						nowStr, existing.ID, userID,
					); err != nil {
						return err
					}
					event.Plan = effectivePlan
					event.CurrentPeriodEnd = effectivePeriodEnd
					event.GraceUntil = effectiveGrace
					return syncUserPlanTx(ctx, tx, userID, now, maxGrace)

				case "paused":
					if !foundExisting {
						ignored = true
						event.Ignored = true
						return nil
					}
					nextEventAt := formatSQLTimestamp(maxEventTime(existing.LastEventAt, eventAt))
					if _, err := tx.Exec(ctx,
						`UPDATE subscriptions
					 SET status = 'paused', metadata_json = ?, last_event_at = ?,
					     provider_customer_id = COALESCE(NULLIF(?, ''), provider_customer_id),
					     latest_invoice_id = COALESCE(NULLIF(?, ''), latest_invoice_id),
					     latest_charge_id = COALESCE(NULLIF(?, ''), latest_charge_id),
					     latest_payment_intent_id = COALESCE(NULLIF(?, ''), latest_payment_intent_id),
					     latest_order_id = COALESCE(NULLIF(?, ''), latest_order_id),
					     updated_at = ?
					 WHERE id = ? AND user_id = ?`,
						string(metaBytes), nextEventAt,
						event.CustomerID, event.InvoiceID, event.ChargeID, event.PaymentIntentID, event.OrderID,
						nowStr, existing.ID, userID,
					); err != nil {
						return err
					}
					return syncUserPlanTx(ctx, tx, userID, now, maxGrace)

				case "disputed":
					if !foundExisting {
						return ErrUnresolvedWebhookTarget
					}
					nextEventAt := formatSQLTimestamp(maxEventTime(existing.LastEventAt, eventAt))
					if _, err := tx.Exec(ctx,
						`UPDATE subscriptions
					 SET status = 'disputed', metadata_json = ?, last_event_at = ?,
					     provider_customer_id = COALESCE(NULLIF(?, ''), provider_customer_id),
					     latest_invoice_id = COALESCE(NULLIF(?, ''), latest_invoice_id),
					     latest_charge_id = COALESCE(NULLIF(?, ''), latest_charge_id),
					     latest_payment_intent_id = COALESCE(NULLIF(?, ''), latest_payment_intent_id),
					     latest_order_id = COALESCE(NULLIF(?, ''), latest_order_id),
					     updated_at = ?
					 WHERE id = ? AND user_id = ?`,
						string(metaBytes), nextEventAt,
						event.CustomerID, event.InvoiceID, event.ChargeID, event.PaymentIntentID, event.OrderID,
						nowStr, existing.ID, userID,
					); err != nil {
						return err
					}
					return syncUserPlanTx(ctx, tx, userID, now, maxGrace)

				case "expired", "refunded":
					if !foundExisting {
						ignored = true
						event.Ignored = true
						return nil
					}
					nextEventAt := formatSQLTimestamp(maxEventTime(existing.LastEventAt, eventAt))
					if _, err := tx.Exec(ctx,
						`UPDATE subscriptions
					 SET plan = ?, status = ?, current_period_end = NULL, grace_until = NULL,
					     metadata_json = ?, last_event_at = ?,
					     provider_customer_id = COALESCE(NULLIF(?, ''), provider_customer_id),
					     latest_invoice_id = COALESCE(NULLIF(?, ''), latest_invoice_id),
					     latest_charge_id = COALESCE(NULLIF(?, ''), latest_charge_id),
					     latest_payment_intent_id = COALESCE(NULLIF(?, ''), latest_payment_intent_id),
					     latest_order_id = COALESCE(NULLIF(?, ''), latest_order_id),
					     updated_at = ?
					 WHERE id = ? AND user_id = ?`,
						config.PlanFree, event.Status, string(metaBytes), nextEventAt,
						event.CustomerID, event.InvoiceID, event.ChargeID, event.PaymentIntentID, event.OrderID,
						nowStr, existing.ID, userID,
					); err != nil {
						return err
					}
					return syncUserPlanTx(ctx, tx, userID, now, maxGrace)

				default:
					ignored = true
					event.Ignored = true
					return nil
				}
			}
			return nil
		})
		var retryLock *errMissingUserLock
		if errors.As(err, &retryLock) {
			extraUserIDs = append(extraUserIDs, retryLock.userID)
			if lockRetry == maxUserLockRetries-1 {
				err = fmt.Errorf("%w: concurrent subscription lock convergence retry exhausted", ErrUnresolvedWebhookTarget)
				break
			}
			continue
		}
		break
	}
	if err != nil {
		if pendingTombstone != nil && errors.Is(err, ErrUnresolvedWebhookTarget) {
			_ = s.recordRevocationTombstone(ctx, *pendingTombstone, nowStr)
		}
		return nil, err
	}

	return &WebhookResult{
		Provider:  event.Provider,
		EventID:   event.EventID,
		Processed: !duplicate && !ignored,
		Duplicate: duplicate,
		Ignored:   ignored,
		Event:     event,
	}, nil
}

// GetUserSubscription returns the effective subscription state for userID after
// applying period and grace expiry bounds.
func (s *Service) GetUserSubscription(ctx context.Context, userID string) (*SubscriptionStatus, error) {
	if s.cfg.Mode == config.ModeSelfHosted {
		return s.providers["self_hosted"].GetSubscriptionStatus(ctx, "self_hosted")
	}
	rows, err := s.db.Query(ctx,
		`SELECT provider, external_id, plan, status, current_period_end, grace_until, updated_at
		 FROM subscriptions
		 WHERE user_id = ?
		 ORDER BY updated_at DESC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	now := s.now().UTC()
	maxGrace := config.EffectiveGracePeriod(s.cfg.GracePeriod)

	var (
		latest *SubscriptionStatus
		best   *SubscriptionStatus
	)
	for rows.Next() {
		var (
			provider     string
			externalID   string
			plan         string
			status       string
			periodEndStr sql.NullString
			graceStr     sql.NullString
			updatedAtStr sql.NullString
		)
		if scanErr := rows.Scan(&provider, &externalID, &plan, &status, &periodEndStr, &graceStr, &updatedAtStr); scanErr != nil {
			return nil, scanErr
		}
		periodEnd := parseNullTime(periodEndStr)
		graceUntil := parseNullTime(graceStr)
		updatedAt := parseNullTime(updatedAtStr)
		effPlan, effStatus := evaluateEffectiveSubscriptionState(plan, status, periodEnd, graceUntil, updatedAt, now, maxGrace)
		cand := &SubscriptionStatus{
			Provider:         provider,
			ExternalID:       externalID,
			Plan:             effPlan,
			Status:           effStatus,
			CurrentPeriodEnd: periodEnd,
			GraceUntil:       graceUntil,
		}
		if latest == nil {
			latest = cand
		}
		if best == nil || billingPlanRank(cand.Plan) > billingPlanRank(best.Plan) {
			best = cand
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if latest == nil {
		return &SubscriptionStatus{
			Provider: "none",
			Plan:     config.PlanFree,
			Status:   "active",
		}, nil
	}
	if best != nil && best.Plan != config.PlanFree {
		return best, nil
	}
	return latest, nil
}

// RegisterRoutes attaches billing endpoints to mux.
func (s *Service) RegisterRoutes(mux *http.ServeMux, authSvc *auth.Service) {
	mux.HandleFunc("POST /v1/billing/checkout", authSvc.RequireAuth(s.handleCheckout))
	mux.HandleFunc("POST /v1/billing/redeem", authSvc.RequireAuth(s.handleRedeem))
	mux.HandleFunc("GET /v1/billing/subscription", authSvc.RequireAuth(s.handleSubscription))
	mux.HandleFunc("POST /v1/billing/webhooks/{provider}", s.handleWebhook)
}

func (s *Service) handleCheckout(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req CheckoutRequest
	if err := httpx.DecodeJSON(r, 32*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	req.UserID = p.UserID
	req.UserEmail = p.Email
	session, err := s.CreateCheckout(r.Context(), req)
	if err != nil {
		switch {
		case errors.Is(err, ErrProviderNotFound):
			httpx.WriteError(w, http.StatusNotFound, "PROVIDER_NOT_FOUND", err.Error())
		case errors.Is(err, ErrInvalidPlan), errors.Is(err, ErrUnsupportedOperation):
			httpx.WriteError(w, http.StatusBadRequest, "INVALID_CHECKOUT", err.Error())
		default:
			httpx.WriteError(w, http.StatusBadRequest, "CHECKOUT_FAILED", err.Error())
		}
		return
	}
	httpx.WriteJSON(w, http.StatusOK, session)
}

func (s *Service) handleRedeem(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req struct {
		Code string `json:"code"`
	}
	if err := httpx.DecodeJSON(r, 16*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	res, err := s.Redeem(r.Context(), p.UserID, req.Code)
	if err != nil {
		switch {
		case errors.Is(err, ErrRedeemCodeNotFound):
			httpx.WriteError(w, http.StatusNotFound, "REDEEM_CODE_NOT_FOUND", err.Error())
		case errors.Is(err, ErrRedeemCodeExhausted):
			httpx.WriteError(w, http.StatusConflict, "REDEEM_CODE_EXHAUSTED", err.Error())
		case errors.Is(err, ErrRedeemCodeExpired):
			httpx.WriteError(w, http.StatusGone, "REDEEM_CODE_EXPIRED", err.Error())
		case errors.Is(err, ErrAlreadyRedeemed):
			httpx.WriteError(w, http.StatusConflict, "ALREADY_REDEEMED", err.Error())
		default:
			httpx.WriteError(w, http.StatusInternalServerError, "REDEEM_FAILED", "redemption failed")
		}
		return
	}
	if s.entitlementIssuer != nil && res != nil && res.Token == "" {
		if tok, issueErr := s.entitlementIssuer(r.Context(), p.UserID); issueErr == nil {
			res.Token = tok
		}
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}

func (s *Service) handleSubscription(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	status, err := s.GetUserSubscription(r.Context(), p.UserID)
	if err != nil {
		httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to load subscription")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, status)
}

func (s *Service) handleWebhook(w http.ResponseWriter, r *http.Request) {
	provider := strings.TrimSpace(r.PathValue("provider"))
	body, err := io.ReadAll(io.LimitReader(r.Body, 2*1024*1024))
	if err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", "failed to read body")
		return
	}
	res, err := s.HandleWebhook(r.Context(), provider, r.Header, body)
	if err != nil {
		switch {
		case errors.Is(err, ErrProviderNotFound):
			httpx.WriteError(w, http.StatusNotFound, "PROVIDER_NOT_FOUND", err.Error())
		case errors.Is(err, ErrInvalidWebhookSig), errors.Is(err, ErrWebhookTimestampSkew):
			httpx.WriteError(w, http.StatusUnauthorized, "INVALID_WEBHOOK_SIGNATURE", err.Error())
		case errors.Is(err, ErrInvalidWebhookPayload), errors.Is(err, ErrUnsupportedOperation):
			httpx.WriteError(w, http.StatusBadRequest, "INVALID_WEBHOOK_PAYLOAD", err.Error())
		case errors.Is(err, ErrUnresolvedWebhookTarget):
			httpx.WriteError(w, http.StatusServiceUnavailable, "WEBHOOK_TARGET_UNRESOLVED", err.Error())
		case errors.Is(err, ErrSubscriptionOwnershipMismatch):
			httpx.WriteError(w, http.StatusConflict, "SUBSCRIPTION_OWNERSHIP_MISMATCH", err.Error())
		default:
			httpx.WriteError(w, http.StatusInternalServerError, "WEBHOOK_ERROR", err.Error())
		}
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}
