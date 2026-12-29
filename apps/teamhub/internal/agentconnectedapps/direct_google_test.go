package agentconnectedapps

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type staticComposioLister struct {
	mu          sync.Mutex
	connections map[string][]externalsource.Connection
}

func (l *staticComposioLister) ListConnections(_ context.Context, accountID string) ([]externalsource.Connection, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]externalsource.Connection(nil), l.connections[accountID]...), nil
}

type stubDirectGoogleResolver struct {
	target directgoogle.ComputerTarget
	err    error
}

func (r stubDirectGoogleResolver) ResolveOnlineComputer(_ context.Context, tenantID, _, _ string) (directgoogle.ComputerTarget, error) {
	if r.err != nil {
		return directgoogle.ComputerTarget{}, r.err
	}
	if r.target.TenantID != "" && r.target.TenantID != tenantID {
		return directgoogle.ComputerTarget{}, directgoogle.ErrForbidden
	}
	return r.target, nil
}

type recordingDirectGoogleTransport struct {
	mu       sync.Mutex
	requests []directgoogle.RPCRequest
	handler  func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error)
}

func (t *recordingDirectGoogleTransport) Execute(_ context.Context, req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
	t.mu.Lock()
	t.requests = append(t.requests, req)
	handler := t.handler
	t.mu.Unlock()
	return handler(req)
}

func (t *recordingDirectGoogleTransport) snapshotRequests() []directgoogle.RPCRequest {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]directgoogle.RPCRequest(nil), t.requests...)
}

type countingComposioProvider struct {
	searchCalls  atomic.Int32
	getToolCalls atomic.Int32
	executeCalls atomic.Int32
	statusCalls  atomic.Int32

	mu               sync.Mutex
	executedSlugs    []string
	toolsByToolkit   map[string][]composio.Tool
	failOnUnexpected bool
	t                *testing.T
}

func (p *countingComposioProvider) SearchTools(_ context.Context, req composio.ToolSearchRequest) ([]composio.Tool, error) {
	p.searchCalls.Add(1)
	if p.failOnUnexpected && p.t != nil {
		p.t.Errorf("unexpected Composio SearchTools call for toolkit %q", req.ToolkitSlug)
	}
	return p.toolsByToolkit[req.ToolkitSlug], nil
}

func (p *countingComposioProvider) GetTool(_ context.Context, slug, version string) (composio.Tool, error) {
	p.getToolCalls.Add(1)
	if p.failOnUnexpected && p.t != nil {
		p.t.Errorf("unexpected Composio GetTool call for %s@%s", slug, version)
	}
	tk := "gmail"
	switch {
	case strings.HasPrefix(slug, "GOOGLECALENDAR_"):
		tk = "googlecalendar"
	case strings.HasPrefix(slug, "GOOGLEDRIVE_"):
		tk = "googledrive"
	}
	built := composio.Tool{
		Slug:            slug,
		Version:         version,
		Name:            slug,
		InputParameters: map[string]any{"type": "object"},
	}
	built.Toolkit.Slug = tk
	return built, nil
}

func (p *countingComposioProvider) ExecuteTool(_ context.Context, _, _, slug, _ string, _ map[string]any) (composio.ToolExecution, error) {
	p.executeCalls.Add(1)
	p.mu.Lock()
	p.executedSlugs = append(p.executedSlugs, slug)
	p.mu.Unlock()
	if p.failOnUnexpected && p.t != nil {
		p.t.Errorf("unexpected Composio ExecuteTool call for %s", slug)
	}
	return composio.ToolExecution{
		Successful: true,
		Data:       map[string]any{"provider": "composio", "slug": slug},
	}, nil
}

func (p *countingComposioProvider) GetConnectionStatusForToolkit(_ context.Context, _, toolkit string) (composio.ConnectionStatus, error) {
	p.statusCalls.Add(1)
	if p.failOnUnexpected && p.t != nil {
		p.t.Errorf("unexpected Composio GetConnectionStatusForToolkit call for %q", toolkit)
	}
	return composio.ConnectionActive, nil
}

func (p *countingComposioProvider) GetDiscordChannelGuild(context.Context, string, string) (string, error) {
	return "", errors.New("unexpected Discord lookup")
}

func (p *countingComposioProvider) totalCalls() int32 {
	return p.searchCalls.Load() + p.getToolCalls.Load() + p.executeCalls.Load() + p.statusCalls.Load()
}

func newDirectGoogleTestBox(t *testing.T) *secretbox.Box {
	t.Helper()
	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 31)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(rawKey))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	return box
}

func seedDirectGoogleFixture(
	t *testing.T,
	now time.Time,
	authMode httpapi.GoogleAuthMode,
	scopes []httpapi.GoogleDirectOAuthScope,
	composioProviders []string,
	handler func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error),
) (*directgoogle.Service, *recordingDirectGoogleTransport) {
	t.Helper()
	ctx := context.Background()
	repo := directgoogle.NewMemoryRepository()
	repo.GrantMember("tenant_1", "acct_owner")

	var lister directgoogle.ComposioConnectionLister
	if len(composioProviders) > 0 {
		conns := make([]externalsource.Connection, 0, len(composioProviders))
		for _, provider := range composioProviders {
			conns = append(conns, externalsource.Connection{
				ID:       "conn_" + provider,
				Provider: provider,
				Status:   "active",
			})
		}
		lister = &staticComposioLister{
			connections: map[string][]externalsource.Connection{"acct_owner": conns},
		}
	}

	svc := directgoogle.NewWithRepository(repo, newDirectGoogleTestBox(t), lister, slog.New(slog.DiscardHandler))
	svc.SetClock(func() time.Time { return now })

	if len(scopes) > 0 {
		syntheticSecret := strings.Join([]string{"dg", "route", "sec", "01"}, "-")
		status := httpapi.GoogleDirectOAuthStatusConnected
		email := "owner@example.test"
		exp := now.Add(time.Hour)
		if _, err := svc.SaveConfig(ctx, "tenant_1", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
			ClientId:       "111222333444-route.apps.googleusercontent.com",
			ClientSecret:   &syntheticSecret,
			AuthMode:       &authMode,
			Scopes:         scopes,
			Status:         &status,
			AccountEmail:   &email,
			TokenExpiresAt: &exp,
		}); err != nil {
			t.Fatalf("SaveConfig: %v", err)
		}
	}

	transport := &recordingDirectGoogleTransport{handler: handler}
	resolver := stubDirectGoogleResolver{
		target: directgoogle.ComputerTarget{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_owner",
			ComputerID:   "comp_1",
		},
	}
	svc.SetRPCBridge(directgoogle.NewRPCBridge(svc, resolver, transport, slog.New(slog.DiscardHandler)))
	return svc, transport
}

