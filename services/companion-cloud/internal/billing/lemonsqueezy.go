package billing

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

// LemonSqueezyProvider integrates Lemon Squeezy checkout links and HMAC-SHA256
// webhook verification (X-Signature header).
type LemonSqueezyProvider struct {
	apiKey       string
	storeID      string
	webhookKey   string
	variantPlans map[string]string
	planVariants map[string]string
	gracePeriod  time.Duration
	now          func() time.Time
}

// NewLemonSqueezyProvider constructs a LemonSqueezyProvider.
func NewLemonSqueezyProvider(cfg config.BillingConfig, gracePeriod time.Duration) *LemonSqueezyProvider {
	if gracePeriod <= 0 {
		gracePeriod = config.DefaultGraceDays * 24 * time.Hour
	}
	variantPlans := make(map[string]string, len(cfg.LemonSqueezyVariantPlans))
	planVariants := make(map[string]string, len(cfg.LemonSqueezyVariantPlans))
	for variant, plan := range cfg.LemonSqueezyVariantPlans {
		variantPlans[variant] = plan
		planVariants[plan] = variant
	}
	return &LemonSqueezyProvider{
		apiKey:       cfg.LemonSqueezyAPIKey,
		storeID:      cfg.LemonSqueezyStoreID,
		webhookKey:   cfg.LemonSqueezyWebhookKey,
		variantPlans: variantPlans,
		planVariants: planVariants,
		gracePeriod:  gracePeriod,
		now:          func() time.Time { return time.Now().UTC() },
	}
}

// SetClock overrides the provider clock for deterministic tests.
func (p *LemonSqueezyProvider) SetClock(fn func() time.Time) {
	if fn != nil {
		p.now = fn
	}
}

func (p *LemonSqueezyProvider) Name() string { return "lemon_squeezy" }

func (p *LemonSqueezyProvider) CreateCheckoutSession(_ context.Context, req CheckoutRequest) (*CheckoutSession, error) {
	if !config.IsValidPlan(req.Plan) || req.Plan == config.PlanFree {
		return nil, fmt.Errorf("%w: %q", ErrInvalidPlan, req.Plan)
	}
	variantID := p.planVariants[req.Plan]
	if variantID == "" {
		return nil, fmt.Errorf("lemon_squeezy variant not configured for plan %q", req.Plan)
	}
	q := url.Values{}
	if req.UserID != "" {
		q.Set("checkout[custom][user_id]", req.UserID)
	}
	if req.UserEmail != "" {
		q.Set("checkout[email]", req.UserEmail)
	}
	store := p.storeID
	if store == "" {
		store = "checkout"
	}
	sessionID, err := randomHexID("ls_")
	if err != nil {
		return nil, err
	}
	checkoutURL := fmt.Sprintf("https://%s.lemonsqueezy.com/checkout/buy/%s?%s", url.PathEscape(store), url.PathEscape(variantID), q.Encode())
	return &CheckoutSession{
		Provider:    p.Name(),
		SessionID:   sessionID,
		CheckoutURL: checkoutURL,
		Plan:        req.Plan,
	}, nil
}

