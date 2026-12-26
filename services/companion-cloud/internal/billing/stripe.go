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
	gracePeriod = config.EffectiveGracePeriod(gracePeriod)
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
	if req.UserID != "" {
		q.Set("metadata[user_id]", req.UserID)
		q.Set("subscription_data[metadata][user_id]", req.UserID)
		q.Set("payment_intent_data[metadata][user_id]", req.UserID)
	}
	if req.UserEmail != "" {
		q.Set("prefilled_email", req.UserEmail)
	}
	successURL := strings.TrimSpace(req.SuccessURL)
	if successURL == "" {
		successURL = p.successURL
	}
	if successURL != "" {
		q.Set("success_url", successURL)
	}
	cancelURL := strings.TrimSpace(req.CancelURL)
	if cancelURL == "" {
		cancelURL = p.cancelURL
	}
	if cancelURL != "" {
		q.Set("cancel_url", cancelURL)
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
		ID      string `json:"id"`
		Type    string `json:"type"`
		Created int64  `json:"created"`
		Data    struct {
			Object struct {
				ID                string            `json:"id"`
				Mode              string            `json:"mode"`
				Subscription      json.RawMessage   `json:"subscription"`
				Customer          json.RawMessage   `json:"customer"`
				Invoice           json.RawMessage   `json:"invoice"`
				LatestInvoice     json.RawMessage   `json:"latest_invoice"`
				Charge            json.RawMessage   `json:"charge"`
				PaymentIntent     json.RawMessage   `json:"payment_intent"`
				ClientReferenceID string            `json:"client_reference_id"`
				Status            string            `json:"status"`
				PaymentStatus     string            `json:"payment_status"`
				Paid              *bool             `json:"paid"`
				Refunded          *bool             `json:"refunded"`
				AmountRefunded    int64             `json:"amount_refunded"`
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
				LineItems struct {
					Data []struct {
						Price struct {
							ID string `json:"id"`
						} `json:"price"`
					} `json:"data"`
				} `json:"line_items"`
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

	evLower := strings.ToLower(strings.TrimSpace(payload.Type))
	subscriptionID := extractStripeID(obj.Subscription)
	if subscriptionID == "" && strings.HasPrefix(evLower, "customer.subscription.") {
		subscriptionID = strings.TrimSpace(obj.ID)
	}
	if subscriptionID == "" {
		subscriptionID = strings.TrimSpace(obj.Metadata["subscription_id"])
	}

	customerID := extractStripeID(obj.Customer)
	invoiceID := extractStripeID(obj.Invoice)
	if invoiceID == "" && strings.HasPrefix(evLower, "invoice.") {
		invoiceID = strings.TrimSpace(obj.ID)
	}
	if invoiceID == "" {
		invoiceID = extractStripeID(obj.LatestInvoice)
	}
	chargeID := extractStripeID(obj.Charge)
	if chargeID == "" && evLower == "charge.refunded" {
		chargeID = strings.TrimSpace(obj.ID)
	}
	paymentIntentID := extractStripeID(obj.PaymentIntent)

	externalID := subscriptionID
	if externalID == "" {
		externalID = strings.TrimSpace(obj.ID)
	}
	userID := strings.TrimSpace(obj.Metadata["user_id"])
	if userID == "" {
		userID = strings.TrimSpace(obj.ClientReferenceID)
	}

	// Resolve Stripe plan strictly from provider-verified catalog line/item price
	// IDs; never trust caller-controlled metadata["price_id"] or metadata["plan"].
	var priceID string
	switch {
	case len(obj.Items.Data) > 0 && strings.TrimSpace(obj.Items.Data[0].Price.ID) != "":
		priceID = strings.TrimSpace(obj.Items.Data[0].Price.ID)
	case len(obj.Lines.Data) > 0 && strings.TrimSpace(obj.Lines.Data[0].Price.ID) != "":
		priceID = strings.TrimSpace(obj.Lines.Data[0].Price.ID)
	case len(obj.Lines.Data) > 0 && strings.TrimSpace(obj.Lines.Data[0].Pricing.PriceDetails.Price) != "":
		priceID = strings.TrimSpace(obj.Lines.Data[0].Pricing.PriceDetails.Price)
	case len(obj.LineItems.Data) > 0 && strings.TrimSpace(obj.LineItems.Data[0].Price.ID) != "":
		priceID = strings.TrimSpace(obj.LineItems.Data[0].Price.ID)
	}
	plan := resolvePaidPlan(p.pricePlans, priceID)

	status, ignored, isTransition := classifyStripeEvent(
		payload.Type,
		obj.Status,
		obj.PaymentStatus,
		obj.Mode,
		obj.Paid,
		obj.Refunded,
		obj.AmountRefunded,
	)
	if !ignored && status == "active" && priceID != "" && plan == "" {
		status = "ignored"
		ignored = true
	}

	var eventTime *time.Time
	if payload.Created > 0 {
		t := time.Unix(payload.Created, 0).UTC()
		eventTime = &t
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
		Provider:          p.Name(),
		EventID:           payload.ID,
		EventType:         payload.Type,
		EventTime:         eventTime,
		UserID:            userID,
		ExternalID:        externalID,
		SubscriptionID:    subscriptionID,
		CustomerID:        customerID,
		InvoiceID:         invoiceID,
		ChargeID:          chargeID,
		PaymentIntentID:   paymentIntentID,
		Plan:              plan,
		Status:            status,
		Ignored:           ignored,
		IsStateTransition: isTransition,
		CurrentPeriodEnd:  periodEnd,
		GraceUntil:        graceUntil,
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

func extractStripeID(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return strings.TrimSpace(s)
	}
	var expanded struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &expanded); err == nil {
		return strings.TrimSpace(expanded.ID)
	}
	return ""
}

func classifyStripeEvent(eventType, objStatus, paymentStatus, mode string, paid, refunded *bool, amountRefunded int64) (string, bool, bool) {
	ev := strings.ToLower(strings.TrimSpace(eventType))
	st := strings.ToLower(strings.TrimSpace(objStatus))
	ps := strings.ToLower(strings.TrimSpace(paymentStatus))
	md := strings.ToLower(strings.TrimSpace(mode))

	switch ev {
	case "checkout.session.completed", "checkout.session.async_payment_succeeded":
		if st != "complete" {
			return "ignored", true, false
		}
		if ps == "paid" {
			return "active", false, false
		}
		// 100% discount coupon or free-trial subscription checkouts emit
		// payment_status="no_payment_required". Service still enforces verified
		// catalog price ID and bounded current_period_end (otherwise
		// customer.subscription.created is authoritative).
		if ps == "no_payment_required" && (md == "" || md == "subscription") {
			return "active", false, false
		}
		return "ignored", true, false
	case "checkout.session.expired":
		return "ignored", true, false
	case "checkout.session.async_payment_failed":
		return "expired", false, false
	case "invoice.paid", "invoice.payment_succeeded":
		if paid == nil || !*paid || st != "paid" {
			return "ignored", true, false
		}
		return "active", false, false
	case "invoice.payment_failed":
		return "past_due", false, true
	case "customer.subscription.created":
		switch st {
		case "active", "trialing":
			return "active", false, false
		case "past_due", "unpaid":
			return "past_due", false, false
		case "paused":
			return "paused", false, false
		case "canceled":
			return "canceled", false, false
		case "incomplete_expired":
			return "expired", false, false
		default:
			// incomplete, empty, or unknown subscription statuses fail closed.
			return "ignored", true, false
		}
	case "customer.subscription.updated", "customer.subscription.resumed":
		switch st {
		case "active", "trialing":
			return "active", false, false
		case "past_due", "unpaid":
			return "past_due", false, true
		case "paused":
			return "paused", false, true
		case "canceled":
			return "canceled", false, true
		case "incomplete_expired":
			return "expired", false, true
		default:
			return "ignored", true, false
		}
	case "customer.subscription.deleted":
		if st == "incomplete_expired" {
			return "expired", false, true
		}
		return "canceled", false, true
	case "charge.refunded":
		if (refunded != nil && *refunded) || amountRefunded > 0 {
			return "refunded", false, true
		}
		if refunded == nil && st != "failed" {
			return "refunded", false, true
		}
		return "ignored", true, false
	case "charge.dispute.created":
		return "refunded", false, true
	default:
		return "ignored", true, false
	}
}
