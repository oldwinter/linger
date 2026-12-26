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

// StripeProvider integrates Stripe checkout sessions and Stripe-Signature
// HMAC-SHA256 webhook verification (t=<unix>,v1=<hex>).
type StripeProvider struct {
	secretKey     string
	webhookSecret string
	pricePlans    map[string]string
	planPrices    map[string]string
	successURL    string
	cancelURL     string
	gracePeriod   time.Duration
	tolerance     time.Duration
	now           func() time.Time
}

// NewStripeProvider constructs a StripeProvider.
func NewStripeProvider(cfg config.BillingConfig, gracePeriod time.Duration) *StripeProvider {
	if gracePeriod <= 0 {
		gracePeriod = config.DefaultGraceDays * 24 * time.Hour
	}
	pricePlans := make(map[string]string, len(cfg.StripePricePlans))
	planPrices := make(map[string]string, len(cfg.StripePricePlans))
	for price, plan := range cfg.StripePricePlans {
		pricePlans[price] = plan
		planPrices[plan] = price
	}
	return &StripeProvider{
		secretKey:     cfg.StripeSecretKey,
		webhookSecret: cfg.StripeWebhookSecret,
		pricePlans:    pricePlans,
		planPrices:    planPrices,
		successURL:    cfg.CheckoutSuccessURL,
		cancelURL:     cfg.CheckoutCancelURL,
		gracePeriod:   gracePeriod,
		tolerance:     defaultWebhookTolerance,
		now:           func() time.Time { return time.Now().UTC() },
	}
}

// SetClock overrides the clock used for replay-window validation.
func (p *StripeProvider) SetClock(fn func() time.Time) {
	if fn != nil {
		p.now = fn
	}
}

func (p *StripeProvider) Name() string { return "stripe" }

func (p *StripeProvider) CreateCheckoutSession(_ context.Context, req CheckoutRequest) (*CheckoutSession, error) {
	if !config.IsValidPlan(req.Plan) || req.Plan == config.PlanFree {
		return nil, fmt.Errorf("%w: %q", ErrInvalidPlan, req.Plan)
	}
	priceID := p.planPrices[req.Plan]
	if priceID == "" {
		return nil, fmt.Errorf("stripe price_id not configured for plan %q", req.Plan)
	}
	sessionID, err := randomHexID("cs_")
	if err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Set("client_reference_id", req.UserID)
	q.Set("price_id", priceID)
	if req.UserEmail != "" {
		q.Set("prefilled_email", req.UserEmail)
	}
	return &CheckoutSession{
		Provider:    p.Name(),
		SessionID:   sessionID,
		CheckoutURL: "https://checkout.stripe.com/c/pay/" + sessionID + "?" + q.Encode(),
		Plan:        req.Plan,
	}, nil
}