func makeGmailDraftPayload(to, subject, bodyText string) map[string]any {
	return map[string]any{
		"id": "draft_42",
		"message": map[string]any{
			"id": "msg_draft_42",
			"payload": map[string]any{
				"mimeType": "text/plain",
				"headers": []any{
					map[string]any{"name": "To", "value": to},
					map[string]any{"name": "Subject", "value": subject},
				},
				"body": map[string]any{
					"data": base64.RawURLEncoding.EncodeToString([]byte(bodyText)),
				},
			},
		},
	}
}

func TestDirectGoogleRoutingExecutesReadOnlyWithoutTouchingComposio(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)
	exp := fixedNow.Add(time.Hour)

	directSvc, transport := seedDirectGoogleFixture(
		t,
		fixedNow,
		directgoogle.AuthModeDirectOAuth,
		[]httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeCalendarReadonly,
			httpapi.GoogleDirectOAuthScopeDriveReadonly,
		},
		nil,
		func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
			return directgoogle.RPCResponse{
				Action: req.Action,
				Result: map[string]any{
					"route":  "direct_google_daemon",
					"action": req.Action,
				},
				TokenHealth: &directgoogle.TokenHealthSnapshot{
					Configured:      true,
					Connected:       true,
					TokenHealthy:    true,
					HasRefreshToken: true,
					AccountEmail:    "owner@example.test",
					TokenExpiresAt:  &exp,
					ObservedAt:      &fixedNow,
				},
			}, nil
		},
	)

	composioProvider := &countingComposioProvider{failOnUnexpected: true, t: t}
	svc := &Service{
		provider: composioProvider,
		logger:   slog.New(slog.DiscardHandler),
	}
	svc.RegisterNativeToolkitSelector(NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler)))

	ctx := withRouteTenantID(t.Context(), "tenant_1")

	cases := []struct {
		name       string
		conn       externalsource.AgentToolConnection
		slug       string
		version    string
		args       map[string]any
		wantAction string
	}{
		{
			name: "gmail fetch emails via virtual connection",
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleGmailConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: DirectGoogleGmailConnectionID,
			},
			slug: "GMAIL_FETCH_EMAILS", version: "20261015_00",
			args: map[string]any{"q": "is:unread", "max_results": 5}, wantAction: directgoogle.ActionGmailList,
		},
		{
			name: "gmail list messages alias",
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleGmailConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: DirectGoogleGmailConnectionID,
			},
			slug: "GMAIL_LIST_MESSAGES", version: "20261015_00",
			args: map[string]any{"query": "from:boss"}, wantAction: directgoogle.ActionGmailList,
		},
		{
			name: "gmail search alias",
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleGmailConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: DirectGoogleGmailConnectionID,
			},
			slug: "GMAIL_SEARCH", version: "20261015_00",
			args: map[string]any{"query": "invoice"}, wantAction: directgoogle.ActionGmailList,
		},
		{
			name: "gmail get message alias",
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleGmailConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: DirectGoogleGmailConnectionID,
			},
			slug: "GMAIL_GET_MESSAGE", version: "20261015_00",
			args: map[string]any{"message_id": "msg_1"}, wantAction: directgoogle.ActionGmailGet,
		},
		{
			name: "calendar list events",
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleCalendarConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "google_calendar", ToolkitSlug: "googlecalendar", UpstreamConnectionID: DirectGoogleCalendarConnectionID,
			},
			slug: "GOOGLECALENDAR_EVENTS_LIST", version: "20261010_00",
			args: map[string]any{"calendar_id": "primary"}, wantAction: directgoogle.ActionCalendarListEvents,
		},
		{
			name: "drive list files",
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleDriveConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "googledrive", ToolkitSlug: "googledrive", UpstreamConnectionID: DirectGoogleDriveConnectionID,
			},
			slug: "GOOGLEDRIVE_LIST_FILES", version: "20261001_00",
			args: map[string]any{"query": "name contains 'Q4'"}, wantAction: directgoogle.ActionDriveListFiles,
		},
		{
			name: "drive find file with existing connection ID",
			conn: externalsource.AgentToolConnection{
				ID: "external_connection_drive_1", AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "googledrive", ToolkitSlug: "googledrive", UpstreamConnectionID: "ca_drive_1",
			},
			slug: "GOOGLEDRIVE_FIND_FILE", version: "20261001_00",
			args: map[string]any{"q": "trashed = false", "pageSize": 10}, wantAction: directgoogle.ActionDriveListFiles,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, err := svc.execute(ctx, ExecuteInput{
				ConnectionID: tc.conn.ID,
				ToolSlug:     tc.slug,
				ToolVersion:  tc.version,
				Arguments:    tc.args,
			}, func(context.Context) (externalsource.AgentToolConnection, error) {
				return tc.conn, nil
			})
			if err != nil {
				t.Fatalf("execute(%s) error: %v", tc.slug, err)
			}
			if res.Confirmation != nil {
				t.Fatalf("read-only %s unexpectedly held for confirmation", tc.slug)
			}
			data, ok := res.Data.(map[string]any)
			if !ok || data["route"] != "direct_google_daemon" || data["action"] != tc.wantAction {
				t.Fatalf("unexpected data for %s: %#v", tc.slug, res.Data)
			}
		})
	}

	if got := composioProvider.totalCalls(); got != 0 {
		t.Fatalf("expected 0 Composio calls in direct_oauth mode, got %d", got)
	}
	if reqs := transport.snapshotRequests(); len(reqs) != len(cases) {
		t.Fatalf("expected %d RPCBridge requests, got %d", len(cases), len(reqs))
	}

	// Verify read-only execution also works when Composio ToolProvider is completely nil.
	nilComposioSvc := &Service{logger: slog.New(slog.DiscardHandler)}
	nilComposioSvc.RegisterNativeToolkitSelector(NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler)))
	gmailConn := externalsource.AgentToolConnection{
		ID: DirectGoogleGmailConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
		AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: DirectGoogleGmailConnectionID,
	}
	res, err := nilComposioSvc.execute(ctx, ExecuteInput{
		ConnectionID: gmailConn.ID,
		ToolSlug:     "GMAIL_GET_PROFILE",
		ToolVersion:  "20261015_00",
		Arguments:    map[string]any{},
	}, func(context.Context) (externalsource.AgentToolConnection, error) {
		return gmailConn, nil
	})
	if err != nil || res.Confirmation != nil {
		t.Fatalf("expected nil-Composio Direct Google call to succeed, got res=%+v err=%v", res, err)
	}
}

