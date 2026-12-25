// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package activitysummary

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	nodeapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const httpGeneratorTransportGrace = 10 * time.Second

// HTTPGenerator invokes Node Services' /internal/v1/activity-group-summary route
// over the internal service bearer channel.
type HTTPGenerator struct {
	client *nodeapi.ClientWithResponses
}

// NewHTTPGenerator constructs an HTTPGenerator. Returns nil without error when
// baseURL or internalToken is empty so standalone TeamHub instances degrade silently.
func NewHTTPGenerator(baseURL, internalToken string, httpClient *http.Client) (*HTTPGenerator, error) {
	if strings.TrimSpace(baseURL) == "" || strings.TrimSpace(internalToken) == "" {
		return nil, nil
	}
	if httpClient == nil {
		httpClient = netaddr.NewHTTPClient(netaddr.ClientOptions{
			Policy:  netaddr.PolicyAllowPrivate,
			Timeout: DefaultGenerateTimeout + httpGeneratorTransportGrace,
		})
	}
	client, err := roomagent.NewAgentManagementClient(baseURL, internalToken, httpClient)
	if err != nil {
		return nil, err
	}
	return &HTTPGenerator{client: client}, nil
}

// Generate calls Node Services to generate one bilingual summary and maps
// 403/502 responses to non-breaker sentinel errors.
func (g *HTTPGenerator) Generate(ctx context.Context, req GenerateRequest) (Summary, error) {
	if g == nil || g.client == nil {
		return Summary{}, fmt.Errorf("activity summary generator is not configured")
	}
	localOnly := req.LocalOnly
	body := nodeapi.ActivityGroupSummaryGenerateRequest{
		TenantId:     req.TenantID,
		OwnerActorId: req.OwnerActorID,
		RoomId:       req.RoomID,
		SegmentKey:   req.SegmentKey,
		Prompt:       req.Prompt,
		LocalOnly:    &localOnly,
	}
	if strings.TrimSpace(req.ComputerID) != "" {
		cid := strings.TrimSpace(req.ComputerID)
		body.ComputerId = &cid
	}
	if strings.TrimSpace(req.AgentID) != "" {
		aid := strings.TrimSpace(req.AgentID)
		body.AgentId = &aid
	}
	if strings.TrimSpace(req.Instructions) != "" {
		instructions := req.Instructions
		body.Instructions = &instructions
	}
	if req.Timeout > 0 {
		ms := int(req.Timeout.Milliseconds())
		body.TimeoutMs = &ms
	}

	resp, err := g.client.GenerateActivityGroupSummaryWithResponse(ctx, body)
	if err != nil {
		return Summary{}, fmt.Errorf("request activity group summary: %w", err)
	}
	switch resp.StatusCode() {
	case http.StatusOK:
		if resp.JSON200 == nil {
			return Summary{}, ErrInvalidOutput
		}
		model := ""
		if resp.JSON200.Model != nil {
			model = *resp.JSON200.Model
		}
		return Summary{
			Zh:    resp.JSON200.Zh,
			En:    resp.JSON200.En,
			Model: model,
		}, nil
	case http.StatusForbidden:
		return Summary{}, ErrAirgapBlocked
	case http.StatusBadGateway:
		return Summary{}, ErrInvalidOutput
	default:
		return Summary{}, fmt.Errorf("activity group summary returned status %d", resp.StatusCode())
	}
}
