package billing

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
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
	db                *storage.DB
	cfg               config.Config
	providers         map[string]Provider
	redeem            *RedeemCodeProvider
	entitlementIssuer func(ctx context.Context, userID string) (string, error)
	now               func() time.Time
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

type subscriptionUpsert struct {
	ID               string
	UserID           string
	Provider         string
	ExternalID       string
	Plan             string
	Status           string
	CurrentPeriodEnd any
	GraceUntil       any
	MetadataJSON     string
	Now              string
}

func upsertSubscriptionTx(ctx context.Context, tx *storage.Tx, rec subscriptionUpsert) error {
	_, err := tx.Exec(ctx,
		`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, metadata_json, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(provider, external_id) DO UPDATE SET
		   plan = excluded.plan,
		   status = excluded.status,
		   current_period_end = COALESCE(excluded.current_period_end, subscriptions.current_period_end),
		   grace_until = COALESCE(excluded.grace_until, subscriptions.grace_until),
		   metadata_json = excluded.metadata_json,
		   updated_at = excluded.updated_at`,
		rec.ID, rec.UserID, rec.Provider, rec.ExternalID, rec.Plan, rec.Status,
		rec.CurrentPeriodEnd, rec.GraceUntil, rec.MetadataJSON, rec.Now, rec.Now,
	)
	return err
}

type existingSubscription struct {
	ID               string
	UserID           string
	ExternalID       string
	Plan             string
	Status           string
	CurrentPeriodEnd *time.Time
	GraceUntil       *time.Time
}

func loadSubscriptionByExternalTx(ctx context.Context, tx *storage.Tx, provider, externalID string) (*existingSubscription, bool, error) {
	if strings.TrimSpace(externalID) == "" {
		return nil, false, nil
	}
	var (
		rec          existingSubscription
		periodEndStr sql.NullString
		graceStr     sql.NullString
	)
	err := tx.QueryRow(ctx,
		`SELECT id, user_id, external_id, plan, status, current_period_end, grace_until
		 FROM subscriptions
		 WHERE provider = ? AND external_id = ?`,
		provider, externalID,
	).Scan(&rec.ID, &rec.UserID, &rec.ExternalID, &rec.Plan, &rec.Status, &periodEndStr, &graceStr)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, false, nil
		}
		return nil, false, err
	}
	rec.CurrentPeriodEnd = parseNullTime(periodEndStr)
	rec.GraceUntil = parseNullTime(graceStr)
	return &rec, true, nil
}

func loadLatestUserSubscriptionByProviderTx(ctx context.Context, tx *storage.Tx, userID, provider string) (*existingSubscription, bool, error) {
	var (
		rec          existingSubscription
		periodEndStr sql.NullString
		graceStr     sql.NullString
	)
	err := tx.QueryRow(ctx,
		`SELECT id, user_id, external_id, plan, status, current_period_end, grace_until
		 FROM subscriptions
		 WHERE user_id = ? AND provider = ?
		 ORDER BY updated_at DESC
		 LIMIT 1`,
		userID, provider,
	).Scan(&rec.ID, &rec.UserID, &rec.ExternalID, &rec.Plan, &rec.Status, &periodEndStr, &graceStr)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, false, nil
		}
		return nil, false, err
	}
	rec.CurrentPeriodEnd = parseNullTime(periodEndStr)
	rec.GraceUntil = parseNullTime(graceStr)
	return &rec, true, nil
}

func isImmediateRevocationStatus(status string) bool {
	return status == "refunded" || status == "expired"
}

