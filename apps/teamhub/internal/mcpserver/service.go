package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// RelayRevoker invalidates active Local MCP Relay routes and aborts in-flight
// HTTP requests when an MCP server is deleted or disabled.
type RelayRevoker interface {
	RevokeLocalMCPRelay(ctx context.Context, mcpServerID string) (int, error)
}

// Service owns persistence, secret sealing, authorization, and live relay
// revocation for Per-Agent and Tenant-shared external MCP servers.
type Service struct {
	pool    *pgxpool.Pool
	box     *secretbox.Box
	revoker RelayRevoker
	logger  *slog.Logger
}

// New constructs a Service backed by PostgreSQL and the optional secretbox.
func New(pool *pgxpool.Pool, box *secretbox.Box, revoker RelayRevoker, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{pool: pool, box: box, revoker: revoker, logger: logger}
}

// ListAgentServers returns redacted Per-Agent MCP servers plus Tenant-shared
// servers and the Agent's shared inheritance setting.
func (s *Service) ListAgentServers(ctx context.Context, accountID, tenantID, agentActorID string) (httpapi.AgentMcpServerListResponse, error) {
	if s == nil || s.pool == nil {
		return httpapi.AgentMcpServerListResponse{}, errors.New("MCP server service is not configured")
	}
	if !validIdentifier(accountID) || !validIdentifier(tenantID) || !validIdentifier(agentActorID) {
		return httpapi.AgentMcpServerListResponse{}, ErrNotFound
	}
	queries := store.New(s.pool)
	auth, err := queries.AuthorizeAgentMCPServerRead(ctx, store.AuthorizeAgentMCPServerReadParams{
		AgentActorID: agentActorID, TenantID: tenantID, AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentMcpServerListResponse{}, ErrNotFound
	}
	if err != nil {
		return httpapi.AgentMcpServerListResponse{}, err
	}
	ownedRows, err := queries.ListAgentOwnedMCPServers(ctx, store.ListAgentOwnedMCPServersParams{
		TenantID: tenantID, AgentActorID: auth.ActorID,
	})
	if err != nil {
		return httpapi.AgentMcpServerListResponse{}, err
	}
	sharedRows, err := queries.ListTenantSharedMCPServers(ctx, tenantID)
	if err != nil {
		return httpapi.AgentMcpServerListResponse{}, err
	}
	return httpapi.AgentMcpServerListResponse{
		InheritSharedMcps: auth.InheritSharedMcps,
		Servers:           projectPublicServers(ownedRows),
		SharedServers:     projectPublicServers(sharedRows),
	}, nil
}

// CreateAgentServer creates a Per-Agent external MCP server after validating
// sponsor ownership, SSRF/Stdio policy, and sealing any secret headers/env.
func (s *Service) CreateAgentServer(ctx context.Context, accountID, tenantID, agentActorID string, req httpapi.AgentMcpServerCreateRequest) (httpapi.AgentMcpServer, error) {
	if s == nil || s.pool == nil {
		return httpapi.AgentMcpServer{}, errors.New("MCP server service is not configured")
	}
	if !validIdentifier(accountID) || !validIdentifier(tenantID) || !validIdentifier(agentActorID) {
		return httpapi.AgentMcpServer{}, ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	auth, err := authorizeAgentMCPServerWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}

	if err := queries.LockMCPServerScope(ctx, store.LockMCPServerScopeParams{
		TenantID: tenantID,
		ScopeKey: "agent:" + auth.ActorID,
	}); err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	existing, err := queries.ListAgentOwnedMCPServers(ctx, store.ListAgentOwnedMCPServersParams{
		TenantID: tenantID, AgentActorID: auth.ActorID,
	})
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if len(existing) >= MaxServersPerScope {
		return httpapi.AgentMcpServer{}, fmt.Errorf("%w: agent reached the maximum of %d MCP servers", ErrConflict, MaxServersPerScope)
	}

	row, err := s.insertServerTx(ctx, queries, tenantID, "agent", pgtype.Text{String: auth.ActorID, Valid: true}, auth.CallerActorID, req)
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if err := queries.BumpAgentMCPConfigurationRevision(ctx, store.BumpAgentMCPConfigurationRevisionParams{
		AgentActorID: auth.ActorID, TenantID: tenantID,
	}); err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	return projectPublicServer(row), nil
}

// LookupAgentServerNameForWrite authorizes sponsor write access to agentActorID
// and returns the persisted human-readable Name of mcpServerID so callers can
// enforce enterprise MCP allowlist policies before updating partial fields.
func (s *Service) LookupAgentServerNameForWrite(ctx context.Context, accountID, tenantID, agentActorID, mcpServerID string) (string, error) {
	if s == nil || s.pool == nil {
		return "", errors.New("MCP server service is not configured")
	}
	if !validIdentifier(accountID) || !validIdentifier(tenantID) || !validIdentifier(agentActorID) || !validIdentifier(mcpServerID) {
		return "", ErrNotFound
	}
	queries := store.New(s.pool)
	auth, err := authorizeAgentMCPServerWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return "", err
	}
	current, err := queries.GetAgentMCPServerByID(ctx, store.GetAgentMCPServerByIDParams{
		McpServerID: mcpServerID, TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if current.Scope != "agent" || !current.AgentActorID.Valid || current.AgentActorID.String != auth.ActorID {
		return "", ErrNotFound
	}
	return current.Name, nil
}

func authorizeAgentMCPServerWrite(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, agentActorID string,
) (store.AuthorizeAgentMCPServerWriteRow, error) {
	auth, err := queries.AuthorizeAgentMCPServerWrite(ctx, store.AuthorizeAgentMCPServerWriteParams{
		AgentActorID: agentActorID, TenantID: tenantID, AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		if _, readErr := queries.AuthorizeAgentMCPServerRead(ctx, store.AuthorizeAgentMCPServerReadParams{
			AgentActorID: agentActorID, TenantID: tenantID, AccountID: accountID,
		}); readErr == nil {
			return store.AuthorizeAgentMCPServerWriteRow{}, ErrForbidden
		}
		return store.AuthorizeAgentMCPServerWriteRow{}, ErrNotFound
	}
	if err != nil {
		return store.AuthorizeAgentMCPServerWriteRow{}, err
	}
	return auth, nil
}

// UpdateAgentServer updates an existing Per-Agent external MCP server. If the
// server is disabled or its credentials/target change, active Local MCP Relay
// routes are immediately revoked so stale authority cannot linger.
func (s *Service) UpdateAgentServer(ctx context.Context, accountID, tenantID, agentActorID, mcpServerID string, req httpapi.AgentMcpServerUpdateRequest) (httpapi.AgentMcpServer, error) {
	if s == nil || s.pool == nil {
		return httpapi.AgentMcpServer{}, errors.New("MCP server service is not configured")
	}
	if !validIdentifier(accountID) || !validIdentifier(tenantID) || !validIdentifier(agentActorID) || !validIdentifier(mcpServerID) {
		return httpapi.AgentMcpServer{}, ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	auth, err := authorizeAgentMCPServerWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}

	current, err := queries.GetAgentMCPServerByIDForUpdate(ctx, store.GetAgentMCPServerByIDForUpdateParams{
		McpServerID: mcpServerID, TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentMcpServer{}, ErrNotFound
	}
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if current.Scope != "agent" || !current.AgentActorID.Valid || current.AgentActorID.String != auth.ActorID {
		return httpapi.AgentMcpServer{}, ErrNotFound
	}

	updated, shouldRevoke, err := s.updateServerTx(ctx, queries, current, req)
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if err := queries.BumpAgentMCPConfigurationRevision(ctx, store.BumpAgentMCPConfigurationRevisionParams{
		AgentActorID: auth.ActorID, TenantID: tenantID,
	}); err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if shouldRevoke {
		s.revokeActiveRelayBestEffort(ctx, updated.McpServerID)
	}
	return projectPublicServer(updated), nil
}

// DeleteAgentServer removes a Per-Agent external MCP server and immediately
// revokes active Local MCP Relay routes and in-flight streams.
func (s *Service) DeleteAgentServer(ctx context.Context, accountID, tenantID, agentActorID, mcpServerID string) error {
	if s == nil || s.pool == nil {
		return errors.New("MCP server service is not configured")
	}
	if !validIdentifier(accountID) || !validIdentifier(tenantID) || !validIdentifier(agentActorID) || !validIdentifier(mcpServerID) {
		return ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	auth, err := authorizeAgentMCPServerWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return err
	}

	current, err := queries.GetAgentMCPServerByIDForUpdate(ctx, store.GetAgentMCPServerByIDForUpdateParams{
		McpServerID: mcpServerID, TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if current.Scope != "agent" || !current.AgentActorID.Valid || current.AgentActorID.String != auth.ActorID {
		return ErrNotFound
	}

	if _, err := queries.DeleteAgentMCPServer(ctx, store.DeleteAgentMCPServerParams{
		McpServerID: mcpServerID, TenantID: tenantID,
	}); err != nil {
		return err
	}
	if err := queries.BumpAgentMCPConfigurationRevision(ctx, store.BumpAgentMCPConfigurationRevisionParams{
		AgentActorID: auth.ActorID, TenantID: tenantID,
	}); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	s.revokeActiveRelayBestEffort(ctx, mcpServerID)
	return nil
}

// SetAgentInheritShared toggles whether an Agent inherits Tenant-shared MCP
// servers. Disabling inheritance immediately revokes active shared MCP relay
// streams owned by the Tenant.
func (s *Service) SetAgentInheritShared(ctx context.Context, accountID, tenantID, agentActorID string, inherit bool) (httpapi.AgentMcpSettingsResponse, error) {
	if s == nil || s.pool == nil {
		return httpapi.AgentMcpSettingsResponse{}, errors.New("MCP server service is not configured")
	}
	if !validIdentifier(accountID) || !validIdentifier(tenantID) || !validIdentifier(agentActorID) {
		return httpapi.AgentMcpSettingsResponse{}, ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.AgentMcpSettingsResponse{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	auth, err := queries.AuthorizeAgentMCPServerWrite(ctx, store.AuthorizeAgentMCPServerWriteParams{
		AgentActorID: agentActorID, TenantID: tenantID, AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		if _, readErr := queries.AuthorizeAgentMCPServerRead(ctx, store.AuthorizeAgentMCPServerReadParams{
			AgentActorID: agentActorID, TenantID: tenantID, AccountID: accountID,
		}); readErr == nil {
			return httpapi.AgentMcpSettingsResponse{}, ErrForbidden
		}
		return httpapi.AgentMcpSettingsResponse{}, ErrNotFound
	}
	if err != nil {
		return httpapi.AgentMcpSettingsResponse{}, err
	}

	updated, err := queries.SetAgentInheritSharedMCPs(ctx, store.SetAgentInheritSharedMCPsParams{
		InheritSharedMcps: inherit, AgentActorID: auth.ActorID, TenantID: tenantID,
	})
	if err != nil {
		return httpapi.AgentMcpSettingsResponse{}, err
	}
	if updated == 0 {
		return httpapi.AgentMcpSettingsResponse{}, ErrNotFound
	}
	var sharedServerIDs []string
	if !inherit {
		sharedRows, listErr := queries.ListTenantSharedMCPServers(ctx, tenantID)
		if listErr != nil {
			return httpapi.AgentMcpSettingsResponse{}, listErr
		}
		sharedServerIDs = make([]string, 0, len(sharedRows))
		for _, row := range sharedRows {
			sharedServerIDs = append(sharedServerIDs, row.McpServerID)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.AgentMcpSettingsResponse{}, err
	}
	for _, mcpServerID := range sharedServerIDs {
		s.revokeActiveRelayBestEffort(ctx, mcpServerID)
	}
	return httpapi.AgentMcpSettingsResponse{InheritSharedMcps: inherit}, nil
}

// ListTenantSharedServers lists redacted Tenant-shared MCP servers.
func (s *Service) ListTenantSharedServers(ctx context.Context, accountID, tenantID string) (httpapi.TenantSharedMcpServerListResponse, error) {
	if s == nil || s.pool == nil {
		return httpapi.TenantSharedMcpServerListResponse{}, errors.New("MCP server service is not configured")
	}
	if !validIdentifier(accountID) || !validIdentifier(tenantID) {
		return httpapi.TenantSharedMcpServerListResponse{}, ErrNotFound
	}
	queries := store.New(s.pool)
	if _, err := queries.AuthorizeTenantSharedMCPServerAccess(ctx, store.AuthorizeTenantSharedMCPServerAccessParams{
		TenantID: tenantID, AccountID: accountID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return httpapi.TenantSharedMcpServerListResponse{}, ErrNotFound
	} else if err != nil {
		return httpapi.TenantSharedMcpServerListResponse{}, err
	}
	rows, err := queries.ListTenantSharedMCPServers(ctx, tenantID)
	if err != nil {
		return httpapi.TenantSharedMcpServerListResponse{}, err
	}
	return httpapi.TenantSharedMcpServerListResponse{Servers: projectPublicServers(rows)}, nil
}

// CreateTenantSharedServer registers a Tenant-shared external MCP server.
func (s *Service) CreateTenantSharedServer(ctx context.Context, accountID, tenantID string, req httpapi.AgentMcpServerCreateRequest) (httpapi.AgentMcpServer, error) {
	if s == nil || s.pool == nil {
		return httpapi.AgentMcpServer{}, errors.New("MCP server service is not configured")
	}
	if !validIdentifier(accountID) || !validIdentifier(tenantID) {
		return httpapi.AgentMcpServer{}, ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	auth, err := queries.AuthorizeTenantSharedMCPServerAccess(ctx, store.AuthorizeTenantSharedMCPServerAccessParams{
		TenantID: tenantID, AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentMcpServer{}, ErrNotFound
	}
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if err := queries.LockMCPServerScope(ctx, store.LockMCPServerScopeParams{
		TenantID: tenantID,
		ScopeKey: "tenant_shared",
	}); err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	existing, err := queries.ListTenantSharedMCPServers(ctx, tenantID)
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if len(existing) >= MaxServersPerScope {
		return httpapi.AgentMcpServer{}, fmt.Errorf("%w: tenant reached the maximum of %d shared MCP servers", ErrConflict, MaxServersPerScope)
	}
	row, err := s.insertServerTx(ctx, queries, tenantID, "tenant_shared", pgtype.Text{}, auth.CallerActorID, req)
	if err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if err := queries.BumpTenantSharedMCPConfigurationRevisions(ctx, tenantID); err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.AgentMcpServer{}, err
	}
	return projectPublicServer(row), nil
}

// DeleteTenantSharedServer removes a Tenant-shared MCP server and revokes
// active Local MCP Relay routes immediately.
func (s *Service) DeleteTenantSharedServer(ctx context.Context, accountID, tenantID, mcpServerID string) error {
	if s == nil || s.pool == nil {
		return errors.New("MCP server service is not configured")
	}
	if !validIdentifier(accountID) || !validIdentifier(tenantID) || !validIdentifier(mcpServerID) {
		return ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	auth, err := queries.AuthorizeTenantSharedMCPServerAccess(ctx, store.AuthorizeTenantSharedMCPServerAccessParams{
		TenantID: tenantID, AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	current, err := queries.GetAgentMCPServerByIDForUpdate(ctx, store.GetAgentMCPServerByIDForUpdateParams{
		McpServerID: mcpServerID, TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if current.Scope != "tenant_shared" {
		return ErrNotFound
	}
	if current.CreatedByActorID != auth.CallerActorID {
		return ErrForbidden
	}
	if _, err := queries.DeleteAgentMCPServer(ctx, store.DeleteAgentMCPServerParams{
		McpServerID: mcpServerID, TenantID: tenantID,
	}); err != nil {
		return err
	}
	if err := queries.BumpTenantSharedMCPConfigurationRevisions(ctx, tenantID); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	s.revokeActiveRelayBestEffort(ctx, mcpServerID)
	return nil
}

// ListForAgentCLI returns effective redacted MCP server metadata for an Agent
// calling through the TeamHub CLI. Plaintext secrets are never returned.
func (s *Service) ListForAgentCLI(ctx context.Context, tenantID, agentActorID string) (teamhubagentapi.AgentCliMcpServerListResponse, error) {
	if s == nil || s.pool == nil {
		return teamhubagentapi.AgentCliMcpServerListResponse{}, errors.New("MCP server service is not configured")
	}
	if !validIdentifier(tenantID) || !validIdentifier(agentActorID) {
		return teamhubagentapi.AgentCliMcpServerListResponse{}, ErrNotFound
	}
	queries := store.New(s.pool)
	reg, err := queries.GetAgentRegistrationByActorIDForMCP(ctx, store.GetAgentRegistrationByActorIDForMCPParams{
		AgentActorID: agentActorID, TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return teamhubagentapi.AgentCliMcpServerListResponse{}, ErrNotFound
	}
	if err != nil {
		return teamhubagentapi.AgentCliMcpServerListResponse{}, err
	}
	rows, err := queries.ListEffectiveAgentMCPServers(ctx, reg.ActorID)
	if err != nil {
		return teamhubagentapi.AgentCliMcpServerListResponse{}, err
	}
	deduped := deduplicateEffectiveServers(rows)
	servers := make([]teamhubagentapi.AgentMcpServer, 0, len(deduped))
	for _, row := range deduped {
		servers = append(servers, projectAgentAPIServer(row))
	}
	return teamhubagentapi.AgentCliMcpServerListResponse{
		InheritSharedMcps: reg.InheritSharedMcps,
		Servers:           servers,
	}, nil
}

// ResolveInternalCredentials decrypts an Agent's enabled external MCP server
// credentials exclusively for Agent Service's Local MCP Relay registration.
// agentID may be either the Agent's management ID or actor ID.
func (s *Service) ResolveInternalCredentials(ctx context.Context, agentManagementID string) (teamhubinternal.InternalResolveAgentMcpCredentialsResponse, error) {
	if s == nil || s.pool == nil {
		return teamhubinternal.InternalResolveAgentMcpCredentialsResponse{}, errors.New("MCP server service is not configured")
	}
	if !validIdentifier(agentManagementID) {
		return teamhubinternal.InternalResolveAgentMcpCredentialsResponse{}, ErrNotFound
	}
	queries := store.New(s.pool)
	reg, err := queries.GetAgentRegistrationByManagementIDForMCP(ctx, agentManagementID)
	if errors.Is(err, pgx.ErrNoRows) {
		return teamhubinternal.InternalResolveAgentMcpCredentialsResponse{}, ErrNotFound
	}
	if err != nil {
		return teamhubinternal.InternalResolveAgentMcpCredentialsResponse{}, err
	}
	rows, err := queries.ListEffectiveAgentMCPServers(ctx, reg.ActorID)
	if err != nil {
		return teamhubinternal.InternalResolveAgentMcpCredentialsResponse{}, err
	}
	deduped := deduplicateEffectiveServers(rows)
	items := make([]teamhubinternal.InternalAgentMcpServerCredentials, 0, len(deduped))
	for _, row := range deduped {
		if row.TenantID != reg.TenantID {
			return teamhubinternal.InternalResolveAgentMcpCredentialsResponse{}, errors.New("cross-tenant MCP server configuration mismatch")
		}
		item := teamhubinternal.InternalAgentMcpServerCredentials{
			McpServerId:  row.McpServerID,
			Name:         row.Name,
			Transport:    teamhubinternal.AgentMcpTransport(row.Transport),
			AllowedTools: decodeStringSlice(row.AllowedToolsJson),
		}
		if row.Url.Valid {
			u := row.Url.String
			item.Url = &u
		}
		if row.Command.Valid {
			c := row.Command.String
			item.Command = &c
		}
		if args := decodeStringSlice(row.ArgsJson); len(args) > 0 {
			item.Args = &args
		}
		if len(row.HeadersCiphertext) > 0 {
			hdrs, err := s.openStringMap(row.HeadersCiphertext, row.TenantID, row.McpServerID, "headers")
			if err != nil {
				return teamhubinternal.InternalResolveAgentMcpCredentialsResponse{}, err
			}
			item.Headers = &hdrs
		}
		if len(row.EnvCiphertext) > 0 {
			env, err := s.openStringMap(row.EnvCiphertext, row.TenantID, row.McpServerID, "env")
			if err != nil {
				return teamhubinternal.InternalResolveAgentMcpCredentialsResponse{}, err
			}
			item.Env = &env
		}
		items = append(items, item)
	}
	return teamhubinternal.InternalResolveAgentMcpCredentialsResponse{Servers: items}, nil
}

func (s *Service) insertServerTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, scope string,
	agentActorID pgtype.Text,
	callerActorID string,
	req httpapi.AgentMcpServerCreateRequest,
) (store.AgentMcpServer, error) {
	name, err := ValidateServerName(req.Name)
	if err != nil {
		return store.AgentMcpServer{}, err
	}
	allowedTools, err := ValidateAllowedTools(sliceOrEmpty(req.AllowedTools))
	if err != nil {
		return store.AgentMcpServer{}, err
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}

	mcpServerID := idgen.New("mcp")
	var urlVal, cmdVal pgtype.Text
	var args []string
	var headersCiphertext, envCiphertext []byte
	var metadata []SecretMetadata

	switch req.Transport {
	case httpapi.AgentMcpTransportStreamableHttp, httpapi.AgentMcpTransportSse:
		if req.Command != nil && strings.TrimSpace(*req.Command) != "" {
			return store.AgentMcpServer{}, fmt.Errorf("%w: HTTP/SSE MCP server cannot specify command", ErrInvalid)
		}
		if req.Args != nil && len(*req.Args) > 0 {
			return store.AgentMcpServer{}, fmt.Errorf("%w: HTTP/SSE MCP server cannot specify stdio args", ErrInvalid)
		}
		if req.Env != nil && len(*req.Env) > 0 {
			return store.AgentMcpServer{}, fmt.Errorf("%w: HTTP/SSE MCP server cannot specify stdio env", ErrInvalid)
		}
		rawURL := ""
		if req.Url != nil {
			rawURL = *req.Url
		}
		cleanURL, err := ValidateExternalURL(rawURL)
		if err != nil {
			return store.AgentMcpServer{}, err
		}
		urlVal = pgtype.Text{String: cleanURL, Valid: true}
		args = []string{}
		if req.Headers != nil && len(*req.Headers) > 0 {
			cleanHeaders, previews, err := ValidateHeaders(*req.Headers)
			if err != nil {
				return store.AgentMcpServer{}, err
			}
			sealed, err := s.sealStringMap(cleanHeaders, tenantID, mcpServerID, "headers")
			if err != nil {
				return store.AgentMcpServer{}, err
			}
			headersCiphertext = sealed
			metadata = previews
		}
	case httpapi.AgentMcpTransportStdio:
		if req.Url != nil && strings.TrimSpace(*req.Url) != "" {
			return store.AgentMcpServer{}, fmt.Errorf("%w: Stdio MCP server cannot specify url", ErrInvalid)
		}
		if req.Headers != nil && len(*req.Headers) > 0 {
			return store.AgentMcpServer{}, fmt.Errorf("%w: Stdio MCP server cannot specify HTTP headers", ErrInvalid)
		}
		rawCmd := ""
		if req.Command != nil {
			rawCmd = *req.Command
		}
		cleanCmd, cleanArgs, err := ValidateStdioCommand(rawCmd, sliceOrEmpty(req.Args))
		if err != nil {
			return store.AgentMcpServer{}, err
		}
		cmdVal = pgtype.Text{String: cleanCmd, Valid: true}
		args = cleanArgs
		if req.Env != nil && len(*req.Env) > 0 {
			cleanEnv, previews, err := ValidateStdioEnv(*req.Env)
			if err != nil {
				return store.AgentMcpServer{}, err
			}
			sealed, err := s.sealStringMap(cleanEnv, tenantID, mcpServerID, "env")
			if err != nil {
				return store.AgentMcpServer{}, err
			}
			envCiphertext = sealed
			metadata = previews
		}
	default:
		return store.AgentMcpServer{}, fmt.Errorf("%w: unsupported MCP transport", ErrInvalid)
	}

	if metadata == nil {
		metadata = []SecretMetadata{}
	}
	argsJSON, err := json.Marshal(args)
	if err != nil {
		return store.AgentMcpServer{}, fmt.Errorf("encode MCP server args: %w", err)
	}
	metaJSON, err := json.Marshal(metadata)
	if err != nil {
		return store.AgentMcpServer{}, fmt.Errorf("encode MCP server secret metadata: %w", err)
	}
	toolsJSON, err := json.Marshal(allowedTools)
	if err != nil {
		return store.AgentMcpServer{}, fmt.Errorf("encode MCP server allowed tools: %w", err)
	}

	row, err := queries.InsertAgentMCPServer(ctx, store.InsertAgentMCPServerParams{
		McpServerID:        mcpServerID,
		TenantID:           tenantID,
		Scope:              scope,
		AgentActorID:       agentActorID,
		Name:               name,
		Transport:          string(req.Transport),
		Url:                urlVal,
		Command:            cmdVal,
		ArgsJson:           argsJSON,
		HeadersCiphertext:  headersCiphertext,
		EnvCiphertext:      envCiphertext,
		SecretMetadataJson: metaJSON,
		AllowedToolsJson:   toolsJSON,
		Enabled:            enabled,
		CreatedByActorID:   callerActorID,
	})
	if isUniqueViolation(err) {
		return store.AgentMcpServer{}, ErrConflict
	}
	return row, err
}

func (s *Service) updateServerTx(
	ctx context.Context,
	queries *store.Queries,
	current store.AgentMcpServer,
	req httpapi.AgentMcpServerUpdateRequest,
) (store.AgentMcpServer, bool, error) {
	name := current.Name
	if req.Name != nil {
		validated, err := ValidateServerName(*req.Name)
		if err != nil {
			return store.AgentMcpServer{}, false, err
		}
		name = validated
	}
	enabled := current.Enabled
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	allowedTools := decodeStringSlice(current.AllowedToolsJson)
	if req.AllowedTools != nil {
		validated, err := ValidateAllowedTools(*req.AllowedTools)
		if err != nil {
			return store.AgentMcpServer{}, false, err
		}
		allowedTools = validated
	}

	urlVal := current.Url
	cmdVal := current.Command
	args := decodeStringSlice(current.ArgsJson)
	headersCiphertext := current.HeadersCiphertext
	envCiphertext := current.EnvCiphertext
	metaJSON := current.SecretMetadataJson
	shouldRevoke := !enabled || req.Name != nil || req.AllowedTools != nil

	switch current.Transport {
	case "streamable_http", "sse":
		if (req.Command != nil && strings.TrimSpace(*req.Command) != "") ||
			(req.Args != nil && len(*req.Args) > 0) ||
			(req.Env != nil && len(*req.Env) > 0) ||
			(req.ClearEnv != nil && *req.ClearEnv) {
			return store.AgentMcpServer{}, false, fmt.Errorf("%w: HTTP/SSE MCP server cannot update stdio fields", ErrInvalid)
		}
		if req.ClearHeaders != nil && *req.ClearHeaders && req.Headers != nil && len(*req.Headers) > 0 {
			return store.AgentMcpServer{}, false, fmt.Errorf("%w: cannot clear and set HTTP headers in the same request", ErrInvalid)
		}
		if req.Url != nil {
			cleanURL, err := ValidateExternalURL(*req.Url)
			if err != nil {
				return store.AgentMcpServer{}, false, err
			}
			urlVal = pgtype.Text{String: cleanURL, Valid: true}
			shouldRevoke = true
		}
		if req.ClearHeaders != nil && *req.ClearHeaders {
			headersCiphertext = nil
			metaJSON = []byte("[]")
			shouldRevoke = true
		} else if req.Headers != nil {
			cleanHeaders, previews, err := ValidateHeaders(*req.Headers)
			if err != nil {
				return store.AgentMcpServer{}, false, err
			}
			if len(cleanHeaders) == 0 {
				headersCiphertext = nil
			} else {
				sealed, err := s.sealStringMap(cleanHeaders, current.TenantID, current.McpServerID, "headers")
				if err != nil {
					return store.AgentMcpServer{}, false, err
				}
				headersCiphertext = sealed
			}
			encodedMeta, err := json.Marshal(previews)
			if err != nil {
				return store.AgentMcpServer{}, false, fmt.Errorf("encode MCP server secret metadata: %w", err)
			}
			metaJSON = encodedMeta
			shouldRevoke = true
		}
	case "stdio":
		if (req.Url != nil && strings.TrimSpace(*req.Url) != "") ||
			(req.Headers != nil && len(*req.Headers) > 0) ||
			(req.ClearHeaders != nil && *req.ClearHeaders) {
			return store.AgentMcpServer{}, false, fmt.Errorf("%w: Stdio MCP server cannot update HTTP fields", ErrInvalid)
		}
		if req.ClearEnv != nil && *req.ClearEnv && req.Env != nil && len(*req.Env) > 0 {
			return store.AgentMcpServer{}, false, fmt.Errorf("%w: cannot clear and set stdio env in the same request", ErrInvalid)
		}
		if req.Command != nil || req.Args != nil {
			rawCmd := current.Command.String
			if req.Command != nil {
				rawCmd = *req.Command
			}
			rawArgs := args
			if req.Args != nil {
				rawArgs = *req.Args
			}
			cleanCmd, cleanArgs, err := ValidateStdioCommand(rawCmd, rawArgs)
			if err != nil {
				return store.AgentMcpServer{}, false, err
			}
			cmdVal = pgtype.Text{String: cleanCmd, Valid: true}
			args = cleanArgs
			shouldRevoke = true
		}
		if req.ClearEnv != nil && *req.ClearEnv {
			envCiphertext = nil
			metaJSON = []byte("[]")
			shouldRevoke = true
		} else if req.Env != nil {
			cleanEnv, previews, err := ValidateStdioEnv(*req.Env)
			if err != nil {
				return store.AgentMcpServer{}, false, err
			}
			if len(cleanEnv) == 0 {
				envCiphertext = nil
			} else {
				sealed, err := s.sealStringMap(cleanEnv, current.TenantID, current.McpServerID, "env")
				if err != nil {
					return store.AgentMcpServer{}, false, err
				}
				envCiphertext = sealed
			}
			encodedMeta, err := json.Marshal(previews)
			if err != nil {
				return store.AgentMcpServer{}, false, fmt.Errorf("encode MCP server secret metadata: %w", err)
			}
			metaJSON = encodedMeta
			shouldRevoke = true
		}
	default:
		return store.AgentMcpServer{}, false, fmt.Errorf("%w: unsupported MCP transport", ErrInvalid)
	}

	argsJSON, err := json.Marshal(args)
	if err != nil {
		return store.AgentMcpServer{}, false, fmt.Errorf("encode MCP server args: %w", err)
	}
	toolsJSON, err := json.Marshal(allowedTools)
	if err != nil {
		return store.AgentMcpServer{}, false, fmt.Errorf("encode MCP server allowed tools: %w", err)
	}
	row, err := queries.UpdateAgentMCPServer(ctx, store.UpdateAgentMCPServerParams{
		Name:               name,
		Url:                urlVal,
		Command:            cmdVal,
		ArgsJson:           argsJSON,
		HeadersCiphertext:  headersCiphertext,
		EnvCiphertext:      envCiphertext,
		SecretMetadataJson: metaJSON,
		AllowedToolsJson:   toolsJSON,
		Enabled:            enabled,
		McpServerID:        current.McpServerID,
		TenantID:           current.TenantID,
	})
	if isUniqueViolation(err) {
		return store.AgentMcpServer{}, false, ErrConflict
	}
	return row, shouldRevoke, err
}

func mcpServerSecretAAD(tenantID, mcpServerID, field string) ([]byte, error) {
	return secretbox.BuildAAD("agent_mcp_servers", tenantID, mcpServerID, field)
}

func (s *Service) sealStringMap(values map[string]string, tenantID, mcpServerID, field string) ([]byte, error) {
	if s == nil || s.box == nil {
		return nil, ErrStorageMissing
	}
	aad, err := mcpServerSecretAAD(tenantID, mcpServerID, field)
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(values)
	if err != nil {
		return nil, err
	}
	defer clear(raw)
	return s.box.SealWithAAD(raw, aad)
}

func (s *Service) openStringMap(sealed []byte, tenantID, mcpServerID, field string) (map[string]string, error) {
	if s == nil || s.box == nil {
		return nil, ErrStorageMissing
	}
	aad, err := mcpServerSecretAAD(tenantID, mcpServerID, field)
	if err != nil {
		return nil, fmt.Errorf("build MCP server credential AAD: %w", err)
	}
	plain, _, err := s.box.OpenWithAADOrLegacy(sealed, aad)
	if err != nil {
		return nil, fmt.Errorf("decrypt MCP server credentials: %w", err)
	}
	defer clear(plain)
	var out map[string]string
	if err := json.Unmarshal(plain, &out); err != nil {
		return nil, errors.New("decode MCP server credentials: malformed payload")
	}
	if out == nil {
		out = map[string]string{}
	}
	return out, nil
}

func (s *Service) revokeActiveRelayBestEffort(ctx context.Context, mcpServerID string) {
	if s == nil || s.revoker == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	revokeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	revoked, err := s.revoker.RevokeLocalMCPRelay(revokeCtx, mcpServerID)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("mcp_server.relay_revoke_failed", "mcp_server_id", mcpServerID, "error", err)
		}
		return
	}
	if revoked > 0 && s.logger != nil {
		s.logger.Info("mcp_server.relay_revoked", "mcp_server_id", mcpServerID, "revoked_count", revoked)
	}
}

func validIdentifier(id string) bool {
	return id != "" && len(id) <= 256 && !containsControl(id)
}

func deduplicateEffectiveServers(rows []store.AgentMcpServer) []store.AgentMcpServer {
	seenNames := make(map[string]bool, len(rows))
	out := make([]store.AgentMcpServer, 0, len(rows))
	for _, row := range rows {
		key := strings.ToLower(row.Name)
		if seenNames[key] {
			continue
		}
		seenNames[key] = true
		out = append(out, row)
	}
	return out
}

func projectPublicServers(rows []store.AgentMcpServer) []httpapi.AgentMcpServer {
	out := make([]httpapi.AgentMcpServer, 0, len(rows))
	for _, row := range rows {
		out = append(out, projectPublicServer(row))
	}
	return out
}

func projectPublicServer(row store.AgentMcpServer) httpapi.AgentMcpServer {
	previews := decodeSecretMetadata(row.SecretMetadataJson)
	publicPreviews := make([]httpapi.AgentMcpSecretPreview, 0, len(previews))
	for _, p := range previews {
		publicPreviews = append(publicPreviews, httpapi.AgentMcpSecretPreview{
			Key:           p.Key,
			Kind:          httpapi.AgentMcpSecretPreviewKind(p.Kind),
			MaskedPreview: p.MaskedPreview,
		})
	}
	item := httpapi.AgentMcpServer{
		McpServerId:    row.McpServerID,
		Scope:          httpapi.AgentMcpServerScope(row.Scope),
		Name:           row.Name,
		Transport:      httpapi.AgentMcpTransport(row.Transport),
		Args:           decodeStringSlice(row.ArgsJson),
		AllowedTools:   decodeStringSlice(row.AllowedToolsJson),
		AuthConfigured: len(row.HeadersCiphertext) > 0 || len(row.EnvCiphertext) > 0,
		SecretPreviews: publicPreviews,
		Enabled:        row.Enabled,
		CreatedAt:      row.CreatedAt.Time,
		UpdatedAt:      row.UpdatedAt.Time,
	}
	if row.AgentActorID.Valid {
		id := row.AgentActorID.String
		item.AgentActorId = &id
	}
	if row.Url.Valid {
		u := row.Url.String
		item.Url = &u
	}
	if row.Command.Valid {
		c := row.Command.String
		item.Command = &c
	}
	return item
}

func projectAgentAPIServer(row store.AgentMcpServer) teamhubagentapi.AgentMcpServer {
	previews := decodeSecretMetadata(row.SecretMetadataJson)
	apiPreviews := make([]teamhubagentapi.AgentMcpSecretPreview, 0, len(previews))
	for _, p := range previews {
		apiPreviews = append(apiPreviews, teamhubagentapi.AgentMcpSecretPreview{
			Key:           p.Key,
			Kind:          teamhubagentapi.AgentMcpSecretPreviewKind(p.Kind),
			MaskedPreview: p.MaskedPreview,
		})
	}
	item := teamhubagentapi.AgentMcpServer{
		McpServerId:    row.McpServerID,
		Scope:          teamhubagentapi.AgentMcpServerScope(row.Scope),
		Name:           row.Name,
		Transport:      teamhubagentapi.AgentMcpTransport(row.Transport),
		Args:           decodeStringSlice(row.ArgsJson),
		AllowedTools:   decodeStringSlice(row.AllowedToolsJson),
		AuthConfigured: len(row.HeadersCiphertext) > 0 || len(row.EnvCiphertext) > 0,
		SecretPreviews: apiPreviews,
		Enabled:        row.Enabled,
		CreatedAt:      row.CreatedAt.Time,
		UpdatedAt:      row.UpdatedAt.Time,
	}
	if row.AgentActorID.Valid {
		id := row.AgentActorID.String
		item.AgentActorId = &id
	}
	if row.Url.Valid {
		u := row.Url.String
		item.Url = &u
	}
	if row.Command.Valid {
		c := row.Command.String
		item.Command = &c
	}
	return item
}

func decodeStringSlice(raw []byte) []string {
	var out []string
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	if out == nil {
		return []string{}
	}
	return out
}

func decodeSecretMetadata(raw []byte) []SecretMetadata {
	var out []SecretMetadata
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	if out == nil {
		return []SecretMetadata{}
	}
	return out
}

func sliceOrEmpty(input *[]string) []string {
	if input == nil {
		return []string{}
	}
	return *input
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}
