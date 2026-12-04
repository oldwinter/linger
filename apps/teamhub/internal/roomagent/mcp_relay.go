package roomagent

import (
	"context"
	"fmt"
	"net/http"

	agentapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

// LocalMCPRelayManagement revokes active Local MCP Relay routes on Node
// Services when an external MCP server is deleted, disabled, or rotated.
type LocalMCPRelayManagement interface {
	RevokeLocalMCPRelay(ctx context.Context, mcpServerID string) (int, error)
}

// RevokeLocalMCPRelay asks Agent Service to immediately invalidate every
// active Local MCP Relay route for mcpServerID and cancel in-flight streams.
func (g *HTTPGateway) RevokeLocalMCPRelay(ctx context.Context, mcpServerID string) (int, error) {
	if g == nil || g.client == nil || mcpServerID == "" {
		return 0, nil
	}
	resp, err := g.client.RevokeLocalMcpRelayWithResponse(ctx, agentapi.InternalRevokeLocalMcpRelayRequest{
		McpServerId: mcpServerID,
	})
	if err != nil {
		return 0, fmt.Errorf("revoke Local MCP Relay: %w", err)
	}
	if resp.StatusCode() != http.StatusOK || resp.JSON200 == nil {
		return 0, fmt.Errorf("revoke Local MCP Relay: unexpected status %d", resp.StatusCode())
	}
	return resp.JSON200.RevokedCount, nil
}
