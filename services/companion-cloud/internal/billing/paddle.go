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

const defaultWebhookTolerance = 5 * time.Minute

// PaddleProvider integrates Paddle Billing v2 checkout configuration and
// Paddle-Signature HMAC-SHA256 webhook verification (ts=...;h1=...).
type PaddleProvider struct {
	apiKey        string
	webhookSecret string
	pricePlans    map[string]string
	planPrices    map[string]string
	gracePeriod   time.Duration
	tolerance     time.Duration
	now           func() time.Time
}

// NewPaddleProvider constructs a PaddleProvider.
func NewPaddleProvider(cfg config.BillingConfig, gracePeriod time.Duration) *PaddleProvider {
	if gracePeriod <= 0 {
		gracePeriod = config.DefaultGraceDays * 24 * time.Hour
	}
	pricePlans := make(map[string]string, len(cfg.PaddlePricePlans))
	planPrices := make(map[string]string, len(cfg.PaddlePricePlans))
	for price, plan := range cfg.PaddlePricePlans {
		pricePlans[price] = plan
		planPrices[plan] = price
	}
	return &PaddleProvider{
		apiKey:        cfg.PaddleAPIKey,
		webhookSecret: cfg.PaddleWebhookSecret,
		pricePlans:    pricePlans,
		planPrices:    planPrices,
		gracePeriod:   gracePeriod,
		tolerance:     defaultWebhookTolerance,
		now:           func() time.Time { return time.Now().UTC() },
	}
}

// SetClock overrides the clock used for replay-window validation.
func (p *PaddleProvider) SetClock(fn func() time.Time) {
	if fn != nil {
		p.now = fn
	}
}

func (p *PaddleProvider) Name() string { return "paddle" }

func (p *PaddleProvider) CreateCheckoutSession(_ context.Context, req CheckoutRequest) (*CheckoutSession, error) {
	if !config.IsValidPlan(req.Plan) || req.Plan == config.PlanFree {
		return nil, fmt.Errorf("%w: %q", ErrInvalidPlan, req.Plan)
	}
	priceID := p.planPrices[req.Plan]
	if priceID == "" {
		return nil, fmt.Errorf("paddle price_id not configured for plan %q", req.Plan)
	}
	sessionID, err := randomHexID("pdl_")
	if err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Set("price_id", priceID)
	if req.UserID != "" {
		q.Set("user_id", req.UserID)
	}
	if req.UserEmail != "" {
		q.Set("email", req.UserEmail)
	}
	return &CheckoutSession{
		Provider:    p.Name(),
		SessionID:   sessionID,
		CheckoutURL: "https://buy.paddle.com/checkout?" + q.Encode(),
		Plan:        req.Plan,
	}, nil
}

// ParseAndVerifyWebhook validates Paddle-Signature: ts=<unix>;h1=<hex> where
// h1 = HMAC-SHA256(webhookSecret, ts + ":" + body).
func (p *PaddleProvider) ParseAndVerifyWebhook(_ context.Context, headers http.Header, body []byte) (*WebhookEvent, error) {
	if strings.TrimSpace(p.webhookSecret) == "" {
		return nil, errors.New("paddle webhook secret is not configured")
	}
	sigHeader := strings.TrimSpace(headers.Get("Paddle-Signature"))
	if sigHeader == "" {
		return nil, fmt.Errorf("%w: missing Paddle-Signature header", ErrInvalidWebhookSig)
	}

	var (
		tsStr string
		sigs  []string
	)
	for _, part := range strings.Split(sigHeader, ";") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		switch strings.TrimSpace(k) {
		case "ts":
			tsStr = strings.TrimSpace(v)
		case "h1":
			sigs = append(sigs, strings.TrimSpace(v))
		}
	}
	if tsStr == "" || len(sigs) == 0 {
		return nil, fmt.Errorf("%w: malformed Paddle-Signature header", ErrInvalidWebhookSig)
	}
	tsUnix, err := strconv.ParseInt(tsStr, 10, 64)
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
	mac.Write([]byte(tsStr))
	mac.Write([]byte(":"))
	mac.Write(body)
	expected := mac.Sum(nil)

	matched := false
	for _, hexSig := range sigs {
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
		EventID   string `json:"event_id"`
		EventType string `json:"event_type"`
		Data      struct {
			ID                   string            `json:"id"`
			Status               string            `json:"status"`
			CustomData           map[string]string `json:"custom_data"`
			CurrentBillingPeriod struct {
				EndsAt string `json:"ends_at"`
			} `json:"current_billing_period"`
			Items []struct {
				Price struct {
					ID string `json:"id"`
				} `json:"price"`
			} `json:"items"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidWebhookPayload, err)
	}
	if payload.EventID == "" || payload.EventType == "" || payload.Data.ID == "" {
		return nil, fmt.Errorf("%w: missing event_id, event_type, or data.id", ErrInvalidWebhookPayload)
	}

	var priceID string
	if len(payload.Data.Items) > 0 {
		priceID = payload.Data.Items[0].Price.ID
	}
	plan := p.pricePlans[priceID]
	if plan == "" {
		plan = payload.Data.CustomData["plan"]
	}
	if !config.IsValidPlan(plan) {
		plan = config.PlanCompanionSync
	}

	status := normalizePaddleStatus(payload.EventType, payload.Data.Status)
	periodEnd := parseTimestampPtr(payload.Data.CurrentBillingPeriod.EndsAt)
	var graceUntil *time.Time
	if periodEnd != nil {
		g := periodEnd.Add(p.gracePeriod)
		graceUntil = &g
	} else if status == "past_due" || status == "canceled" {
		g := p.now().UTC().Add(p.gracePeriod)
		graceUntil = &g
	}

	return &WebhookEvent{
		Provider:         p.Name(),
		EventID:          payload.EventID,
		EventType:        payload.EventType,
		UserID:           strings.TrimSpace(payload.Data.CustomData["user_id"]),
		ExternalID:       payload.Data.ID,
		Plan:             plan,
		Status:           status,
		CurrentPeriodEnd: periodEnd,
		GraceUntil:       graceUntil,
		Metadata: map[string]string{
			"price_id": priceID,
		},
	}, nil
}

func (p *PaddleProvider) GetSubscriptionStatus(_ context.Context, _ string) (*SubscriptionStatus, error) {
	return nil, ErrUnsupportedOperation
}

func (p *PaddleProvider) RedeemCode(_ context.Context, _ RedeemRequest) (*RedeemResult, error) {
	return nil, ErrUnsupportedOperation
}

func normalizePaddleStatus(eventType, dataStatus string) string {
	switch strings.ToLower(strings.TrimSpace(eventType)) {
	case "subscription.created", "subscription.activated", "subscription.resumed", "transaction.completed":
		return "active"
	case "subscription.past_due", "subscription.paused":
		return "past_due"
	case "subscription.canceled":
		return "canceled"
	}
	switch strings.ToLower(strings.TrimSpace(dataStatus)) {
	case "active", "trialing":
		return "active"
	case "past_due", "paused":
		return "past_due"
	case "canceled":
		return "canceled"
	default:
		return "active"
	}
}
