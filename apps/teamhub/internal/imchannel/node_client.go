package imchannel

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

const (
	nodePairingTimeout   = 45 * time.Second
	nodeReconcileTimeout = 15 * time.Second
)

// HTTPNodeClient calls the Node Services channels role through the generated
// node-services-internal OpenAPI client.
type HTTPNodeClient struct {
	pairingClient   *nodeservicesinternal.ClientWithResponses
	reconcileClient *nodeservicesinternal.ClientWithResponses
}

// NewHTTPNodeClient configures a NodeClient targeting baseURL with the shared internal bearer token.
func NewHTTPNodeClient(baseURL, token string) (*HTTPNodeClient, error) {
	pairingClient, err := roomagent.NewAgentManagementClient(baseURL, token, &http.Client{Timeout: nodePairingTimeout})
	if err != nil {
		return nil, fmt.Errorf("configure Node Services IM pairing client: %w", err)
	}
	reconcileClient, err := roomagent.NewAgentManagementClient(baseURL, token, &http.Client{Timeout: nodeReconcileTimeout})
	if err != nil {
		return nil, fmt.Errorf("configure Node Services IM reconcile client: %w", err)
	}
	return &HTTPNodeClient{
		pairingClient:   pairingClient,
		reconcileClient: reconcileClient,
	}, nil
}

// Reconcile asks Node Services to align its running channel adapters with TeamHub's enabled bindings.
func (c *HTTPNodeClient) Reconcile(ctx context.Context) (int, error) {
	resp, err := c.reconcileClient.ReconcileIMChannelsWithResponse(ctx)
	if err != nil {
		return 0, err
	}
	if resp.StatusCode() != http.StatusOK || resp.JSON200 == nil {
		return 0, fmt.Errorf("reconcile IM channels returned HTTP %d", resp.StatusCode())
	}
	return resp.JSON200.ActiveBindings, nil
}

// RevokeBinding synchronously instructs Node Services to stop and permanently fence bindingID.
func (c *HTTPNodeClient) RevokeBinding(ctx context.Context, bindingID, reason string) error {
	req := nodeservicesinternal.InternalIMChannelRevokeRequest{
		BindingId: bindingID,
	}
	if reason != "" {
		r := reason
		req.Reason = &r
	}
	resp, err := c.reconcileClient.RevokeIMChannelBindingWithResponse(ctx, req)
	if err != nil {
		return err
	}
	if resp.StatusCode() != http.StatusOK || resp.JSON200 == nil || !resp.JSON200.Revoked {
		return fmt.Errorf("revoke IM channel binding returned HTTP %d", resp.StatusCode())
	}
	return nil
}

// WakeRoom notifies Node Services to drain outbound events for roomID.
func (c *HTTPNodeClient) WakeRoom(ctx context.Context, roomID string) error {
	resp, err := c.reconcileClient.WakeIMChannelsWithResponse(ctx, nodeservicesinternal.InternalIMChannelWakeRequest{
		RoomId: roomID,
	})
	if err != nil {
		return err
	}
	if resp.StatusCode() != http.StatusNoContent {
		return fmt.Errorf("wake IM channels returned HTTP %d", resp.StatusCode())
	}
	return nil
}

// StartPairing starts an interactive pairing flow for provider on Node Services.
func (c *HTTPNodeClient) StartPairing(ctx context.Context, provider string) (NodePairingResult, error) {
	resp, err := c.pairingClient.StartNodeIMChannelPairingWithResponse(ctx, nodeservicesinternal.InternalIMChannelPairingStartRequest{
		Provider: nodeservicesinternal.IMChannelProvider(provider),
	})
	if err != nil {
		return NodePairingResult{}, err
	}
	if resp.StatusCode() == http.StatusForbidden {
		return NodePairingResult{}, ErrAirgapBlocked
	}
	if resp.StatusCode() != http.StatusCreated || resp.JSON201 == nil {
		return NodePairingResult{}, fmt.Errorf("start IM pairing returned HTTP %d", resp.StatusCode())
	}
	return pairingResultFromContract(resp.JSON201), nil
}

