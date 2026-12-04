package agentconnectedapps

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

// NativeToolkit serves the tools of a toolkit TeamHub runs itself rather than
// through Composio. Its tools are admitted, confirmed and logged exactly like
// Composio's: only the call that reaches the provider differs.
type NativeToolkit interface {
	// Toolkit is the toolkit slug its connections record.
	Toolkit() string
	// Owns reports whether slug is one of its tools.
	Owns(slug string) bool
	GetTool(ctx context.Context, slug, version string) (composio.Tool, error)
	ExecuteTool(ctx context.Context, upstreamID, slug, version string, arguments map[string]any) (composio.ToolExecution, error)
	ConnectionStatus(ctx context.Context, upstreamID string) (composio.ConnectionStatus, error)
}

// NativeToolkitSelection is one dynamically selected native toolkit bound to a
// specific (tenant, account, app) execution route (for example Direct Google
// OAuth when effective_auth_mode is "direct_oauth").
type NativeToolkitSelection interface {
	NativeToolkit
	// AuthMode names the active authentication mode (for example "direct_oauth").
	AuthMode() string
	// IsVirtualConnection reports whether connectionID is synthesized by this
	// native selector rather than backed by an external_connections row.
	IsVirtualConnection(connectionID string) bool
	// SearchTools discovers tools exposed by this native toolkit without
	// calling Composio.
	SearchTools(ctx context.Context, query string, limit int) ([]composio.Tool, error)
	// ClassifyTool returns the native toolkit's minimum required risk tier for
	// slug. The service takes the stricter of its own classification and this
	// tier so a native route never downgrades security guardrails.
	ClassifyTool(slug string, arguments map[string]any) toolTier
	// PrepareConfirmation builds the tamper-evident confirmation payload
	// persisted with the Sponsor approval card for a held native write.
	PrepareConfirmation(ctx context.Context, connection externalsource.AgentToolConnection, slug string, arguments map[string]any, draft *directgoogle.DraftSnapshot) (json.RawMessage, error)
	// ExecuteConfirmedTool re-verifies the persisted SHA-256 action and draft
	// locks and dispatches the Sponsor-approved mutation through the native
	// backend.
	ExecuteConfirmedTool(ctx context.Context, connection externalsource.AgentToolConnection, slug string, expectedArgs map[string]any, stored json.RawMessage, currentDraft *directgoogle.DraftSnapshot) (composio.ToolExecution, error)
}

// NativeToolkitSelector dynamically resolves whether a (tenant, account, app)
// call should route through a native backend instead of Composio, and exposes
// virtual connections for accounts that use native auth without Composio rows.
type NativeToolkitSelector interface {
	// Select returns a bound NativeToolkitSelection when (tenantID, accountID,
	// appKey, connectionID) routes natively. Returning (nil, false, nil) leaves
	// routing to the default provider (Composio).
	Select(ctx context.Context, tenantID, accountID, appKey, connectionID string) (NativeToolkitSelection, bool, error)
	// ListConnections returns virtual connections available natively for
	// (tenantID, accountID, agentActorID) matching optional connectionID/appKey
	// filters.
	ListConnections(ctx context.Context, tenantID, accountID, agentActorID, connectionID, appKey string) ([]externalsource.AgentToolConnection, error)
	// ResolveConnection resolves a virtual native connection by ID for
	// (tenantID, accountID, agentActorID). Returning (zero, false, nil) means
	// connectionID does not belong to this selector.
	ResolveConnection(ctx context.Context, tenantID, accountID, agentActorID, connectionID string) (externalsource.AgentToolConnection, bool, error)
}

// WithNativeToolkit routes native's tools and connections to it and every
// other call to provider.
func WithNativeToolkit(provider ToolProvider, native NativeToolkit) ToolProvider {
	return routedProvider{ToolProvider: provider, native: native}
}

type routedProvider struct {
	ToolProvider
	native NativeToolkit
}

var (
	errNoFileUpload  = errors.New("the connected app provider stages no files")
	errNoGmailDrafts = errors.New("the connected app provider saves no Gmail drafts")
)

func (p routedProvider) GetTool(ctx context.Context, slug, version string) (composio.Tool, error) {
	if p.native.Owns(slug) {
		return p.native.GetTool(ctx, slug, version)
	}
	return p.ToolProvider.GetTool(ctx, slug, version)
}

func (p routedProvider) ExecuteTool(ctx context.Context, upstreamID, userID, slug, version string, arguments map[string]any) (composio.ToolExecution, error) {
	if p.native.Owns(slug) {
		return p.native.ExecuteTool(ctx, upstreamID, slug, version, arguments)
	}
	return p.ToolProvider.ExecuteTool(ctx, upstreamID, userID, slug, version, arguments)
}

func (p routedProvider) GetConnectionStatusForToolkit(ctx context.Context, upstreamID, toolkit string) (composio.ConnectionStatus, error) {
	if toolkit == p.native.Toolkit() {
		return p.native.ConnectionStatus(ctx, upstreamID)
	}
	return p.ToolProvider.GetConnectionStatusForToolkit(ctx, upstreamID, toolkit)
}

// RequestFileUpload stages files with Composio; native tools take theirs in
// their arguments.
func (p routedProvider) RequestFileUpload(ctx context.Context, request composio.FileUploadRequest) (composio.FileUploadTarget, error) {
	if uploader, ok := p.ToolProvider.(fileUploadProvider); ok {
		return uploader.RequestFileUpload(ctx, request)
	}
	return composio.FileUploadTarget{}, errNoFileUpload
}

// nativeDraftSaver saves a whole message as a draft on a native toolkit's
// connection, for an Agent's canvas draft.
type nativeDraftSaver interface {
	SaveDraftRaw(ctx context.Context, upstreamID, draftID string, raw []byte) (string, error)
}

func (p routedProvider) SaveDraftRaw(ctx context.Context, upstreamID, draftID string, raw []byte) (string, error) {
	if saver, ok := p.native.(nativeDraftSaver); ok {
		return saver.SaveDraftRaw(ctx, upstreamID, draftID, raw)
	}
	return "", errNoGmailDrafts
}

func (p routedProvider) SaveGmailDraft(ctx context.Context, connectedAccountID, draftID, raw string) (composio.GmailDraft, error) {
	if drafts, ok := p.ToolProvider.(gmailDraftProvider); ok {
		return drafts.SaveGmailDraft(ctx, connectedAccountID, draftID, raw)
	}
	return composio.GmailDraft{}, errNoGmailDrafts
}

func (p routedProvider) SaveOutlookDraft(ctx context.Context, accountID, draftID string, message composio.OutlookDraftMessage) (composio.GmailDraft, error) {
	if drafts, ok := p.ToolProvider.(outlookDraftProvider); ok {
		return drafts.SaveOutlookDraft(ctx, accountID, draftID, message)
	}
	return composio.GmailDraft{}, errors.New("the connected app provider saves no Outlook drafts")
}
