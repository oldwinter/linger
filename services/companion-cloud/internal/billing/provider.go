package billing

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

var (
	ErrProviderNotFound              = errors.New("billing provider not found")
	ErrUnsupportedOperation          = errors.New("operation unsupported by billing provider")
	ErrInvalidWebhookSig             = errors.New("invalid webhook signature")
	ErrWebhookTimestampSkew          = errors.New("webhook signature timestamp outside tolerance")
	ErrInvalidWebhookPayload         = errors.New("invalid webhook payload")
	ErrUnresolvedWebhookTarget       = errors.New("webhook target subscription could not be resolved")
	ErrAmbiguousWebhookTarget        = fmt.Errorf("%w: multiple matching subscriptions", ErrUnresolvedWebhookTarget)
	ErrSubscriptionOwnershipMismatch = errors.New("subscription belongs to a different account")
	ErrRedeemCodeNotFound            = errors.New("redemption code not found")
	ErrRedeemCodeExhausted           = errors.New("redemption code has already been used")
	ErrRedeemCodeExpired             = errors.New("redemption code has expired")
	ErrAlreadyRedeemed               = errors.New("redemption code already redeemed by this account")
	ErrInvalidPlan                   = errors.New("invalid subscription plan")
)

// CheckoutRequest initiates a hosted checkout session for a paid tier.
type CheckoutRequest struct {
	UserID     string `json:"user_id"`
	UserEmail  string `json:"user_email"`
	Plan       string `json:"plan"`
	Provider   string `json:"provider,omitempty"`
	SuccessURL string `json:"success_url,omitempty"`
	CancelURL  string `json:"cancel_url,omitempty"`
}

// CheckoutSession describes a provider-created checkout flow.
type CheckoutSession struct {
	Provider    string `json:"provider"`
	SessionID   string `json:"session_id"`
	CheckoutURL string `json:"checkout_url"`
	Plan        string `json:"plan"`
}

// WebhookEvent is the normalized, signature-verified provider event.
type WebhookEvent struct {
	Provider          string            `json:"provider"`
	EventID           string            `json:"event_id"`
	EventType         string            `json:"event_type"`
	EventTime         *time.Time        `json:"event_time,omitempty"`
	UserID            string            `json:"user_id"`
	ExternalID        string            `json:"external_id"`
	SubscriptionID    string            `json:"subscription_id,omitempty"`
	CustomerID        string            `json:"customer_id,omitempty"`
	InvoiceID         string            `json:"invoice_id,omitempty"`
	ChargeID          string            `json:"charge_id,omitempty"`
	PaymentIntentID   string            `json:"payment_intent_id,omitempty"`
	OrderID           string            `json:"order_id,omitempty"`
	Plan              string            `json:"plan"`
	Status            string            `json:"status"`
	Ignored           bool              `json:"ignored,omitempty"`
	IsStateTransition bool              `json:"-"`
	DisputeWon        bool              `json:"-"`
	CurrentPeriodEnd  *time.Time        `json:"current_period_end,omitempty"`
	GraceUntil        *time.Time        `json:"grace_until,omitempty"`
	Metadata          map[string]string `json:"metadata,omitempty"`
}

// SubscriptionStatus summarizes an account's billing state.
type SubscriptionStatus struct {
	Provider         string     `json:"provider"`
	ExternalID       string     `json:"external_id"`
	Plan             string     `json:"plan"`
	Status           string     `json:"status"`
	CurrentPeriodEnd *time.Time `json:"current_period_end,omitempty"`
	GraceUntil       *time.Time `json:"grace_until,omitempty"`
}

// RedeemRequest redeems a prepaid or promotional code for a user.
type RedeemRequest struct {
	UserID string `json:"user_id"`
	Code   string `json:"code"`
}

// RedeemResult reports the upgraded plan and validity window after redemption.
type RedeemResult struct {
	Provider         string    `json:"provider"`
	Plan             string    `json:"plan"`
	Status           string    `json:"status"`
	DurationDays     int       `json:"duration_days"`
	CurrentPeriodEnd time.Time `json:"current_period_end"`
	GraceUntil       time.Time `json:"grace_until"`
	Token            string    `json:"token,omitempty"`
}

// Provider is the pluggable billing adapter contract implemented by
// self_hosted, redeem_code, lemon_squeezy, paddle, and stripe.
type Provider interface {
	Name() string
	CreateCheckoutSession(ctx context.Context, req CheckoutRequest) (*CheckoutSession, error)
	ParseAndVerifyWebhook(ctx context.Context, headers http.Header, body []byte) (*WebhookEvent, error)
	GetSubscriptionStatus(ctx context.Context, externalID string) (*SubscriptionStatus, error)
	RedeemCode(ctx context.Context, req RedeemRequest) (*RedeemResult, error)
}

func isPaidCloudPlan(plan string) bool {
	switch plan {
	case config.PlanCompanionSync, config.PlanCompanionPro:
		return true
	default:
		return false
	}
}

func resolvePaidPlan(catalog map[string]string, itemID string) string {
	id := strings.TrimSpace(itemID)
	if id == "" {
		return ""
	}
	plan := strings.TrimSpace(catalog[id])
	if isPaidCloudPlan(plan) {
		return plan
	}
	return ""
}

func computeWebhookGraceUntil(status string, periodEnd *time.Time, gracePeriod time.Duration) *time.Time {
	if periodEnd == nil {
		return nil
	}
	boundedGrace := config.EffectiveGracePeriod(gracePeriod)
	switch status {
	case "active", "past_due":
		g := periodEnd.Add(boundedGrace)
		return &g
	case "canceled":
		g := *periodEnd
		return &g
	default:
		return nil
	}
}