// PollPairing polls an active pairing session on Node Services.
func (c *HTTPNodeClient) PollPairing(ctx context.Context, pairingID string) (NodePairingResult, error) {
	resp, err := c.pairingClient.PollNodeIMChannelPairingWithResponse(ctx, pairingID)
	if err != nil {
		return NodePairingResult{}, err
	}
	if resp.StatusCode() == http.StatusForbidden {
		return NodePairingResult{}, ErrAirgapBlocked
	}
	if resp.StatusCode() == http.StatusNotFound {
		return NodePairingResult{}, ErrNotFound
	}
	if resp.StatusCode() != http.StatusOK || resp.JSON200 == nil {
		return NodePairingResult{}, fmt.Errorf("poll IM pairing returned HTTP %d", resp.StatusCode())
	}
	return pairingResultFromContract(resp.JSON200), nil
}

// SubmitPairingVerifyCode forwards a verification code to Node Services.
func (c *HTTPNodeClient) SubmitPairingVerifyCode(ctx context.Context, pairingID, verifyCode string) (NodePairingResult, error) {
	resp, err := c.pairingClient.SubmitNodeIMChannelPairingVerifyCodeWithResponse(ctx, pairingID, nodeservicesinternal.IMChannelPairingVerifyRequest{
		VerifyCode: verifyCode,
	})
	if err != nil {
		return NodePairingResult{}, err
	}
	if resp.StatusCode() == http.StatusForbidden {
		return NodePairingResult{}, ErrAirgapBlocked
	}
	if resp.StatusCode() == http.StatusNotFound {
		return NodePairingResult{}, ErrNotFound
	}
	if resp.StatusCode() != http.StatusOK || resp.JSON200 == nil {
		return NodePairingResult{}, fmt.Errorf("submit IM verify code returned HTTP %d", resp.StatusCode())
	}
	return pairingResultFromContract(resp.JSON200), nil
}

// TestChannel verifies credentials for a provider on Node Services without persisting state.
func (c *HTTPNodeClient) TestChannel(ctx context.Context, provider string, credentials, cfg map[string]any) (NodeTestResult, error) {
	req := nodeservicesinternal.InternalIMChannelTestRequest{
		Provider:    nodeservicesinternal.IMChannelProvider(provider),
		Credentials: credentials,
	}
	if len(cfg) > 0 {
		copied := make(map[string]any, len(cfg))
		for k, v := range cfg {
			copied[k] = v
		}
		req.Config = &copied
	}
	resp, err := c.pairingClient.TestNodeIMChannelWithResponse(ctx, req)
	if err != nil {
		return NodeTestResult{}, err
	}
	if resp.StatusCode() == http.StatusForbidden {
		return NodeTestResult{}, ErrAirgapBlocked
	}
	if resp.StatusCode() != http.StatusOK || resp.JSON200 == nil {
		return NodeTestResult{}, fmt.Errorf("test IM channel returned HTTP %d", resp.StatusCode())
	}
	out := NodeTestResult{OK: resp.JSON200.Ok}
	if resp.JSON200.BotId != nil {
		out.BotID = *resp.JSON200.BotId
	}
	if resp.JSON200.BotUsername != nil {
		out.BotUsername = *resp.JSON200.BotUsername
	}
	if resp.JSON200.DisplayLabel != nil {
		out.DisplayLabel = *resp.JSON200.DisplayLabel
	}
	if resp.JSON200.ErrorCode != nil {
		out.ErrorCode = *resp.JSON200.ErrorCode
	}
	if resp.JSON200.Message != nil {
		out.Message = *resp.JSON200.Message
	}
	return out, nil
}

func pairingResultFromContract(r *nodeservicesinternal.InternalIMChannelPairingPollResult) NodePairingResult {
	out := NodePairingResult{
		PairingID: r.PairingId,
		Provider:  string(r.Provider),
		Status:    string(r.Status),
	}
	if r.QrCodeUrl != nil {
		out.QRCodeURL = *r.QrCodeUrl
	}
	if r.ErrorCode != nil {
		out.ErrorCode = *r.ErrorCode
	}
	if r.Credentials != nil {
		out.Credentials = *r.Credentials
	}
	if r.Config != nil {
		out.Config = *r.Config
	}
	return out
}