func TestDirectGoogleCoexistenceKeepsComposioModeUnchanged(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)

	t.Run("composio preferred mode never calls RPCBridge", func(t *testing.T) {
		directSvc, transport := seedDirectGoogleFixture(
			t,
			fixedNow,
			directgoogle.AuthModeComposio,
			[]httpapi.GoogleDirectOAuthScope{
				httpapi.GoogleDirectOAuthScopeGmailReadonly,
				httpapi.GoogleDirectOAuthScopeCalendarReadonly,
			},
			[]string{"gmail", "google_calendar"},
			func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
				t.Errorf("unexpected Direct Google RPC call %q when auth_mode=composio", req.Action)
				return directgoogle.RPCResponse{}, nil
			},
		)
		composioProvider := &countingComposioProvider{
			toolsByToolkit: map[string][]composio.Tool{
				"gmail": {tool("GMAIL_FETCH_EMAILS", "gmail")},
			},
		}
		svc := &Service{
			provider: composioProvider,
			logger:   slog.New(slog.DiscardHandler),
		}
		svc.RegisterNativeToolkitSelector(NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler)))

		ctx := withRouteTenantID(t.Context(), "tenant_1")
		conn := externalsource.AgentToolConnection{
			ID: "external_connection_gmail_1", AccountID: "acct_owner", AgentActorID: "actor_agent",
			AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_gmail_1", UserID: "usr_1",
		}
		res, err := svc.execute(ctx, ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     "GMAIL_FETCH_EMAILS",
			ToolVersion:  "20261015_00",
			Arguments:    map[string]any{"q": "inbox"},
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return conn, nil
		})
		if err != nil {
			t.Fatalf("Composio execute failed: %v", err)
		}
		data, _ := res.Data.(map[string]any)
		if data["provider"] != "composio" {
			t.Fatalf("expected Composio execution data, got %#v", res.Data)
		}
		if len(transport.snapshotRequests()) != 0 {
			t.Fatalf("expected 0 Direct Google RPC requests in composio mode, got %d", len(transport.snapshotRequests()))
		}
		if composioProvider.executeCalls.Load() != 1 {
			t.Fatalf("expected 1 Composio execute call, got %d", composioProvider.executeCalls.Load())
		}
	})

	t.Run("mixed per-service coexistence routes gmail direct and calendar composio", func(t *testing.T) {
		directSvc, transport := seedDirectGoogleFixture(
			t,
			fixedNow,
			directgoogle.AuthModeDirectOAuth,
			[]httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
			[]string{"gmail", "google_calendar"},
			func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
				return directgoogle.RPCResponse{
					Action: req.Action,
					Result: map[string]any{"provider": "direct_oauth", "action": req.Action},
				}, nil
			},
		)
		composioProvider := &countingComposioProvider{}
		svc := &Service{
			provider: composioProvider,
			logger:   slog.New(slog.DiscardHandler),
		}
		svc.RegisterNativeToolkitSelector(NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler)))

		ctx := withRouteTenantID(t.Context(), "tenant_1")

		gmailConn := externalsource.AgentToolConnection{
			ID: "external_connection_gmail", AccountID: "acct_owner", AgentActorID: "actor_agent",
			AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_gmail",
		}
		calConn := externalsource.AgentToolConnection{
			ID: "external_connection_cal", AccountID: "acct_owner", AgentActorID: "actor_agent",
			AppKey: "google_calendar", ToolkitSlug: "googlecalendar", UpstreamConnectionID: "ca_cal",
		}

		gmailRes, err := svc.execute(ctx, ExecuteInput{
			ConnectionID: gmailConn.ID,
			ToolSlug:     "GMAIL_FETCH_EMAILS",
			ToolVersion:  "20261015_00",
			Arguments:    map[string]any{},
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return gmailConn, nil
		})
		if err != nil {
			t.Fatalf("gmail direct execute failed: %v", err)
		}
		if data, _ := gmailRes.Data.(map[string]any); data["provider"] != "direct_oauth" {
			t.Fatalf("expected gmail to route via direct_oauth, got %#v", gmailRes.Data)
		}

		calRes, err := svc.execute(ctx, ExecuteInput{
			ConnectionID: calConn.ID,
			ToolSlug:     "GOOGLECALENDAR_EVENTS_LIST",
			ToolVersion:  "20261010_00",
			Arguments:    map[string]any{},
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return calConn, nil
		})
		if err != nil {
			t.Fatalf("calendar composio execute failed: %v", err)
		}
		if data, _ := calRes.Data.(map[string]any); data["provider"] != "composio" {
			t.Fatalf("expected google_calendar to remain on composio, got %#v", calRes.Data)
		}

		if len(transport.snapshotRequests()) != 1 || transport.snapshotRequests()[0].Action != directgoogle.ActionGmailList {
			t.Fatalf("unexpected Direct Google RPC traffic: %+v", transport.snapshotRequests())
		}
		if composioProvider.executeCalls.Load() != 1 {
			t.Fatalf("expected exactly 1 Composio execute call for calendar, got %d", composioProvider.executeCalls.Load())
		}
	})
}