func hasExplicitCatalogItemID(metadata map[string]string) bool {
	if len(metadata) == 0 {
		return false
	}
	return strings.TrimSpace(metadata["price_id"]) != "" || strings.TrimSpace(metadata["variant_id"]) != ""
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
	nowStr := now.Format(time.RFC3339Nano)

	var (
		duplicate bool
		ignored   = event.Ignored
	)
	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		eventRowID, err := randomHexID("evt_")
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO billing_events (id, provider, event_id, event_type, payload_sha256, processed_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			eventRowID, event.Provider, event.EventID, event.EventType, payloadHash, nowStr,
		); err != nil {
			if storage.IsUniqueViolation(err) {
				duplicate = true
				return nil
			}
			return err
		}

		if event.Ignored {
			ignored = true
			return nil
		}

		existing, foundExisting, err := loadSubscriptionByExternalTx(ctx, tx, event.Provider, event.ExternalID)
		if err != nil {
			return err
		}

		userID := strings.TrimSpace(event.UserID)
		if userID == "" && foundExisting {
			userID = existing.UserID
		}
		if foundExisting && userID != "" && existing.UserID != userID {
			ignored = true
			event.Ignored = true
			return nil
		}
		if userID == "" {
			ignored = true
			event.Ignored = true
			return nil
		}

		// Refund and expiry webhooks (such as Stripe charge.refunded or
		// LemonSqueezy order_refunded) often carry a charge/order ID instead of
		// the subscription ID. Resolve the account's latest subscription for
		// the same provider so revocation updates the active row rather than
		// leaving it active or inserting an orphan row.
		if !foundExisting && isImmediateRevocationStatus(event.Status) {
			existing, foundExisting, err = loadLatestUserSubscriptionByProviderTx(ctx, tx, userID, event.Provider)
			if err != nil {
				return err
			}
		}

		metaBytes, _ := json.Marshal(event.Metadata)
		if len(metaBytes) == 0 || string(metaBytes) == "null" {
			metaBytes = []byte("{}")
		}

		switch event.Status {
		case "active":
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
			if effectivePeriodEnd == nil && foundExisting {
				effectivePeriodEnd = existing.CurrentPeriodEnd
			}
			if effectivePeriodEnd == nil {
				// Never persist an unbounded active cloud subscription.
				ignored = true
				event.Ignored = true
				event.Status = "ignored"
				return nil
			}

			effectiveGrace := event.GraceUntil
			if effectiveGrace == nil {
				g := effectivePeriodEnd.Add(s.cfg.GracePeriod)
				effectiveGrace = &g
			}

			subID, err := randomHexID("sub_")
			if err != nil {
				return err
			}
			targetExternalID := event.ExternalID
			if foundExisting {
				targetExternalID = existing.ExternalID
			}
			if err := upsertSubscriptionTx(ctx, tx, subscriptionUpsert{
				ID:               subID,
				UserID:           userID,
				Provider:         event.Provider,
				ExternalID:       targetExternalID,
				Plan:             effectivePlan,
				Status:           "active",
				CurrentPeriodEnd: effectivePeriodEnd.UTC().Format(time.RFC3339Nano),
				GraceUntil:       effectiveGrace.UTC().Format(time.RFC3339Nano),
				MetadataJSON:     string(metaBytes),
				Now:              nowStr,
			}); err != nil {
				return err
			}
			event.Plan = effectivePlan
			event.CurrentPeriodEnd = effectivePeriodEnd
			event.GraceUntil = effectiveGrace

			effectiveUserPlan := config.PlanFree
			if effectivePeriodEnd.After(now) || effectiveGrace.After(now) {
				effectiveUserPlan = effectivePlan
			}
			_, err = tx.Exec(ctx,
				`UPDATE users SET plan = ?, updated_at = ? WHERE id = ?`,
				effectiveUserPlan, nowStr, userID,
			)
			return err

		case "past_due", "canceled":
			if !foundExisting {
				// Non-activating failure/cancellation webhooks must never create
				// a paid subscription or grant grace access to a free account.
				ignored = true
				event.Ignored = true
				return nil
			}
			effectivePlan := existing.Plan
			if isPaidCloudPlan(event.Plan) {
				effectivePlan = event.Plan
			}
			effectivePeriodEnd := event.CurrentPeriodEnd
			if effectivePeriodEnd == nil {
				effectivePeriodEnd = existing.CurrentPeriodEnd
			}
			var effectiveGrace *time.Time
			if event.Status == "canceled" {
				if effectivePeriodEnd != nil {
					g := *effectivePeriodEnd
					effectiveGrace = &g
				}
			} else {
				if event.GraceUntil != nil {
					effectiveGrace = event.GraceUntil
				} else if existing.GraceUntil != nil {
					effectiveGrace = existing.GraceUntil
				} else if effectivePeriodEnd != nil {
					g := effectivePeriodEnd.Add(s.cfg.GracePeriod)
					effectiveGrace = &g
				}
			}

			var periodEndVal, graceUntilVal any
			if effectivePeriodEnd != nil {
				periodEndVal = effectivePeriodEnd.UTC().Format(time.RFC3339Nano)
			}
			if effectiveGrace != nil {
				graceUntilVal = effectiveGrace.UTC().Format(time.RFC3339Nano)
			}
			if _, err := tx.Exec(ctx,
				`UPDATE subscriptions
				 SET plan = ?, status = ?, current_period_end = ?, grace_until = ?, metadata_json = ?, updated_at = ?
				 WHERE id = ?`,
				effectivePlan, event.Status, periodEndVal, graceUntilVal, string(metaBytes), nowStr, existing.ID,
			); err != nil {
				return err
			}

			effectiveUserPlan := config.PlanFree
			if (effectivePeriodEnd != nil && effectivePeriodEnd.After(now)) || (effectiveGrace != nil && effectiveGrace.After(now)) {
				effectiveUserPlan = effectivePlan
			}
			_, err = tx.Exec(ctx,
				`UPDATE users SET plan = ?, updated_at = ? WHERE id = ?`,
				effectiveUserPlan, nowStr, userID,
			)
			return err

		case "paused":
			if !foundExisting {
				ignored = true
				event.Ignored = true
				return nil
			}
			if _, err := tx.Exec(ctx,
				`UPDATE subscriptions
				 SET status = 'paused', metadata_json = ?, updated_at = ?
				 WHERE id = ?`,
				string(metaBytes), nowStr, existing.ID,
			); err != nil {
				return err
			}
			_, err = tx.Exec(ctx,
				`UPDATE users SET plan = ?, updated_at = ? WHERE id = ?`,
				config.PlanFree, nowStr, userID,
			)
			return err

		case "expired", "refunded":
			if !foundExisting {
				ignored = true
				event.Ignored = true
				return nil
			}
			if _, err := tx.Exec(ctx,
				`UPDATE subscriptions
				 SET plan = ?, status = ?, current_period_end = NULL, grace_until = NULL, metadata_json = ?, updated_at = ?
				 WHERE id = ?`,
				config.PlanFree, event.Status, string(metaBytes), nowStr, existing.ID,
			); err != nil {
				return err
			}
			_, err = tx.Exec(ctx,
				`UPDATE users SET plan = ?, updated_at = ? WHERE id = ?`,
				config.PlanFree, nowStr, userID,
			)
			return err

		default:
			ignored = true
			event.Ignored = true
			return nil
		}
	})
	if err != nil {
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

// GetUserSubscription returns the latest subscription record for userID.
func (s *Service) GetUserSubscription(ctx context.Context, userID string) (*SubscriptionStatus, error) {
	if s.cfg.Mode == config.ModeSelfHosted {
		return s.providers["self_hosted"].GetSubscriptionStatus(ctx, "self_hosted")
	}
	var (
		provider     string
		externalID   string
		plan         string
		status       string
		periodEndStr sql.NullString
		graceStr     sql.NullString
	)
	err := s.db.QueryRow(ctx,
		`SELECT provider, external_id, plan, status, current_period_end, grace_until
		 FROM subscriptions
		 WHERE user_id = ?
		 ORDER BY updated_at DESC
		 LIMIT 1`,
		userID,
	).Scan(&provider, &externalID, &plan, &status, &periodEndStr, &graceStr)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return &SubscriptionStatus{
				Provider: "none",
				Plan:     config.PlanFree,
				Status:   "active",
			}, nil
		}
		return nil, err
	}
	return &SubscriptionStatus{
		Provider:         provider,
		ExternalID:       externalID,
		Plan:             plan,
		Status:           status,
		CurrentPeriodEnd: parseNullTime(periodEndStr),
		GraceUntil:       parseNullTime(graceStr),
	}, nil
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
		default:
			httpx.WriteError(w, http.StatusInternalServerError, "WEBHOOK_ERROR", err.Error())
		}
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}
