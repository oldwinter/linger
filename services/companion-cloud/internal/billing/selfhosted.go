package billing

import (
	"context"
	"net/http"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

// SelfHostedProvider grants unlimited self_hosted entitlements with no external
// payment gateway dependency.
type SelfHostedProvider struct {
	now func() time.Time
}

// NewSelfHostedProvider constructs a SelfHostedProvider.
func NewSelfHostedProvider() *SelfHostedProvider {
	return &SelfHostedProvider{now: func() time.Time { return time.Now().UTC() }}
}

func (p *SelfHostedProvider) Name() string { return "self_hosted" }

func (p *SelfHostedProvider) CreateCheckoutSession(_ context.Context, _ CheckoutRequest) (*CheckoutSession, error) {
	return &CheckoutSession{
		Provider:    p.Name(),
		SessionID:   "self_hosted",
		CheckoutURL: "",
		Plan:        config.PlanSelfHosted,
	}, nil
}

func (p *SelfHostedProvider) ParseAndVerifyWebhook(_ context.Context, _ http.Header, _ []byte) (*WebhookEvent, error) {
	return nil, ErrUnsupportedOperation
}

func (p *SelfHostedProvider) GetSubscriptionStatus(_ context.Context, externalID string) (*SubscriptionStatus, error) {
	periodEnd := p.now().UTC().Add(365 * 24 * time.Hour)
	graceUntil := periodEnd.Add(config.DefaultGraceDays * 24 * time.Hour)
	if externalID == "" {
		externalID = "self_hosted"
	}
	return &SubscriptionStatus{
		Provider:         p.Name(),
		ExternalID:       externalID,
		Plan:             config.PlanSelfHosted,
		Status:           "active",
		CurrentPeriodEnd: &periodEnd,
		GraceUntil:       &graceUntil,
	}, nil
}

func (p *SelfHostedProvider) RedeemCode(_ context.Context, _ RedeemRequest) (*RedeemResult, error) {
	periodEnd := p.now().UTC().Add(365 * 24 * time.Hour)
	return &RedeemResult{
		Provider:         p.Name(),
		Plan:             config.PlanSelfHosted,
		Status:           "active",
		DurationDays:     365,
		CurrentPeriodEnd: periodEnd,
		GraceUntil:       periodEnd.Add(config.DefaultGraceDays * 24 * time.Hour),
	}, nil
}