func TestDirectGoogleDiscoveryAndVirtualConnectionsWithoutComposio(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)

	directSvc, _ := seedDirectGoogleFixture(
		t,
		fixedNow,
		directgoogle.AuthModeDirectOAuth,
		[]httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeCalendarReadonly,
			httpapi.GoogleDirectOAuthScopeDriveReadonly,
		},
		nil,
		func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
			return directgoogle.RPCResponse{Action: req.Action, Result: map[string]any{}}, nil
		},
	)

	selector := NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler))
	svc := &Service{logger: slog.New(slog.DiscardHandler)}
	svc.RegisterNativeToolkitSelector(selector)

	ctx := withRouteTenantID(t.Context(), "tenant_1")

	// Merging with no Composio connections synthesizes all 3 Direct Google virtual connections.
	merged, err := svc.mergeVirtualNativeConnections(ctx, "tenant_1", "acct_owner", "actor_agent", "", "", nil)
	if err != nil {
		t.Fatalf("mergeVirtualNativeConnections: %v", err)
	}
	if len(merged) != 3 {
		t.Fatalf("expected 3 virtual Direct Google connections, got %+v", merged)
	}

	// Merging when a Composio gmail row already exists must not duplicate gmail.
	existing := []externalsource.AgentToolConnection{{
		ID: "external_connection_gmail_1", AppKey: "gmail", ToolkitSlug: "gmail", AccountID: "acct_owner",
	}}
	deduped, err := svc.mergeVirtualNativeConnections(ctx, "tenant_1", "acct_owner", "actor_agent", "", "", existing)
	if err != nil {
		t.Fatalf("mergeVirtualNativeConnections dedupe: %v", err)
	}
	if len(deduped) != 3 {
		t.Fatalf("expected 3 deduplicated connections (1 existing gmail + 2 virtual), got %+v", deduped)
	}

	// Active filtering and tool discovery succeed with provider == nil (no Composio key).
	active, err := svc.filterActiveConnections(ctx, merged)
	if err != nil || len(active) != 3 {
		t.Fatalf("filterActiveConnections = (%d, %v), want 3 active", len(active), err)
	}
	tools, err := svc.searchTools(ctx, active, "list", 10)
	if err != nil || len(tools) == 0 {
		t.Fatalf("searchTools failed without Composio: tools=%d err=%v", len(tools), err)
	}
	seenApps := map[string]bool{}
	for _, found := range tools {
		seenApps[found.AppKey] = true
	}
	if !seenApps["gmail"] || !seenApps["google_calendar"] || !seenApps["googledrive"] {
		t.Fatalf("expected tools discovered across gmail, google_calendar, googledrive; got %+v", seenApps)
	}
}