// ParseAndVerifyWebhook verifies Stripe-Signature: t=<unix>,v1=<hex> where
// v1 = HMAC-SHA256(webhookSecret, t + "." + body).
func (p *StripeProvider) ParseAndVerifyWebhook(_ context.Context, headers http.Header, body []byte) (*WebhookEvent, error) {
	if strings.TrimSpace(p.webhookSecret) == "" {
		return nil, errors.New("stripe webhook secret is not configured")
	}
	sigHeader := strings.TrimSpace(headers.Get("Stripe-Signature"))
	if sigHeader == "" {
		return nil, fmt.Errorf("%w: missing Stripe-Signature header", ErrInvalidWebhookSig)
	}

	var (
		tStr string
		v1s  []string
	)
	for _, part := range strings.Split(sigHeader, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		switch strings.TrimSpace(k) {
		case "t":
			tStr = strings.TrimSpace(v)
		case "v1":
			v1s = append(v1s, strings.TrimSpace(v))
		}
	}
	if tStr == "" || len(v1s) == 0 {
		return nil, fmt.Errorf("%w: malformed Stripe-Signature header", ErrInvalidWebhookSig)
	}
	tsUnix, err := strconv.ParseInt(tStr, 10, 64)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid timestamp", ErrInvalidWebhookSig)
	}
	if p.tolerance > 0 {
		delta := p.now().UTC().Sub(time.Unix(tsUnix, 0).UTC())
		if delta < -p.tolerance || delta > p.tolerance {
			return nil, ErrWebhookTimestampSkew
		}
	}

	mac := hmac.New(sha256.New, []byte(p.webhookSecret))
	mac.Write([]byte(tStr))
	mac.Write([]byte("."))
	mac.Write(body)
	expected := mac.Sum(nil)

	matched := false
	for _, hexSig := range v1s {
		rawSig, decErr := hex.DecodeString(hexSig)
		if decErr == nil && hmac.Equal(rawSig, expected) {
			matched = true
			break
		}
	}
	if !matched {
		return nil, ErrInvalidWebhookSig
	}

	var payload struct {
		ID   string `json:"id"`
		Type string `json:"type"`
		Data struct {
			Object struct {
				ID                string            `json:"id"`
				Subscription      string            `json:"subscription"`
				ClientReferenceID string            `json:"client_reference_id"`
				Status            string            `json:"status"`
				PaymentStatus     string            `json:"payment_status"`
				Paid              *bool             `json:"paid"`
				Refunded          *bool             `json:"refunded"`
				CurrentPeriodEnd  int64             `json:"current_period_end"`
				PeriodEnd         int64             `json:"period_end"`
				Metadata          map[string]string `json:"metadata"`
				Items             struct {
					Data []struct {
						Price struct {
							ID string `json:"id"`
						} `json:"price"`
					} `json:"data"`
				} `json:"items"`
				Lines struct {
					Data []struct {
						Price struct {
							ID string `json:"id"`
						} `json:"price"`
						Pricing struct {
							PriceDetails struct {
								Price string `json:"price"`
							} `json:"price_details"`
						} `json:"pricing"`
						Period struct {
							End int64 `json:"end"`
						} `json:"period"`
					} `json:"data"`
				} `json:"lines"`
			} `json:"object"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidWebhookPayload, err)
	}
	obj := payload.Data.Object
	if payload.ID == "" || payload.Type == "" || obj.ID == "" {
		return nil, fmt.Errorf("%w: missing id, type, or data.object.id", ErrInvalidWebhookPayload)
	}

	externalID := strings.TrimSpace(obj.Subscription)
	if externalID == "" {
		externalID = strings.TrimSpace(obj.Metadata["subscription_id"])
	}
	if externalID == "" {
		externalID = obj.ID
	}
	userID := strings.TrimSpace(obj.Metadata["user_id"])
	if userID == "" {
		userID = strings.TrimSpace(obj.ClientReferenceID)
	}

	var priceID string
	switch {
	case len(obj.Items.Data) > 0 && strings.TrimSpace(obj.Items.Data[0].Price.ID) != "":
		priceID = strings.TrimSpace(obj.Items.Data[0].Price.ID)
	case len(obj.Lines.Data) > 0 && strings.TrimSpace(obj.Lines.Data[0].Price.ID) != "":
		priceID = strings.TrimSpace(obj.Lines.Data[0].Price.ID)
	case len(obj.Lines.Data) > 0 && strings.TrimSpace(obj.Lines.Data[0].Pricing.PriceDetails.Price) != "":
		priceID = strings.TrimSpace(obj.Lines.Data[0].Pricing.PriceDetails.Price)
	default:
		priceID = strings.TrimSpace(obj.Metadata["price_id"])
	}
	plan := resolvePaidPlan(p.pricePlans, priceID)

	status, ignored := classifyStripeEvent(payload.Type, obj.Status, obj.PaymentStatus, obj.Paid, obj.Refunded)
	if !ignored && status == "active" && priceID != "" && plan == "" {
		status = "ignored"
		ignored = true
	}

	var periodEnd *time.Time
	switch {
	case obj.CurrentPeriodEnd > 0:
		t := time.Unix(obj.CurrentPeriodEnd, 0).UTC()
		periodEnd = &t
	case len(obj.Lines.Data) > 0 && obj.Lines.Data[0].Period.End > 0:
		t := time.Unix(obj.Lines.Data[0].Period.End, 0).UTC()
		periodEnd = &t
	case obj.PeriodEnd > 0:
		t := time.Unix(obj.PeriodEnd, 0).UTC()
		periodEnd = &t
	}
	graceUntil := computeWebhookGraceUntil(status, periodEnd, p.gracePeriod)

	return &WebhookEvent{
		Provider:         p.Name(),
		EventID:          payload.ID,
		EventType:        payload.Type,
		UserID:           userID,
		ExternalID:       externalID,
		Plan:             plan,
		Status:           status,
		Ignored:          ignored,
		CurrentPeriodEnd: periodEnd,
		GraceUntil:       graceUntil,
		Metadata: map[string]string{
			"price_id": priceID,
		},
	}, nil
}

func (p *StripeProvider) GetSubscriptionStatus(_ context.Context, _ string) (*SubscriptionStatus, error) {
	return nil, ErrUnsupportedOperation
}

func (p *StripeProvider) RedeemCode(_ context.Context, _ RedeemRequest) (*RedeemResult, error) {
	return nil, ErrUnsupportedOperation
}

func classifyStripeEvent(eventType, objStatus, paymentStatus string, paid, refunded *bool) (string, bool) {
	ev := strings.ToLower(strings.TrimSpace(eventType))
	st := strings.ToLower(strings.TrimSpace(objStatus))
	ps := strings.ToLower(strings.TrimSpace(paymentStatus))

	switch ev {
	case "checkout.session.completed", "checkout.session.async_payment_succeeded":
		if ps != "paid" {
			return "ignored", true
		}
		if st != "" && st != "complete" {
			return "ignored", true
		}
		return "active", false
	case "checkout.session.expired":
		return "ignored", true
	case "checkout.session.async_payment_failed":
		return "expired", false
	case "invoice.paid", "invoice.payment_succeeded":
		if paid != nil && !*paid {
			return "ignored", true
		}
		if st != "" && st != "paid" {
			return "ignored", true
		}
		return "active", false
	case "invoice.payment_failed":
		return "past_due", false
	case "customer.subscription.created", "customer.subscription.updated", "customer.subscription.resumed":
		switch st {
		case "active", "trialing":
			return "active", false
		case "past_due", "unpaid":
			return "past_due", false
		case "paused":
			return "paused", false
		case "canceled":
			return "canceled", false
		case "incomplete_expired":
			return "expired", false
		default:
			// incomplete, empty, or unknown subscription statuses fail closed.
			return "ignored", true
		}
	case "customer.subscription.deleted":
		if st == "incomplete_expired" {
			return "expired", false
		}
		return "canceled", false
	case "charge.refunded":
		if refunded != nil && !*refunded {
			return "ignored", true
		}
		return "refunded", false
	case "charge.dispute.created":
		return "refunded", false
	default:
		return "ignored", true
	}
}