// ParseAndVerifyWebhook verifies X-Signature = hex(HMAC-SHA256(webhookKey, rawBody))
// and normalizes Lemon Squeezy subscription events.
func (p *LemonSqueezyProvider) ParseAndVerifyWebhook(_ context.Context, headers http.Header, body []byte) (*WebhookEvent, error) {
	if strings.TrimSpace(p.webhookKey) == "" {
		return nil, errors.New("lemon_squeezy webhook secret is not configured")
	}
	sigHex := strings.TrimSpace(headers.Get("X-Signature"))
	if sigHex == "" {
		return nil, fmt.Errorf("%w: missing X-Signature header", ErrInvalidWebhookSig)
	}
	gotSig, err := hex.DecodeString(sigHex)
	if err != nil {
		return nil, fmt.Errorf("%w: malformed hex signature", ErrInvalidWebhookSig)
	}
	mac := hmac.New(sha256.New, []byte(p.webhookKey))
	mac.Write(body)
	expectedSig := mac.Sum(nil)
	if !hmac.Equal(gotSig, expectedSig) {
		return nil, ErrInvalidWebhookSig
	}

	var payload struct {
		Meta struct {
			EventName  string            `json:"event_name"`
			WebhookID  string            `json:"webhook_id"`
			CustomData map[string]string `json:"custom_data"`
		} `json:"meta"`
		Data struct {
			ID         string `json:"id"`
			Attributes struct {
				Status         string          `json:"status"`
				SubscriptionID json.RawMessage `json:"subscription_id"`
				VariantID      json.RawMessage `json:"variant_id"`
				RenewsAt       string          `json:"renews_at"`
				EndsAt         string          `json:"ends_at"`
				TrialEndsAt    string          `json:"trial_ends_at"`
				UpdatedAt      string          `json:"updated_at"`
				Refunded       *bool           `json:"refunded"`
			} `json:"attributes"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidWebhookPayload, err)
	}
	if payload.Meta.EventName == "" || payload.Data.ID == "" {
		return nil, fmt.Errorf("%w: missing event_name or data.id", ErrInvalidWebhookPayload)
	}

	externalID := strings.TrimSpace(rawJSONToString(payload.Data.Attributes.SubscriptionID))
	if externalID == "" {
		externalID = payload.Data.ID
	}

	variantID := strings.TrimSpace(rawJSONToString(payload.Data.Attributes.VariantID))
	plan := resolvePaidPlan(p.variantPlans, variantID)

	eventID := strings.TrimSpace(payload.Meta.WebhookID)
	if eventID == "" {
		eventID = strings.TrimSpace(headers.Get("X-Event-ID"))
	}
	if eventID == "" {
		sum := sha256.Sum256(body)
		eventID = payload.Meta.EventName + ":" + payload.Data.ID + ":" + hex.EncodeToString(sum[:8])
	}

	status, ignored := classifyLemonSqueezyEvent(payload.Meta.EventName, payload.Data.Attributes.Status, payload.Data.Attributes.Refunded)
	if !ignored && status == "active" && variantID != "" && plan == "" {
		status = "ignored"
		ignored = true
	}

	periodEnd := parseTimestampPtr(payload.Data.Attributes.RenewsAt)
	if periodEnd == nil {
		periodEnd = parseTimestampPtr(payload.Data.Attributes.EndsAt)
	}
	if periodEnd == nil {
		periodEnd = parseTimestampPtr(payload.Data.Attributes.TrialEndsAt)
	}
	graceUntil := computeWebhookGraceUntil(status, periodEnd, p.gracePeriod)

	return &WebhookEvent{
		Provider:         p.Name(),
		EventID:          eventID,
		EventType:        payload.Meta.EventName,
		UserID:           strings.TrimSpace(payload.Meta.CustomData["user_id"]),
		ExternalID:       externalID,
		Plan:             plan,
		Status:           status,
		Ignored:          ignored,
		CurrentPeriodEnd: periodEnd,
		GraceUntil:       graceUntil,
		Metadata: map[string]string{
			"variant_id": variantID,
		},
	}, nil
}

func (p *LemonSqueezyProvider) GetSubscriptionStatus(_ context.Context, _ string) (*SubscriptionStatus, error) {
	return nil, ErrUnsupportedOperation
}

func (p *LemonSqueezyProvider) RedeemCode(_ context.Context, _ RedeemRequest) (*RedeemResult, error) {
	return nil, ErrUnsupportedOperation
}

func classifyLemonSqueezyEvent(eventName, attrStatus string, refunded *bool) (string, bool) {
	ev := strings.ToLower(strings.TrimSpace(eventName))
	st := strings.ToLower(strings.TrimSpace(attrStatus))

	switch ev {
	case "subscription_created", "subscription_updated", "subscription_resumed", "subscription_unpaused":
		switch st {
		case "active", "on_trial":
			return "active", false
		case "past_due", "unpaid":
			return "past_due", false
		case "paused":
			return "paused", false
		case "cancelled", "canceled":
			return "canceled", false
		case "expired":
			return "expired", false
		default:
			return "ignored", true
		}
	case "subscription_payment_success", "subscription_payment_recovered":
		if refunded != nil && *refunded {
			return "ignored", true
		}
		if st != "" && st != "paid" && st != "active" && st != "on_trial" {
			return "ignored", true
		}
		return "active", false
	case "subscription_payment_failed":
		return "past_due", false
	case "subscription_paused":
		return "paused", false
	case "subscription_cancelled":
		return "canceled", false
	case "subscription_expired":
		return "expired", false
	case "order_refunded", "subscription_payment_refunded":
		if refunded != nil && !*refunded {
			return "ignored", true
		}
		return "refunded", false
	default:
		return "ignored", true
	}
}

func rawJSONToString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var n int64
	if err := json.Unmarshal(raw, &n); err == nil {
		return strconv.FormatInt(n, 10)
	}
	return strings.Trim(string(raw), `"`)
}

func parseTimestampPtr(raw string) *time.Time {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if t, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		utc := t.UTC()
		return &utc
	}
	if t, err := time.Parse(time.RFC3339, trimmed); err == nil {
		utc := t.UTC()
		return &utc
	}
	if unixSec, err := strconv.ParseInt(trimmed, 10, 64); err == nil && unixSec > 0 {
		utc := time.Unix(unixSec, 0).UTC()
		return &utc
	}
	return nil
}