func TestDirectGoogleStrictConfirmationCardAndDraftDigestLock(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)
	exp := fixedNow.Add(time.Hour)

	var draftMu sync.Mutex
	currentDraftBody := "Original approved draft content."
	currentDraftTo := "bob@example.test"

	directSvc, transport := seedDirectGoogleFixture(
		t,
		fixedNow,
		directgoogle.AuthModeDirectOAuth,
		[]httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeGmailCompose,
			httpapi.GoogleDirectOAuthScopeCalendarEvents,
		},
		nil,
		func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
			health := &directgoogle.TokenHealthSnapshot{
				Configured:      true,
				Connected:       true,
				TokenHealthy:    true,
				HasRefreshToken: true,
				AccountEmail:    "owner@example.test",
				TokenExpiresAt:  &exp,
				ObservedAt:      &fixedNow,
			}
			if req.Action == directgoogle.ActionGmailGetDraft {
				draftMu.Lock()
				payload := makeGmailDraftPayload(currentDraftTo, "Launch Plan", currentDraftBody)
				draftMu.Unlock()
				return directgoogle.RPCResponse{Action: req.Action, Result: payload, TokenHealth: health}, nil
			}
			return directgoogle.RPCResponse{
				Action:      req.Action,
				Result:      map[string]any{"sent": true, "action": req.Action},
				TokenHealth: health,
			}, nil
		},
	)

	composioProvider := &countingComposioProvider{failOnUnexpected: true, t: t}
	svc := &Service{
		provider: composioProvider,
		logger:   slog.New(slog.DiscardHandler),
	}
	svc.RegisterNativeToolkitSelector(NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler)))

	ctx := withRouteTenantID(t.Context(), "tenant_1")

	// 1. Calendar create/patch/delete & Gmail send MUST ALL hold under TierConfirmStrict
	// with CanRemember=false EVEN when WritePolicy is WritePolicyAlwaysAllow.
	strictWrites := []struct {
		conn    externalsource.AgentToolConnection
		slug    string
		version string
		args    map[string]any
	}{
		{
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleGmailConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: DirectGoogleGmailConnectionID,
				WritePolicy: externalsource.WritePolicyAlwaysAllow,
			},
			slug: "GMAIL_SEND_EMAIL", version: "20261015_00",
			args: map[string]any{"to": []string{"bob@example.test"}, "subject": "Hi", "body": "Hello Bob"},
		},
		{
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleCalendarConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "google_calendar", ToolkitSlug: "googlecalendar", UpstreamConnectionID: DirectGoogleCalendarConnectionID,
				WritePolicy: externalsource.WritePolicyAlwaysAllow,
			},
			slug: "GOOGLECALENDAR_CREATE_EVENT", version: "20261010_00",
			args: map[string]any{"calendar_id": "primary", "summary": "Team Sync"},
		},
		{
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleCalendarConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "google_calendar", ToolkitSlug: "googlecalendar", UpstreamConnectionID: DirectGoogleCalendarConnectionID,
				WritePolicy: externalsource.WritePolicyAlwaysAllow,
			},
			slug: "GOOGLECALENDAR_PATCH_EVENT", version: "20261010_00",
			args: map[string]any{"calendar_id": "primary", "event_id": "evt_1", "summary": "Updated Sync"},
		},
		{
			conn: externalsource.AgentToolConnection{
				ID: DirectGoogleCalendarConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
				AppKey: "google_calendar", ToolkitSlug: "googlecalendar", UpstreamConnectionID: DirectGoogleCalendarConnectionID,
				WritePolicy: externalsource.WritePolicyAlwaysAllow,
			},
			slug: "GOOGLECALENDAR_DELETE_EVENT", version: "20261010_00",
			args: map[string]any{"calendar_id": "primary", "event_id": "evt_1"},
		},
	}

	for _, tc := range strictWrites {
		res, err := svc.execute(ctx, ExecuteInput{
			ConnectionID: tc.conn.ID,
			ToolSlug:     tc.slug,
			ToolVersion:  tc.version,
			Arguments:    tc.args,
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return tc.conn, nil
		})
		if err != nil {
			t.Fatalf("%s execute error: %v", tc.slug, err)
		}
		if res.Confirmation == nil {
			t.Fatalf("%s MUST be held for Sponsor confirmation even under always_allow", tc.slug)
		}
		if res.Confirmation.Card.CanRemember {
			t.Fatalf("%s confirmation card MUST have CanRemember=false", tc.slug)
		}
	}
	if reqs := transport.snapshotRequests(); len(reqs) != 0 {
		t.Fatalf("strict writes must not issue RPCs before approval; got %+v", reqs)
	}

	// 2. GMAIL_SEND_DRAFT reads live draft via RPCBridge, locks SHA-256 DraftDigest,
	// blocks tampered drafts with ErrDraftChanged, and executes untampered approved draft.
	gmailConn := externalsource.AgentToolConnection{
		ID: DirectGoogleGmailConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
		AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: DirectGoogleGmailConnectionID,
		WritePolicy: externalsource.WritePolicyAlwaysAllow,
	}
	heldDraft, err := svc.execute(ctx, ExecuteInput{
		ConnectionID: gmailConn.ID,
		ToolSlug:     "GMAIL_SEND_DRAFT",
		ToolVersion:  "20261015_00",
		Arguments:    map[string]any{"draft_id": "draft_42"},
	}, func(context.Context) (externalsource.AgentToolConnection, error) {
		return gmailConn, nil
	})
	if err != nil || heldDraft.Confirmation == nil {
		t.Fatalf("GMAIL_SEND_DRAFT hold failed: res=%+v err=%v", heldDraft, err)
	}
	if heldDraft.Confirmation.Card.CanRemember {
		t.Fatal("GMAIL_SEND_DRAFT must have CanRemember=false")
	}
	if heldDraft.Confirmation.Card.Message == nil || heldDraft.Confirmation.Card.Message.Subject != "Launch Plan" ||
		heldDraft.Confirmation.Card.Message.Body != "Original approved draft content." {
		t.Fatalf("confirmation card missing live draft content: %+v", heldDraft.Confirmation.Card.Message)
	}

	// 2a. Mutating the draft between card creation and Sponsor approval MUST block sending!
	draftMu.Lock()
	currentDraftBody = "TAMPERED payload injected after card was posted!"
	draftMu.Unlock()

	status, outcome, _ := svc.executeConfirmedWithConnection(ctx, "dec_tampered_draft", "tenant_1", gmailConn, heldDraft.Confirmation.Action)
	if status != "failed" || !strings.Contains(outcome, "draft changed") {
		t.Fatalf("expected tampered draft to fail closed, got status=%q outcome=%q", status, outcome)
	}
	for _, req := range transport.snapshotRequests() {
		if req.Action == directgoogle.ActionGmailSendDraft {
			t.Fatal("tampered draft MUST NEVER dispatch gmail_send_draft RPC")
		}
	}

	// 2b. Even if outer DraftDigest were stripped, directgoogle.RPCBridge.ExecuteConfirmedTool
	// MUST still detect tampering via its own SHA-256 DraftDigest lock (ErrDraftChanged)!
	var strippedAction confirmationAction
	if err := json.Unmarshal(heldDraft.Confirmation.Action, &strippedAction); err != nil {
		t.Fatalf("unmarshal action: %v", err)
	}
	strippedAction.DraftDigest = ""
	strippedBytes, _ := json.Marshal(strippedAction)
	status, outcome, _ = svc.executeConfirmedWithConnection(ctx, "dec_bridge_draft_lock", "tenant_1", gmailConn, strippedBytes)
	if status != "failed" || !strings.Contains(outcome, "draft changed") {
		t.Fatalf("expected RPCBridge ErrDraftChanged when outer DraftDigest omitted, got status=%q outcome=%q", status, outcome)
	}

	// 2c. Tampering stored arguments MUST fail closed with digest mismatch!
	draftMu.Lock()
	currentDraftBody = "Original approved draft content."
	draftMu.Unlock()

	var tamperedAction confirmationAction
	if err := json.Unmarshal(heldDraft.Confirmation.Action, &tamperedAction); err != nil {
		t.Fatalf("unmarshal action: %v", err)
	}
	tamperedAction.Arguments["draft_id"] = "draft_999"
	tamperedBytes, _ := json.Marshal(tamperedAction)
	status, outcome, _ = svc.executeConfirmedWithConnection(ctx, "dec_tampered_args", "tenant_1", gmailConn, tamperedBytes)
	if status != "failed" {
		t.Fatalf("expected tampered arguments to fail closed, got status=%q outcome=%q", status, outcome)
	}
	for _, req := range transport.snapshotRequests() {
		if req.Action == directgoogle.ActionGmailSendDraft {
			t.Fatal("tampered action MUST NEVER dispatch gmail_send_draft RPC")
		}
	}

	// 2d. Untampered Sponsor-approved draft executes once through RPCBridge.ExecuteConfirmedTool.
	status, outcome, data := svc.executeConfirmedWithConnection(ctx, "dec_approved", "tenant_1", gmailConn, heldDraft.Confirmation.Action)
	if status != "succeeded" || outcome != "" {
		t.Fatalf("approved untampered draft failed: status=%q outcome=%q", status, outcome)
	}
	if respMap, _ := data.(map[string]any); respMap["sent"] != true {
		t.Fatalf("expected sent confirmation data, got %#v", data)
	}

	sendCount := 0
	for _, req := range transport.snapshotRequests() {
		if req.Action == directgoogle.ActionGmailSendDraft {
			sendCount++
		}
	}
	if sendCount != 1 {
		t.Fatalf("expected exactly 1 gmail_send_draft RPC after approval, got %d", sendCount)
	}
	if composioProvider.totalCalls() != 0 {
		t.Fatalf("expected 0 Composio calls across entire Direct Google confirmation flow, got %d", composioProvider.totalCalls())
	}

	// 2e. Deleting Direct Google config (or switching effective auth mode to
	// composio) after confirmation card creation MUST fail closed.
	coexSvc, _ := seedDirectGoogleFixture(
		t,
		fixedNow,
		directgoogle.AuthModeDirectOAuth,
		[]httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailCompose},
		[]string{"gmail"},
		func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
			return directgoogle.RPCResponse{Action: req.Action, Result: map[string]any{"sent": true}}, nil
		},
	)
	coexComposio := &countingComposioProvider{failOnUnexpected: true, t: t}
	coexAgentSvc := &Service{provider: coexComposio, logger: slog.New(slog.DiscardHandler)}
	coexAgentSvc.RegisterNativeToolkitSelector(NewDirectGoogleToolkitSelector(coexSvc, slog.New(slog.DiscardHandler)))

	coexConn := externalsource.AgentToolConnection{
		ID: "external_connection_gmail_coex", AccountID: "acct_owner", AgentActorID: "actor_agent",
		AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_gmail_coex",
	}
	coexHeld, err := coexAgentSvc.execute(ctx, ExecuteInput{
		ConnectionID: coexConn.ID,
		ToolSlug:     "GMAIL_SEND_EMAIL",
		ToolVersion:  "20261015_00",
		Arguments:    map[string]any{"to": []string{"bob@example.test"}, "subject": "Drift Test", "body": "Hello"},
	}, func(context.Context) (externalsource.AgentToolConnection, error) {
		return coexConn, nil
	})
	if err != nil || coexHeld.Confirmation == nil {
		t.Fatalf("coex hold failed: res=%+v err=%v", coexHeld, err)
	}
	composioMode := directgoogle.AuthModeComposio
	statusConnected := httpapi.GoogleDirectOAuthStatusConnected
	if _, err := coexSvc.SaveConfig(ctx, "tenant_1", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId: "111222333444-route.apps.googleusercontent.com",
		AuthMode: &composioMode,
		Scopes:   []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailCompose},
		Status:   &statusConnected,
	}); err != nil {
		t.Fatalf("switch auth mode: %v", err)
	}
	status, outcome, _ = coexAgentSvc.executeConfirmedWithConnection(ctx, "dec_mode_drift", "tenant_1", coexConn, coexHeld.Confirmation.Action)
	if status != "failed" || !strings.Contains(outcome, "authentication mode changed") {
		t.Fatalf("expected auth mode drift to fail closed, got status=%q outcome=%q", status, outcome)
	}
	if coexComposio.totalCalls() != 0 {
		t.Fatalf("auth mode drift must never fall through to Composio; got %d calls", coexComposio.totalCalls())
	}
	_ = directSvc
}

func TestDirectGooglePreservesExternalAttributionWatermarkAndStrictConfirm(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)

	directSvc, transport := seedDirectGoogleFixture(
		t,
		fixedNow,
		directgoogle.AuthModeDirectOAuth,
		[]httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeGmailCompose,
		},
		nil,
		func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
			return directgoogle.RPCResponse{
				Action: req.Action,
				Result: map[string]any{"ok": true, "dispatched_body": req.Arguments["body"]},
			}, nil
		},
	)

	composioProvider := &countingComposioProvider{failOnUnexpected: true, t: t}
	svc := &Service{
		provider:            composioProvider,
		externalAttribution: stubAttributionResolver{},
		logger:              slog.New(slog.DiscardHandler),
	}
	svc.RegisterNativeToolkitSelector(NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler)))

	ctx := withRouteTenantID(t.Context(), "tenant_1")
	gmailConn := externalsource.AgentToolConnection{
		ID: DirectGoogleGmailConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
		AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: DirectGoogleGmailConnectionID,
		WritePolicy: externalsource.WritePolicyAlwaysAllow,
	}
	attr := ExternalAttribution{
		ExternalNonOwner: true,
		AskerDisplayName: "Alice",
		AgentDisplayName: "OpsBot",
	}

	// Even GMAIL_CREATE_EMAIL_DRAFT (normally TierDirectWrite) MUST be escalated
	// to TierConfirmStrict and watermarked when triggered by a non-Owner external asker!
	for _, tc := range []struct {
		slug       string
		wantAction string
	}{
		{slug: "GMAIL_CREATE_EMAIL_DRAFT", wantAction: directgoogle.ActionGmailCreateDraft},
		{slug: "GMAIL_SEND_EMAIL", wantAction: directgoogle.ActionGmailSendEmail},
	} {
		held, err := svc.executeWithAttribution(ctx, ExecuteInput{
			ConnectionID: gmailConn.ID,
			ToolSlug:     tc.slug,
			ToolVersion:  "20261015_00",
			Arguments: map[string]any{
				"recipient_email": "partner@example.test",
				"subject":         "Status Update",
				"body":            "Deployment completed.",
			},
		}, &attr, func(context.Context) (externalsource.AgentToolConnection, error) {
			return gmailConn, nil
		})
		if err != nil {
			t.Fatalf("%s executeWithAttribution error: %v", tc.slug, err)
		}
		if held.Confirmation == nil || held.Confirmation.Card.CanRemember {
			t.Fatalf("%s must hold with CanRemember=false for external non-owner", tc.slug)
		}

		// Approve and verify watermarked body arrives at the Local Computer Daemon!
		status, outcome, data := svc.executeConfirmedWithConnection(ctx, "dec_ext_"+tc.slug, "tenant_1", gmailConn, held.Confirmation.Action)
		if status != "succeeded" || outcome != "" {
			t.Fatalf("%s confirmed execution failed: status=%q outcome=%q", tc.slug, status, outcome)
		}
		respMap, _ := data.(map[string]any)
		body, _ := respMap["dispatched_body"].(string)
		if !strings.HasSuffix(body, "\n\nasked by Alice via OpsBot") {
			t.Fatalf("%s lost external attribution watermark on Daemon dispatch: %q", tc.slug, body)
		}
	}

	if composioProvider.totalCalls() != 0 {
		t.Fatalf("expected 0 Composio calls, got %d", composioProvider.totalCalls())
	}
	if len(transport.snapshotRequests()) != 2 {
		t.Fatalf("expected 2 confirmed RPC dispatches, got %d", len(transport.snapshotRequests()))
	}
}

func TestDirectGoogleConcurrentRoutingRaceSafety(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)

	directSvc, _ := seedDirectGoogleFixture(
		t,
		fixedNow,
		directgoogle.AuthModeDirectOAuth,
		[]httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeDriveReadonly,
		},
		[]string{"google_calendar"},
		func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
			return directgoogle.RPCResponse{
				Action: req.Action,
				Result: map[string]any{"ok": true},
			}, nil
		},
	)

	composioProvider := &countingComposioProvider{}
	svc := &Service{
		provider: composioProvider,
		logger:   slog.New(slog.DiscardHandler),
	}
	svc.RegisterNativeToolkitSelector(NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler)))

	ctx := withRouteTenantID(t.Context(), "tenant_1")
	gmailConn := externalsource.AgentToolConnection{
		ID: DirectGoogleGmailConnectionID, AccountID: "acct_owner", AgentActorID: "actor_agent",
		AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: DirectGoogleGmailConnectionID,
	}
	calConn := externalsource.AgentToolConnection{
		ID: "external_connection_cal", AccountID: "acct_owner", AgentActorID: "actor_agent",
		AppKey: "google_calendar", ToolkitSlug: "googlecalendar", UpstreamConnectionID: "ca_cal",
	}

	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			if _, err := svc.execute(ctx, ExecuteInput{
				ConnectionID: gmailConn.ID, ToolSlug: "GMAIL_FETCH_EMAILS", ToolVersion: "20261015_00", Arguments: map[string]any{},
			}, func(context.Context) (externalsource.AgentToolConnection, error) {
				return gmailConn, nil
			}); err != nil {
				t.Errorf("concurrent direct gmail execute failed: %v", err)
			}
		}()
		go func() {
			defer wg.Done()
			if _, err := svc.execute(ctx, ExecuteInput{
				ConnectionID: calConn.ID, ToolSlug: "GOOGLECALENDAR_EVENTS_LIST", ToolVersion: "20261010_00", Arguments: map[string]any{},
			}, func(context.Context) (externalsource.AgentToolConnection, error) {
				return calConn, nil
			}); err != nil {
				t.Errorf("concurrent composio calendar execute failed: %v", err)
			}
		}()
	}
	wg.Wait()
}

func TestDirectGoogleVirtualConnectionEnforcesPerAgentGrantsAndAlwaysAsk(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)

	directSvc, transport := seedDirectGoogleFixture(
		t,
		fixedNow,
		directgoogle.AuthModeDirectOAuth,
		[]httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeGmailCompose,
			httpapi.GoogleDirectOAuthScopeCalendarReadonly,
			httpapi.GoogleDirectOAuthScopeDriveReadonly,
		},
		nil,
		func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
			return directgoogle.RPCResponse{Action: req.Action, Result: map[string]any{"ok": true}}, nil
		},
	)
	selector := NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler))
	svc := &Service{logger: slog.New(slog.DiscardHandler)}
	svc.RegisterNativeToolkitSelector(selector)

	ctx := withRouteTenantID(t.Context(), "tenant_1")

	// 1. Unauthorized General Agent MUST NEVER receive virtual Direct Google connections
	// (direct_google_gmail / direct_google_google_calendar / direct_google_googledrive).
	if virtualNativeEligibleForAgent("general") {
		t.Fatal("general Agent must not be eligible for implicit virtual Direct Google fallback")
	}
	generalConns, err := svc.mergeVirtualNativeConnectionsWithPolicy(ctx, "tenant_1", "acct_owner", "actor_general", "general", "", "", nil, nil)
	if err != nil {
		t.Fatalf("mergeVirtualNativeConnectionsWithPolicy(general): %v", err)
	}
	if len(generalConns) != 0 {
		t.Fatalf("ungranted general Agent received virtual Direct Google connections: %+v", generalConns)
	}
	if allowed, _ := resolveVirtualNativeGrantPolicy("general", virtualAppGrantState{}); allowed {
		t.Fatal("resolveVirtualNativeGrantPolicy must reject general Agent")
	}

	// 2. AnotherMe with no persisted grants receives virtual connections defaulting
	// to WritePolicyAlwaysAsk (NEVER hardcoded WritePolicyAuto).
	anotherMeConns, err := svc.mergeVirtualNativeConnectionsWithPolicy(ctx, "tenant_1", "acct_owner", "actor_anotherme", "anotherme", "", "", nil, nil)
	if err != nil {
		t.Fatalf("mergeVirtualNativeConnectionsWithPolicy(anotherme): %v", err)
	}
	if len(anotherMeConns) != 3 {
		t.Fatalf("expected 3 virtual connections for AnotherMe, got %d", len(anotherMeConns))
	}
	for _, conn := range anotherMeConns {
		if conn.WritePolicy != externalsource.WritePolicyAlwaysAsk {
			t.Fatalf("virtual connection %s WritePolicy=%q, want %q", conn.ID, conn.WritePolicy, externalsource.WritePolicyAlwaysAsk)
		}
	}

	// 3. GMAIL_CREATE_EMAIL_DRAFT (tierDirectWrite) on a virtual Direct Google
	// connection with default always_ask policy MUST hold for Sponsor confirmation
	// and never dispatch an RPC directly.
	var gmailVirt externalsource.AgentToolConnection
	for _, conn := range anotherMeConns {
		if conn.ID == DirectGoogleGmailConnectionID {
			gmailVirt = conn
			break
		}
	}
	draftRes, err := svc.execute(ctx, ExecuteInput{
		ConnectionID: gmailVirt.ID,
		ToolSlug:     "GMAIL_CREATE_EMAIL_DRAFT",
		ToolVersion:  "20261015_00",
		Arguments: map[string]any{
			"to":      []string{"partner@example.test"},
			"subject": "Draft check",
			"body":    "Must wait for confirmation under always_ask.",
		},
	}, func(context.Context) (externalsource.AgentToolConnection, error) {
		return gmailVirt, nil
	})
	if err != nil {
		t.Fatalf("execute draft under always_ask: %v", err)
	}
	if draftRes.Confirmation == nil {
		t.Fatal("GMAIL_CREATE_EMAIL_DRAFT must hold for Sponsor confirmation under WritePolicyAlwaysAsk")
	}
	if len(transport.snapshotRequests()) != 0 {
		t.Fatalf("expected 0 RPC dispatches while held for always_ask, got %d", len(transport.snapshotRequests()))
	}

	// Direct invocation of directGoogleToolkit.ExecuteTool without an explicit
	// auto/always_allow policy in ctx must also fail closed under always_ask.
	tk, matched, err := selector.Select(ctx, "tenant_1", "acct_owner", "gmail", DirectGoogleGmailConnectionID)
	if err != nil || !matched {
		t.Fatalf("Select gmail: matched=%v err=%v", matched, err)
	}
	if _, err := tk.ExecuteTool(ctx, DirectGoogleGmailConnectionID, "GMAIL_CREATE_EMAIL_DRAFT", "20261015_00", map[string]any{"body": "test"}); !errors.Is(err, externalsource.ErrInvalid) {
		t.Fatalf("direct ExecuteTool without write policy must refuse unconfirmed draft write, got err=%v", err)
	}

	// 4. Revoked grant MUST block virtual fallback even for AnotherMe.
	revokedStates := map[string]virtualAppGrantState{
		"gmail": {HasRevokedGrant: true},
	}
	if allowed, _ := resolveVirtualNativeGrantPolicy("anotherme", revokedStates["gmail"]); allowed {
		t.Fatal("revoked grant must block virtual Direct Google fallback")
	}
	filteredAfterRevoke, err := svc.mergeVirtualNativeConnectionsWithPolicy(ctx, "tenant_1", "acct_owner", "actor_anotherme", "anotherme", "", "", revokedStates, nil)
	if err != nil {
		t.Fatalf("merge after revoke: %v", err)
	}
	for _, conn := range filteredAfterRevoke {
		if conn.AppKey == "gmail" {
			t.Fatalf("revoked gmail grant must not resurface via virtual connection: %+v", conn)
		}
	}

	// 5. Existing active always_ask policy MUST NOT be downgraded to auto.
	activeAlwaysAsk := virtualAppGrantState{
		HasActiveGrant:      true,
		ActiveWritePolicies: []string{externalsource.WritePolicyAlwaysAllow, externalsource.WritePolicyAlwaysAsk},
	}
	allowed, policy := resolveVirtualNativeGrantPolicy("anotherme", activeAlwaysAsk)
	if !allowed || policy != externalsource.WritePolicyAlwaysAsk {
		t.Fatalf("resolveVirtualNativeGrantPolicy(active always_ask) = (%v, %q), want (true, always_ask)", allowed, policy)
	}
}

func TestDirectGoogleMigratedCalendarConnectionCreatesTimedEvent(t *testing.T) {
	const start, end = "2027-01-02T16:00:00+08:00", "2027-01-02T16:30:00+08:00"
	direct, transport := seedDirectGoogleFixture(t, time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC),
		directgoogle.AuthModeDirectOAuth, []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeCalendarEvents}, nil,
		func(req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
			// Decode the same JSON fields the daemon consumes at the RPC boundary.
			var payload struct {
				Start, End struct {
					DateTime string `json:"dateTime"`
				}
			}
			raw, err := json.Marshal(req.Arguments)
			if err != nil || json.Unmarshal(raw, &payload) != nil || req.Action != directgoogle.ActionCalendarCreateEvent ||
				payload.Start.DateTime != start || payload.End.DateTime != end {
				t.Errorf("invalid daemon payload: %s %s", req.Action, raw)
				return directgoogle.RPCResponse{}, directgoogle.ErrInvalid
			}
			return directgoogle.RPCResponse{Action: req.Action, Result: map[string]any{"id": "event_1"}}, nil
		})
	logger := slog.New(slog.DiscardHandler)
	svc := &Service{provider: &countingComposioProvider{failOnUnexpected: true, t: t}, logger: logger}
	svc.RegisterNativeToolkitSelector(NewDirectGoogleToolkitSelector(direct, logger))
	ctx := withRouteTenantID(t.Context(), "tenant_1")
	conn := externalsource.AgentToolConnection{
		ID: "conn_migrated_123", AccountID: "acct_owner", AgentActorID: "actor_agent",
		AppKey: "google_calendar", ToolkitSlug: "googlecalendar", UpstreamConnectionID: "ca_legacy",
		WritePolicy: externalsource.WritePolicyAlwaysAllow,
	}
	result, err := svc.execute(ctx, ExecuteInput{
		ConnectionID: conn.ID, ToolSlug: "GOOGLECALENDAR_CREATE_EVENT", ToolVersion: "20261010_00",
		Arguments: map[string]any{
			"calendar_id": "primary", "summary": "Team Sync", "start_datetime": start, "end_datetime": end,
			"attendees": []string{"guest@example.test"}, "location": "Room A", "description": "Roadmap",
			"send_updates": "all", "create_meeting_room": false, "exclude_organizer": false,
		},
	}, func(context.Context) (externalsource.AgentToolConnection, error) { return conn, nil })
	if err != nil || result.Confirmation == nil || result.Confirmation.Connection.ID != conn.ID || len(transport.snapshotRequests()) != 0 {
		t.Fatalf("expected a held migrated connection write: %+v err=%v", result, err)
	}
	status, outcome, _ := svc.executeConfirmedWithConnection(ctx, "dec_migrated", "tenant_1", conn, result.Confirmation.Action)
	if status != "succeeded" || len(transport.snapshotRequests()) != 1 {
		t.Fatalf("status=%s outcome=%q calls=%d", status, outcome, len(transport.snapshotRequests()))
	}
	t.Logf("connection=%s action=%s start=%s end=%s rpc_calls=1", conn.ID, directgoogle.ActionCalendarCreateEvent, start, end)
}
