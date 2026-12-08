package externalchannel

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/secguard-go/webhookverify"
)

// Service owns external channel bindings, per-agent "Who can ask" external
// asker ACLs, bidirectional thread links, Sponsor-locked access requests, and
// deterministic outbound attribution watermarking.
type Service struct {
	pool          *pgxpool.Pool
	db            store.DBTX // optional test override; defaults to pool
	box           *secretbox.Box
	typedCards    *typedcard.Service
	publicBaseURL string
	now           func() time.Time
	replayWindow  time.Duration

	bindingsHookMu    sync.RWMutex
	onBindingsChanged func()
}

// New constructs an externalchannel Service backed by pool, secretbox
// encryption, and typedcard for Sponsor-locked external_access_request cards.
func New(pool *pgxpool.Pool, box *secretbox.Box, typedCards *typedcard.Service, publicBaseURL string) *Service {
	return &Service{
		pool:          pool,
		box:           box,
		typedCards:    typedCards,
		publicBaseURL: strings.TrimSpace(publicBaseURL),
		now:           time.Now,
		replayWindow:  DefaultReplayWindow,
	}
}

// SetClock overrides the clock used for timestamp replay checks in tests.
func (s *Service) SetClock(now func() time.Time) {
	if now == nil {
		s.now = time.Now
		return
	}
	s.now = now
}

// SetOnBindingsChanged registers an optional callback invoked whenever a
// channel binding is created, updated, or deleted so an active outbound
// TunnelClient can immediately reconcile routes with Relay.
func (s *Service) SetOnBindingsChanged(fn func()) {
	if s == nil {
		return
	}
	s.bindingsHookMu.Lock()
	s.onBindingsChanged = fn
	s.bindingsHookMu.Unlock()
}

func (s *Service) notifyBindingsChanged() {
	if s == nil {
		return
	}
	s.bindingsHookMu.RLock()
	fn := s.onBindingsChanged
	s.bindingsHookMu.RUnlock()
	if fn != nil {
		fn()
	}
}

func (s *Service) hasDB() bool {
	return s != nil && (s.db != nil || s.pool != nil)
}

func (s *Service) queries() *store.Queries {
	if s.db != nil {
		return store.New(s.db)
	}
	return store.New(s.pool)
}

// ResolveExternalAttribution reports whether the executing Agent's current
// Room or Task is linked to a non-Owner external channel thread (even if the
// thread was subsequently muted) or carries persisted work_items.external_taint
// inherited from a tainted parent Run. It implements
// agentconnectedapps.ExternalAttributionResolver.
func (s *Service) ResolveExternalAttribution(
	ctx context.Context,
	tenantID, agentActorID, roomID, taskID string,
) (agentconnectedapps.ExternalAttribution, error) {
	if !s.hasDB() || tenantID == "" || agentActorID == "" || (roomID == "" && taskID == "") {
		return agentconnectedapps.ExternalAttribution{}, nil
	}
	queries := s.queries()
	if taskID != "" {
		rawTaint, err := queries.GetWorkItemExternalTaint(ctx, store.GetWorkItemExternalTaintParams{
			ID:       taskID,
			TenantID: tenantID,
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return agentconnectedapps.ExternalAttribution{}, err
		}
		if taint := agentcredential.ParseExternalTaintJSON(rawTaint); taint.Tainted {
			asker := strings.TrimSpace(taint.AskerDisplayName)
			if asker == "" {
				asker = strings.TrimSpace(taint.AskerExternalUserID)
			}
			agentName := strings.TrimSpace(taint.AgentDisplayName)
			if agentName == "" {
				if info, infoErr := queries.GetExternalChannelAgentInfo(ctx, store.GetExternalChannelAgentInfoParams{
					AgentActorID: agentActorID,
					TenantID:     tenantID,
				}); infoErr == nil {
					agentName = info.AgentDisplayName
				}
			}
			return agentconnectedapps.ExternalAttribution{
				ExternalNonOwner: true,
				AskerDisplayName: asker,
				AgentDisplayName: agentName,
			}, nil
		}
	}
	row, err := queries.FindActiveNonOwnerExternalLinkForContext(ctx, store.FindActiveNonOwnerExternalLinkForContextParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
		TaskID:       taskID,
		RoomID:       roomID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return agentconnectedapps.ExternalAttribution{}, nil
	}
	if err != nil {
		return agentconnectedapps.ExternalAttribution{}, err
	}
	asker := strings.TrimSpace(row.TriggerDisplayName)
	if asker == "" {
		asker = row.TriggerExternalUserID
	}
	return agentconnectedapps.ExternalAttribution{
		ExternalNonOwner: true,
		AskerDisplayName: asker,
		AgentDisplayName: row.AgentDisplayName,
	}, nil
}

// ApplyToolWatermark applies the deterministic "asked by <name> via <agent>"
// watermark to connected-app write arguments. It implements
// agentconnectedapps.ExternalAttributionResolver.
func (s *Service) ApplyToolWatermark(toolSlug string, arguments map[string]any, askerName, agentName string) map[string]any {
	return ApplyToolArgumentsWatermark(toolSlug, arguments, askerName, agentName)
}

// ListAskers lists an Agent's external askers for a signed-in Tenant Human.
func (s *Service) ListAskers(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
	includeRevoked bool,
) ([]Asker, error) {
	if s == nil || s.pool == nil {
		return nil, ErrNotFound
	}
	queries := store.New(s.pool)
	if _, err := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
		AccountID:    accountID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	} else if err != nil {
		return nil, err
	}
	return s.listAskers(ctx, queries, tenantID, agentActorID, includeRevoked)
}

// ListAskersForAgent lists the calling Agent's external askers via Agent API.
func (s *Service) ListAskersForAgent(
	ctx context.Context,
	authz agentauth.Authorizer,
	token string,
	includeRevoked bool,
) ([]Asker, error) {
	auth, err := authz.Authorize(ctx, token, ActionListExternalAskers)
	if err != nil {
		return nil, err
	}
	return s.listAskers(ctx, store.New(s.pool), auth.TenantID, auth.AgentActorID, includeRevoked)
}

func (s *Service) listAskers(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID string,
	includeRevoked bool,
) ([]Asker, error) {
	rows, err := queries.ListExternalAskersForAgent(ctx, store.ListExternalAskersForAgentParams{
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		IncludeRevoked: includeRevoked,
	})
	if err != nil {
		return nil, err
	}
	out := make([]Asker, 0, len(rows))
	for _, row := range rows {
		out = append(out, askerFromRow(row))
	}
	return out, nil
}

// AllowAsker adds or reactivates an external asker on an Agent. Only the
// Agent's Sponsor may manage its "Who can ask" allowlist, capped at 200 active
// askers per Agent.
func (s *Service) AllowAsker(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
	input AllowAskerInput,
) (Asker, error) {
	if s == nil || s.pool == nil {
		return Asker{}, ErrNotFound
	}
	normalized, err := normalizeAllowAskerInput(input)
	if err != nil {
		return Asker{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Asker{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	authRow, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return Asker{}, err
	}
	asker, err := allowAskerInTx(ctx, queries, tenantID, agentActorID, authRow.CallerActorID, normalized)
	if err != nil {
		return Asker{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Asker{}, err
	}
	return asker, nil
}

// AllowAskerForAgent grants an external asker via Agent CLI, refusing any call
// originating from an active non-Owner external thread to prevent privilege
// escalation.
func (s *Service) AllowAskerForAgent(
	ctx context.Context,
	authz agentauth.Authorizer,
	token string,
	input AllowAskerInput,
) (Asker, error) {
	auth, err := authz.Authorize(ctx, token, ActionAllowExternalAsker)
	if err != nil {
		return Asker{}, err
	}
	if err := s.rejectIfExternalNonOwnerContext(ctx, auth); err != nil {
		return Asker{}, err
	}
	normalized, err := normalizeAllowAskerInput(input)
	if err != nil {
		return Asker{}, err
	}
	granter := auth.SponsorActorID
	if granter == "" {
		granter = auth.UserArtifactOwnerActorID
	}
	if granter == "" {
		return Asker{}, ErrForbidden
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Asker{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	asker, err := allowAskerInTx(ctx, store.New(tx), auth.TenantID, auth.AgentActorID, granter, normalized)
	if err != nil {
		return Asker{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Asker{}, err
	}
	return asker, nil
}

func allowAskerInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID, grantedByActorID string,
	input AllowAskerInput,
) (Asker, error) {
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "external-askers|"+tenantID+"|"+agentActorID); err != nil {
		return Asker{}, err
	}
	existing, err := queries.GetExternalAskerByIdentity(ctx, store.GetExternalAskerByIdentityParams{
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		Provider:       string(input.Provider),
		WorkspaceID:    input.WorkspaceID,
		ExternalUserID: input.ExternalUserID,
	})
	alreadyActive := err == nil && existing.Status == string(AskerStatusActive)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Asker{}, err
	}
	if !alreadyActive {
		count, countErr := queries.CountActiveExternalAskersForAgent(ctx, store.CountActiveExternalAskersForAgentParams{
			TenantID:     tenantID,
			AgentActorID: agentActorID,
		})
		if countErr != nil {
			return Asker{}, countErr
		}
		if count >= MaxActiveAskersPerAgent {
			return Asker{}, ErrAskerLimitReached
		}
	}
	row, err := queries.UpsertExternalAsker(ctx, store.UpsertExternalAskerParams{
		ID:               idgen.New("eask"),
		TenantID:         tenantID,
		AgentActorID:     agentActorID,
		Provider:         string(input.Provider),
		WorkspaceID:      input.WorkspaceID,
		ExternalUserID:   input.ExternalUserID,
		DisplayName:      input.DisplayName,
		GrantedByActorID: grantedByActorID,
	})
	if err != nil {
		return Asker{}, err
	}
	return askerFromRow(row), nil
}

// RevokeAsker revokes an external asker by ID. Only the Agent's Sponsor may
// revoke entries from its "Who can ask" allowlist.
func (s *Service) RevokeAsker(
	ctx context.Context,
	accountID, tenantID, agentActorID, askerID string,
) (Asker, error) {
	if s == nil || s.pool == nil {
		return Asker{}, ErrNotFound
	}
	askerID = strings.TrimSpace(askerID)
	if askerID == "" {
		return Asker{}, ErrInvalid
	}
	queries := store.New(s.pool)
	if _, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID); err != nil {
		return Asker{}, err
	}
	row, err := queries.RevokeExternalAskerByID(ctx, store.RevokeExternalAskerByIDParams{
		ID:           askerID,
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Asker{}, ErrNotFound
	}
	if err != nil {
		return Asker{}, err
	}
	return askerFromRow(row), nil
}

// RevokeAskerForAgent revokes an external asker by ID or external identity via
// Agent CLI, rejecting non-Owner external threads.
func (s *Service) RevokeAskerForAgent(
	ctx context.Context,
	authz agentauth.Authorizer,
	token, askerID string,
	provider Provider,
	workspaceID, externalUserID string,
) (Asker, error) {
	auth, err := authz.Authorize(ctx, token, ActionRevokeExternalAsker)
	if err != nil {
		return Asker{}, err
	}
	if err := s.rejectIfExternalNonOwnerContext(ctx, auth); err != nil {
		return Asker{}, err
	}
	queries := store.New(s.pool)
	if strings.TrimSpace(askerID) != "" {
		row, err := queries.RevokeExternalAskerByID(ctx, store.RevokeExternalAskerByIDParams{
			ID:           strings.TrimSpace(askerID),
			TenantID:     auth.TenantID,
			AgentActorID: auth.AgentActorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return Asker{}, ErrNotFound
		}
		if err != nil {
			return Asker{}, err
		}
		return askerFromRow(row), nil
	}
	p, err := ParseProvider(string(provider))
	if err != nil || strings.TrimSpace(workspaceID) == "" || strings.TrimSpace(externalUserID) == "" {
		return Asker{}, ErrInvalid
	}
	row, err := queries.RevokeExternalAskerByIdentity(ctx, store.RevokeExternalAskerByIdentityParams{
		TenantID:       auth.TenantID,
		AgentActorID:   auth.AgentActorID,
		Provider:       string(p),
		WorkspaceID:    strings.TrimSpace(workspaceID),
		ExternalUserID: strings.TrimSpace(externalUserID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Asker{}, ErrNotFound
	}
	if err != nil {
		return Asker{}, err
	}
	return askerFromRow(row), nil
}

// ListBindings lists an Agent's external channel bindings (with redacted
// credential metadata only).
func (s *Service) ListBindings(ctx context.Context, accountID, tenantID, agentActorID string) ([]Binding, error) {
	if s == nil || s.pool == nil {
		return nil, ErrNotFound
	}
	queries := store.New(s.pool)
	if _, err := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
		AccountID:    accountID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	} else if err != nil {
		return nil, err
	}
	return s.listBindings(ctx, queries, tenantID, agentActorID)
}

// ListBindingsForAgent lists the calling Agent's external channel bindings via
// Agent API.
func (s *Service) ListBindingsForAgent(ctx context.Context, authz agentauth.Authorizer, token string) ([]Binding, error) {
	auth, err := authz.Authorize(ctx, token, ActionListExternalBindings)
	if err != nil {
		return nil, err
	}
	return s.listBindings(ctx, store.New(s.pool), auth.TenantID, auth.AgentActorID)
}

func (s *Service) listBindings(ctx context.Context, queries *store.Queries, tenantID, agentActorID string) ([]Binding, error) {
	rows, err := queries.ListExternalChannelBindingsForAgent(ctx, store.ListExternalChannelBindingsForAgentParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if err != nil {
		return nil, err
	}
	out := make([]Binding, 0, len(rows))
	for _, row := range rows {
		out = append(out, bindingFromRow(row))
	}
	return out, nil
}

// CreateBinding creates an external channel binding for an Agent. Credentials
// are encrypted via secretbox and never returned in plaintext.
func (s *Service) CreateBinding(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
	input CreateBindingInput,
) (Binding, error) {
	if s == nil || s.pool == nil {
		return Binding{}, ErrNotFound
	}
	queries := store.New(s.pool)
	authRow, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return Binding{}, err
	}
	return s.createBinding(ctx, queries, tenantID, agentActorID, authRow.CallerActorID, input)
}

// CreateBindingForAgent creates an external channel binding via Agent CLI.
func (s *Service) CreateBindingForAgent(
	ctx context.Context,
	authz agentauth.Authorizer,
	token string,
	input CreateBindingInput,
) (Binding, error) {
	auth, err := authz.Authorize(ctx, token, ActionUpsertExternalBinding)
	if err != nil {
		return Binding{}, err
	}
	if err := s.rejectIfExternalNonOwnerContext(ctx, auth); err != nil {
		return Binding{}, err
	}
	creator := auth.SponsorActorID
	if creator == "" {
		creator = auth.UserArtifactOwnerActorID
	}
	if creator == "" {
		return Binding{}, ErrForbidden
	}
	return s.createBinding(ctx, store.New(s.pool), auth.TenantID, auth.AgentActorID, creator, input)
}

func (s *Service) createBinding(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID, createdByActorID string,
	input CreateBindingInput,
) (Binding, error) {
	provider, err := ParseProvider(string(input.Provider))
	if err != nil {
		return Binding{}, ErrInvalid
	}
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	if workspaceID == "" || utf8.RuneCountInString(workspaceID) > 160 {
		return Binding{}, ErrInvalid
	}
	workspaceName := sanitizeLabel(input.WorkspaceName, 160)
	botID := sanitizeLabel(input.ExternalBotID, 160)
	botHandle := sanitizeLabel(input.ExternalBotHandle, 120)
	ownerExtID := sanitizeLabel(input.OwnerExternalUserID, 160)

	var defaultRoom pgtype.Text
	if input.DefaultRoomID != nil && strings.TrimSpace(*input.DefaultRoomID) != "" {
		roomID := strings.TrimSpace(*input.DefaultRoomID)
		if err := validateBindingDefaultRoom(ctx, queries, tenantID, agentActorID, roomID); err != nil {
			return Binding{}, err
		}
		defaultRoom = pgtype.Text{String: roomID, Valid: true}
	}

	bindingID := idgen.New("echb")
	creds := BindingCredentials{
		SigningSecret:      strings.TrimSpace(input.SigningSecret),
		BotToken:           strings.TrimSpace(input.BotToken),
		ConfigRefreshToken: strings.TrimSpace(input.ConfigRefreshToken),
	}
	ciphertext, metaJSON, err := s.sealCredentials(tenantID, bindingID, creds)
	if err != nil {
		return Binding{}, err
	}

	mirrorOwner := true
	if input.MirrorOwnerReplies != nil {
		mirrorOwner = *input.MirrorOwnerReplies
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}

	row, err := queries.InsertExternalChannelBinding(ctx, store.InsertExternalChannelBindingParams{
		ID:                     bindingID,
		TenantID:               tenantID,
		AgentActorID:           agentActorID,
		Provider:               string(provider),
		WorkspaceID:            workspaceID,
		WorkspaceName:          workspaceName,
		ExternalBotID:          botID,
		ExternalBotHandle:      botHandle,
		OwnerExternalUserID:    ownerExtID,
		DefaultRoomID:          defaultRoom,
		RelayRouteID:           idgen.New("ecrt"),
		CredentialsCiphertext:  ciphertext,
		CredentialMetadataJson: metaJSON,
		MirrorOwnerReplies:     mirrorOwner,
		Enabled:                enabled,
		CreatedByActorID:       createdByActorID,
	})
	if err != nil {
		if isUniqueViolation(err) {
			return Binding{}, ErrConflict
		}
		if isForeignKeyViolation(err) {
			return Binding{}, ErrInvalid
		}
		return Binding{}, err
	}
	s.notifyBindingsChanged()
	return bindingFromRow(row), nil
}

// UpdateBinding modifies an existing external channel binding's settings or
// encrypted credentials.
func (s *Service) UpdateBinding(
	ctx context.Context,
	accountID, tenantID, agentActorID, bindingID string,
	input UpdateBindingInput,
) (Binding, error) {
	if s == nil || s.pool == nil {
		return Binding{}, ErrNotFound
	}
	queries := store.New(s.pool)
	if _, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID); err != nil {
		return Binding{}, err
	}
	return s.updateBinding(ctx, queries, tenantID, agentActorID, bindingID, input)
}

func (s *Service) updateBinding(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID, bindingID string,
	input UpdateBindingInput,
) (Binding, error) {
	existing, err := queries.GetExternalChannelBindingByID(ctx, store.GetExternalChannelBindingByIDParams{
		ID:           strings.TrimSpace(bindingID),
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Binding{}, ErrNotFound
	}
	if err != nil {
		return Binding{}, err
	}

	workspaceName := existing.WorkspaceName
	if input.WorkspaceName != nil {
		workspaceName = sanitizeLabel(*input.WorkspaceName, 160)
	}
	botID := existing.ExternalBotID
	if input.ExternalBotID != nil {
		botID = sanitizeLabel(*input.ExternalBotID, 160)
	}
	botHandle := existing.ExternalBotHandle
	if input.ExternalBotHandle != nil {
		botHandle = sanitizeLabel(*input.ExternalBotHandle, 120)
	}
	ownerExtID := existing.OwnerExternalUserID
	if input.OwnerExternalUserID != nil {
		ownerExtID = sanitizeLabel(*input.OwnerExternalUserID, 160)
	}
	defaultRoom := existing.DefaultRoomID
	if input.ClearDefaultRoomID {
		defaultRoom = pgtype.Text{}
	} else if input.DefaultRoomID != nil {
		trimmed := strings.TrimSpace(*input.DefaultRoomID)
		if trimmed == "" {
			defaultRoom = pgtype.Text{}
		} else {
			if err := validateBindingDefaultRoom(ctx, queries, tenantID, agentActorID, trimmed); err != nil {
				return Binding{}, err
			}
			defaultRoom = pgtype.Text{String: trimmed, Valid: true}
		}
	}
	mirrorOwner := existing.MirrorOwnerReplies
	if input.MirrorOwnerReplies != nil {
		mirrorOwner = *input.MirrorOwnerReplies
	}
	enabled := existing.Enabled
	if input.Enabled != nil {
		enabled = *input.Enabled
	}

	ciphertext := existing.CredentialsCiphertext
	metaJSON := existing.CredentialMetadataJson
	if input.SigningSecret != nil || input.BotToken != nil || input.ConfigRefreshToken != nil {
		creds, openErr := s.openCredentials(existing.TenantID, existing.ID, existing.CredentialsCiphertext)
		if openErr != nil {
			return Binding{}, openErr
		}
		if input.SigningSecret != nil {
			creds.SigningSecret = strings.TrimSpace(*input.SigningSecret)
		}
		if input.BotToken != nil {
			creds.BotToken = strings.TrimSpace(*input.BotToken)
		}
		if input.ConfigRefreshToken != nil {
			creds.ConfigRefreshToken = strings.TrimSpace(*input.ConfigRefreshToken)
		}
		ciphertext, metaJSON, err = s.sealCredentials(existing.TenantID, existing.ID, creds)
		if err != nil {
			return Binding{}, err
		}
	}

	row, err := queries.UpdateExternalChannelBinding(ctx, store.UpdateExternalChannelBindingParams{
		ID:                     existing.ID,
		TenantID:               tenantID,
		AgentActorID:           agentActorID,
		WorkspaceName:          workspaceName,
		ExternalBotID:          botID,
		ExternalBotHandle:      botHandle,
		OwnerExternalUserID:    ownerExtID,
		DefaultRoomID:          defaultRoom,
		CredentialsCiphertext:  ciphertext,
		CredentialMetadataJson: metaJSON,
		MirrorOwnerReplies:     mirrorOwner,
		Enabled:                enabled,
	})
	if err != nil {
		if isForeignKeyViolation(err) {
			return Binding{}, ErrInvalid
		}
		return Binding{}, err
	}
	s.notifyBindingsChanged()
	return bindingFromRow(row), nil
}

// DeleteBinding removes an external channel binding for an Agent.
func (s *Service) DeleteBinding(ctx context.Context, accountID, tenantID, agentActorID, bindingID string) error {
	if s == nil || s.pool == nil {
		return ErrNotFound
	}
	queries := store.New(s.pool)
	if _, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID); err != nil {
		return err
	}
	rows, err := queries.DeleteExternalChannelBinding(ctx, store.DeleteExternalChannelBindingParams{
		ID:           strings.TrimSpace(bindingID),
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if err != nil {
		return err
	}
	if rows == 0 {
		return ErrNotFound
	}
	s.notifyBindingsChanged()
	return nil
}

// DeleteBindingForAgent removes an external channel binding via Agent CLI.
func (s *Service) DeleteBindingForAgent(ctx context.Context, authz agentauth.Authorizer, token, bindingID string) error {
	auth, err := authz.Authorize(ctx, token, ActionDeleteExternalBinding)
	if err != nil {
		return err
	}
	if err := s.rejectIfExternalNonOwnerContext(ctx, auth); err != nil {
		return err
	}
	rows, err := store.New(s.pool).DeleteExternalChannelBinding(ctx, store.DeleteExternalChannelBindingParams{
		ID:           strings.TrimSpace(bindingID),
		TenantID:     auth.TenantID,
		AgentActorID: auth.AgentActorID,
	})
	if err != nil {
		return err
	}
	if rows == 0 {
		return ErrNotFound
	}
	s.notifyBindingsChanged()
	return nil
}

// ListConversationLinks lists bidirectional external thread links for an Agent.
func (s *Service) ListConversationLinks(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
	includeMuted bool,
	limit int,
) ([]ConversationLink, error) {
	if s == nil || s.pool == nil {
		return nil, ErrNotFound
	}
	queries := store.New(s.pool)
	if _, err := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
		AccountID:    accountID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	} else if err != nil {
		return nil, err
	}
	return s.listLinks(ctx, queries, tenantID, agentActorID, includeMuted, limit)
}

// ListConversationLinksForAgent lists external thread links via Agent CLI.
func (s *Service) ListConversationLinksForAgent(
	ctx context.Context,
	authz agentauth.Authorizer,
	token string,
	includeMuted bool,
	limit int,
) ([]ConversationLink, error) {
	auth, err := authz.Authorize(ctx, token, ActionListExternalLinks)
	if err != nil {
		return nil, err
	}
	return s.listLinks(ctx, store.New(s.pool), auth.TenantID, auth.AgentActorID, includeMuted, limit)
}

func (s *Service) listLinks(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID string,
	includeMuted bool,
	limit int,
) ([]ConversationLink, error) {
	if limit <= 0 {
		limit = DefaultLinkListLimit
	}
	if limit > MaxLinkListLimit {
		limit = MaxLinkListLimit
	}
	rows, err := queries.ListExternalConversationLinksForAgent(ctx, store.ListExternalConversationLinksForAgentParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
		IncludeMuted: includeMuted,
		PageLimit:    int32(limit),
	})
	if err != nil {
		return nil, err
	}
	out := make([]ConversationLink, 0, len(rows))
	for _, row := range rows {
		out = append(out, s.linkFromRow(row))
	}
	return out, nil
}

// LeaveThread mutes an external conversation link so the Agent stops routing
// or mirroring messages for that external thread (--leave-thread).
func (s *Service) LeaveThread(
	ctx context.Context,
	accountID, tenantID, agentActorID, linkID string,
) (ConversationLink, error) {
	if s == nil || s.pool == nil {
		return ConversationLink{}, ErrNotFound
	}
	queries := store.New(s.pool)
	authRow, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return ConversationLink{}, err
	}
	row, err := queries.MuteExternalConversationLink(ctx, store.MuteExternalConversationLinkParams{
		ID:             strings.TrimSpace(linkID),
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		MutedByActorID: authRow.CallerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ConversationLink{}, ErrNotFound
	}
	if err != nil {
		return ConversationLink{}, err
	}
	return s.linkFromRow(row), nil
}

// LeaveThreadForAgent mutes a linked external thread via Agent CLI, refusing
// calls from an external non-Owner context so an untrusted prompt cannot mute
// its own thread to clear attribution checks.
func (s *Service) LeaveThreadForAgent(
	ctx context.Context,
	authz agentauth.Authorizer,
	token, linkID string,
) (ConversationLink, error) {
	auth, err := authz.Authorize(ctx, token, ActionLeaveExternalThread)
	if err != nil {
		return ConversationLink{}, err
	}
	if err := s.rejectIfExternalNonOwnerContext(ctx, auth); err != nil {
		return ConversationLink{}, err
	}
	if !s.hasDB() {
		return ConversationLink{}, ErrNotFound
	}
	row, err := s.queries().MuteExternalConversationLink(ctx, store.MuteExternalConversationLinkParams{
		ID:             strings.TrimSpace(linkID),
		TenantID:       auth.TenantID,
		AgentActorID:   auth.AgentActorID,
		MutedByActorID: auth.AgentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ConversationLink{}, ErrNotFound
	}
	if err != nil {
		return ConversationLink{}, err
	}
	return s.linkFromRow(row), nil
}

// ListConversationContext returns untrusted read-only context entries recorded
// from non-allowlisted comments inside a linked external thread.
func (s *Service) ListConversationContext(
	ctx context.Context,
	accountID, tenantID, agentActorID, linkID string,
	limit int,
) ([]ContextEntry, error) {
	if s == nil || s.pool == nil {
		return nil, ErrNotFound
	}
	queries := store.New(s.pool)
	if _, err := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
		AccountID:    accountID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	} else if err != nil {
		return nil, err
	}
	if _, err := queries.GetExternalConversationLinkByID(ctx, store.GetExternalConversationLinkByIDParams{
		ID:           strings.TrimSpace(linkID),
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	} else if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	rows, err := queries.ListExternalConversationContext(ctx, store.ListExternalConversationContextParams{
		LinkID:    strings.TrimSpace(linkID),
		TenantID:  tenantID,
		PageLimit: int32(limit),
	})
	if err != nil {
		return nil, err
	}
	out := make([]ContextEntry, 0, len(rows))
	for _, row := range rows {
		out = append(out, ContextEntry{
			ID:                row.ID,
			LinkID:            row.LinkID,
			ExternalUserID:    row.ExternalUserID,
			DisplayName:       row.DisplayName,
			ExternalMessageID: row.ExternalMessageID,
			Body:              row.Body,
			CanAuthorize:      row.CanAuthorize,
			ReceivedAt:        row.ReceivedAt.Time,
		})
	}
	return out, nil
}

// ReceiveInbound verifies and routes a direct HTTP webhook callback for a
// bound external channel route (Slack, GitHub, or Linear).
func (s *Service) ReceiveInbound(
	ctx context.Context,
	provider Provider,
	relayRouteID string,
	headers http.Header,
	rawBody []byte,
) (InboundOutcome, error) {
	if s == nil || s.pool == nil {
		return InboundOutcome{}, ErrNotFound
	}
	if len(rawBody) > MaxInboundBodyBytes {
		return InboundOutcome{}, ErrInvalid
	}
	parsedProvider, err := ParseProvider(string(provider))
	if err != nil {
		return InboundOutcome{}, ErrInvalid
	}
	queries := store.New(s.pool)
	bindingRow, err := queries.GetExternalChannelBindingByRelayRoute(ctx, strings.TrimSpace(relayRouteID))
	if errors.Is(err, pgx.ErrNoRows) {
		return InboundOutcome{}, ErrNotFound
	}
	if err != nil {
		return InboundOutcome{}, err
	}
	if Provider(bindingRow.Provider) != parsedProvider {
		return InboundOutcome{}, ErrNotFound
	}
	if !bindingRow.Enabled {
		return InboundOutcome{Status: "disabled"}, ErrBindingDisabled
	}

	creds, err := s.openCredentials(bindingRow.TenantID, bindingRow.ID, bindingRow.CredentialsCiphertext)
	if err != nil {
		return InboundOutcome{}, err
	}
	if err := VerifyInboundSignature(parsedProvider, creds.SigningSecret, headers, rawBody, s.now().UTC(), s.replayWindow); err != nil {
		return InboundOutcome{Status: "signature_invalid"}, ErrSignatureInvalid
	}

	return s.routeVerifiedPayload(ctx, bindingRow, headers, rawBody)
}

// ReceiveRelayEnvelope routes an envelope whose signature was already verified
// by a trusted self-hosted Relay connector-ingress node.
func (s *Service) ReceiveRelayEnvelope(
	ctx context.Context,
	provider Provider,
	relayRouteID string,
	headers http.Header,
	rawBody []byte,
) (InboundOutcome, error) {
	if s == nil || s.pool == nil {
		return InboundOutcome{}, ErrNotFound
	}
	if len(rawBody) > MaxInboundBodyBytes {
		return InboundOutcome{}, ErrInvalid
	}
	parsedProvider, err := ParseProvider(string(provider))
	if err != nil {
		return InboundOutcome{}, ErrInvalid
	}
	bindingRow, err := store.New(s.pool).GetExternalChannelBindingByRelayRoute(ctx, strings.TrimSpace(relayRouteID))
	if errors.Is(err, pgx.ErrNoRows) {
		return InboundOutcome{}, ErrNotFound
	}
	if err != nil {
		return InboundOutcome{}, err
	}
	if Provider(bindingRow.Provider) != parsedProvider {
		return InboundOutcome{}, ErrNotFound
	}
	if !bindingRow.Enabled {
		return InboundOutcome{Status: "disabled"}, ErrBindingDisabled
	}
	return s.routeVerifiedPayload(ctx, bindingRow, headers, rawBody)
}

// IngestInbound durably ingests one HMAC-verified TunnelEnvelope delivered by
// TunnelClient from a trusted Relay connector-ingress node.
func (s *Service) IngestInbound(ctx context.Context, env TunnelEnvelope) (InboundOutcome, error) {
	headers := make(http.Header, len(env.Headers))
	for k, v := range env.Headers {
		headers.Set(k, v)
	}
	return s.ReceiveRelayEnvelope(ctx, env.Provider, env.RouteID, headers, env.Payload)
}

// ListActiveRelayRoutes loads all enabled external channel bindings that carry
// a valid decrypted webhook signing secret for registration on Relay
// connector-ingress.
func (s *Service) ListActiveRelayRoutes(ctx context.Context) ([]TunnelRoute, error) {
	if s == nil || s.pool == nil {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, tenant_id, relay_route_id, provider, credentials_ciphertext
		FROM external_channel_bindings
		WHERE enabled = true
		  AND credentials_ciphertext IS NOT NULL
		ORDER BY updated_at DESC, id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []TunnelRoute
	for rows.Next() {
		var bindingID, tenantID, routeID, providerRaw string
		var ciphertext []byte
		if err := rows.Scan(&bindingID, &tenantID, &routeID, &providerRaw, &ciphertext); err != nil {
			return nil, err
		}
		provider, pErr := ParseProvider(providerRaw)
		if pErr != nil {
			continue
		}
		creds, openErr := s.openCredentials(tenantID, bindingID, ciphertext)
		if openErr != nil {
			continue
		}
		secret := strings.TrimSpace(creds.SigningSecret)
		if len(secret) < 8 || len(secret) > 512 {
			continue
		}
		out = append(out, TunnelRoute{
			RouteID:       strings.TrimSpace(routeID),
			Provider:      provider,
			SigningSecret: secret,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Service) routeVerifiedPayload(
	ctx context.Context,
	binding store.ExternalChannelBinding,
	headers http.Header,
	rawBody []byte,
) (InboundOutcome, error) {
	parsed, err := ParseInboundEvent(
		Provider(binding.Provider),
		binding.WorkspaceID,
		binding.ExternalBotID,
		binding.ExternalBotHandle,
		headers,
		rawBody,
	)
	if err != nil {
		return InboundOutcome{}, err
	}
	if parsed.SlackChallenge != "" {
		return InboundOutcome{Status: "url_verification", Challenge: parsed.SlackChallenge}, nil
	}
	if parsed.Ignore {
		return InboundOutcome{Status: "ignored"}, nil
	}
	if !workspaceMatchesBinding(Provider(binding.Provider), binding.WorkspaceID, parsed.WorkspaceID) {
		return InboundOutcome{Status: "ignored"}, nil
	}
	safeExternalURL := sanitizeExternalURL(parsed.ExternalURL)

	queries := store.New(s.pool)
	dedupeKey := webhookverify.SignedDedupeKey(webhookverify.Provider(binding.Provider), headers, rawBody)
	if dedupeKey != "" {
		claimed, dedupeErr := queries.ClaimExternalChannelInboundDedupe(ctx, store.ClaimExternalChannelInboundDedupeParams{
			BindingID:  binding.ID,
			DedupeKey:  dedupeKey,
			ReceivedAt: pgtype.Timestamptz{Time: s.now().UTC(), Valid: true},
		})
		if dedupeErr != nil {
			return InboundOutcome{}, dedupeErr
		}
		if claimed == 0 {
			return InboundOutcome{Status: "duplicate"}, nil
		}
	}
	agentInfo, err := queries.GetExternalChannelAgentInfo(ctx, store.GetExternalChannelAgentInfoParams{
		AgentActorID: binding.AgentActorID,
		TenantID:     binding.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return InboundOutcome{}, ErrNotFound
	}
	if err != nil {
		return InboundOutcome{}, err
	}

	// Check whether this external thread is already linked.
	existingLink, linkErr := queries.GetExternalConversationLinkByThread(ctx, store.GetExternalConversationLinkByThreadParams{
		TenantID:     binding.TenantID,
		AgentActorID: binding.AgentActorID,
		Provider:     string(parsed.Provider),
		WorkspaceID:  parsed.WorkspaceID,
		ChannelID:    parsed.ChannelID,
		ThreadID:     parsed.ThreadID,
	})
	hasExistingLink := linkErr == nil
	if linkErr != nil && !errors.Is(linkErr, pgx.ErrNoRows) {
		return InboundOutcome{}, linkErr
	}
	if hasExistingLink && existingLink.MutedAt.Valid {
		return InboundOutcome{Status: "muted", LinkID: existingLink.ID}, nil
	}
	if !hasExistingLink && !parsed.DirectTrigger {
		return InboundOutcome{Status: "ignored"}, nil
	}

	// Hard Security Rule (Section 3.3): Default deny.
	// Only the Owner (matching binding.OwnerExternalUserID) or an active row in
	// agent_external_askers may trigger the Agent externally.
	isOwner := binding.OwnerExternalUserID != "" &&
		subtle.ConstantTimeCompare([]byte(binding.OwnerExternalUserID), []byte(parsed.ExternalUserID)) == 1
	isAllowlisted := false
	askerDisplayName := parsed.DisplayName
	if !isOwner {
		askerRow, askerErr := queries.GetExternalAskerByIdentity(ctx, store.GetExternalAskerByIdentityParams{
			TenantID:       binding.TenantID,
			AgentActorID:   binding.AgentActorID,
			Provider:       string(parsed.Provider),
			WorkspaceID:    parsed.WorkspaceID,
			ExternalUserID: parsed.ExternalUserID,
		})
		if askerErr == nil && askerRow.Status == string(AskerStatusActive) {
			isAllowlisted = true
			if strings.TrimSpace(askerRow.DisplayName) != "" {
				askerDisplayName = askerRow.DisplayName
			}
		} else if askerErr != nil && !errors.Is(askerErr, pgx.ErrNoRows) {
			return InboundOutcome{}, askerErr
		}
	}

	if !isOwner && !isAllowlisted {
		// Rule: Non-allowlisted comments inside an already-linked external
		// thread are stored strictly as untrusted read-only context
		// (CanAuthorize=false), NEVER triggering execution or approvals.
		if hasExistingLink {
			ctxEntry, err := queries.InsertExternalConversationContext(ctx, store.InsertExternalConversationContextParams{
				ID:                idgen.New("ectx"),
				LinkID:            existingLink.ID,
				TenantID:          binding.TenantID,
				ExternalUserID:    parsed.ExternalUserID,
				DisplayName:       parsed.DisplayName,
				ExternalMessageID: parsed.ExternalMessageID,
				Body:              truncateBody(parsed.Body, 8000),
			})
			if err != nil {
				return InboundOutcome{}, err
			}
			return InboundOutcome{
				Status:         "context_only",
				LinkID:         existingLink.ID,
				RoomID:         existingLink.RoomID,
				ContextEntryID: ctxEntry.ID,
				CanAuthorize:   false,
				Executed:       false,
			}, nil
		}

		// Rule: Unauthorized external asker attempting to trigger the Agent ->
		// DO NOT execute; post an external_access_request TypedCard with
		// DeciderActorID strictly locked to the Sponsor.
		if s.typedCards == nil {
			return InboundOutcome{Status: "denied_unauthorized", CanAuthorize: false, Executed: false}, nil
		}
		confirmRoomID, err := s.resolveSponsorRoom(ctx, binding, agentInfo.SponsorActorID)
		if err != nil || confirmRoomID == "" {
			return InboundOutcome{Status: "denied_unauthorized", CanAuthorize: false, Executed: false}, err
		}
		card, err := s.typedCards.OpenExternalAccessRequest(
			ctx,
			binding.TenantID,
			confirmRoomID,
			binding.AgentActorID,
			agentInfo.SponsorActorID,
			typedcard.ExternalAccessRequestDecision{
				AgentActorID:        binding.AgentActorID,
				AgentDisplayName:    agentInfo.AgentDisplayName,
				Provider:            string(parsed.Provider),
				WorkspaceID:         parsed.WorkspaceID,
				WorkspaceName:       binding.WorkspaceName,
				ExternalUserID:      parsed.ExternalUserID,
				ExternalDisplayName: parsed.DisplayName,
				ChannelID:           parsed.ChannelID,
				ThreadID:            parsed.ThreadID,
				ExternalURL:         safeExternalURL,
				MessagePreview:      truncateBody(parsed.Body, 500),
			},
		)
		if err != nil {
			return InboundOutcome{}, err
		}
		return InboundOutcome{
			Status:       "access_requested",
			RoomID:       confirmRoomID,
			MessageID:    card.MessageID,
			DecisionID:   card.DecisionID,
			CanAuthorize: false,
			Executed:     false,
		}, nil
	}

	// Authorized trigger (Owner or active allowlisted external asker).
	var targetRoomID string
	if hasExistingLink {
		targetRoomID = existingLink.RoomID
	} else {
		var roomErr error
		targetRoomID, roomErr = s.resolveSponsorRoom(ctx, binding, agentInfo.SponsorActorID)
		if roomErr != nil || targetRoomID == "" {
			return InboundOutcome{}, ErrNotFound
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return InboundOutcome{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	txQueries := store.New(tx)

	sponsor, err := txQueries.GetActor(ctx, store.GetActorParams{ID: agentInfo.SponsorActorID, TenantID: binding.TenantID})
	if err != nil {
		return InboundOutcome{}, err
	}
	agentActor, err := txQueries.GetActor(ctx, store.GetActorParams{ID: binding.AgentActorID, TenantID: binding.TenantID})
	if err != nil {
		return InboundOutcome{}, err
	}

	fenced := FenceUntrustedExternalMessage(
		parsed.Provider,
		parsed.WorkspaceID,
		parsed.ChannelID,
		parsed.ThreadID,
		askerDisplayName,
		parsed.ExternalUserID,
		truncateBody(parsed.Body, maxRoutedInboundBodyRunes),
	)
	attributionNote := ""
	if !isOwner {
		attributionNote = "\n[" + FormatAttributionWatermark(askerDisplayName, agentInfo.AgentDisplayName) + "; sponsor approval required for any external write]"
	}
	content, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "reference", Content: "@" + agentActor.DisplayName, Target: agentActor.ID, TargetType: "agent"},
		{Type: "text", Content: " " + fenced + attributionNote},
	})
	if err != nil {
		return InboundOutcome{}, err
	}
	messageID := idgen.New("message")
	// Upsert the external conversation link BEFORE creating and publishing the
	// Message so room_events -> place_agent_inbox_input observes the updated
	// triggered_by_owner flag in the same transaction without any race window.
	linkRow, err := txQueries.UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
		ID:                    idgen.New("ecl"),
		TenantID:              binding.TenantID,
		BindingID:             pgtype.Text{String: binding.ID, Valid: true},
		AgentActorID:          binding.AgentActorID,
		Provider:              string(parsed.Provider),
		WorkspaceID:           parsed.WorkspaceID,
		ChannelID:             parsed.ChannelID,
		ThreadID:              parsed.ThreadID,
		RoomID:                targetRoomID,
		ThreadRootMessageID:   pgtype.Text{String: messageID, Valid: true},
		TriggerExternalUserID: parsed.ExternalUserID,
		TriggerDisplayName:    askerDisplayName,
		TriggeredByOwner:      isOwner,
		ExternalUrl:           safeExternalURL,
	})
	if err != nil {
		return InboundOutcome{}, err
	}
	created, err := messagecreation.Create(ctx, txQueries, messagecreation.Draft{
		ID:               messageID,
		TenantID:         binding.TenantID,
		RoomID:           targetRoomID,
		Author:           sponsor,
		Content:          content,
		Kind:             "agent_runtime",
		DeliveryMode:     "queue",
		ExternalTrigger:  true,
		ExternalNonOwner: !isOwner,
	})
	if err != nil {
		return InboundOutcome{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return InboundOutcome{}, err
	}

	return InboundOutcome{
		Status:           "routed",
		LinkID:           linkRow.ID,
		RoomID:           targetRoomID,
		MessageID:        created.Message.ID,
		CanAuthorize:     isOwner,
		Executed:         true,
		TriggeredByOwner: isOwner,
	}, nil
}

// PrepareOutboundReply formats an outbound reply for a linked external thread,
// honoring --leave-thread muting and mirror_owner_replies, attaching the
// "Open in Linger" deep link, and deterministically appending the
// "asked by <name> via <agent>" watermark for non-Owner triggers.
func (s *Service) PrepareOutboundReply(
	ctx context.Context,
	tenantID, agentActorID string,
	input OutboundReplyInput,
) (OutboundReply, error) {
	if s == nil || s.pool == nil {
		return OutboundReply{}, ErrNotFound
	}
	linkID := strings.TrimSpace(input.LinkID)
	if linkID == "" || strings.TrimSpace(input.Body) == "" {
		return OutboundReply{}, ErrInvalid
	}
	queries := store.New(s.pool)
	linkRow, err := queries.GetExternalConversationLinkByID(ctx, store.GetExternalConversationLinkByIDParams{
		ID:           linkID,
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return OutboundReply{}, ErrNotFound
	}
	if err != nil {
		return OutboundReply{}, err
	}
	if linkRow.MutedAt.Valid {
		return OutboundReply{}, ErrThreadMuted
	}

	// Check binding mirror_owner_replies when mirroring an Owner reply.
	if input.AuthoredByOwner && linkRow.BindingID.Valid {
		if bindingRow, bErr := queries.GetExternalChannelBindingByID(ctx, store.GetExternalChannelBindingByIDParams{
			ID:           linkRow.BindingID.String,
			TenantID:     tenantID,
			AgentActorID: agentActorID,
		}); bErr == nil && !bindingRow.MirrorOwnerReplies {
			return OutboundReply{
				LinkID:              linkRow.ID,
				Provider:            Provider(linkRow.Provider),
				WorkspaceID:         linkRow.WorkspaceID,
				ChannelID:           linkRow.ChannelID,
				ThreadID:            linkRow.ThreadID,
				DeepLink:            s.deepLinkForRow(linkRow),
				SkippedMirrorPolicy: true,
			}, nil
		}
	}

	agentInfo, err := queries.GetExternalChannelAgentInfo(ctx, store.GetExternalChannelAgentInfoParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
	})
	if err != nil {
		return OutboundReply{}, err
	}

	body := strings.TrimSpace(input.Body)
	deepLink := s.deepLinkForRow(linkRow)
	if input.IncludeDeepLink {
		body = body + "\n\n[" + deepLink.Label + "](" + deepLink.URL + ")"
	}

	// Hard Security Rule: Deterministically append "asked by <name> via <agent>"
	// whenever the external thread was triggered by a non-Owner (code-level,
	// never optional or prompt-only!).
	attributionApplied := false
	footer := ""
	if !linkRow.TriggeredByOwner {
		askerName := strings.TrimSpace(linkRow.TriggerDisplayName)
		if askerName == "" {
			askerName = linkRow.TriggerExternalUserID
		}
		footer = FormatAttributionWatermark(askerName, agentInfo.AgentDisplayName)
		body = AppendAttributionWatermark(body, askerName, agentInfo.AgentDisplayName)
		attributionApplied = true
	}

	_ = queries.TouchExternalConversationLinkOutbound(ctx, store.TouchExternalConversationLinkOutboundParams{
		ID:       linkRow.ID,
		TenantID: tenantID,
	})

	return OutboundReply{
		LinkID:             linkRow.ID,
		Provider:           Provider(linkRow.Provider),
		WorkspaceID:        linkRow.WorkspaceID,
		ChannelID:          linkRow.ChannelID,
		ThreadID:           linkRow.ThreadID,
		Body:               body,
		AttributionApplied: attributionApplied,
		AttributionFooter:  footer,
		DeepLink:           deepLink,
	}, nil
}

// PrepareOutboundReplyForAgent prepares a watermarked, deep-linked outbound
// reply via Agent CLI.
func (s *Service) PrepareOutboundReplyForAgent(
	ctx context.Context,
	authz agentauth.Authorizer,
	token string,
	input OutboundReplyInput,
) (OutboundReply, error) {
	auth, err := authz.Authorize(ctx, token, ActionPrepareExternalReply)
	if err != nil {
		return OutboundReply{}, err
	}
	reply, err := s.PrepareOutboundReply(ctx, auth.TenantID, auth.AgentActorID, input)
	if err != nil {
		return OutboundReply{}, err
	}
	if auth.ExternalAttribution.ExternalNonOwner && !reply.AttributionApplied && !reply.SkippedMirrorPolicy {
		askerName := strings.TrimSpace(auth.ExternalAttribution.AskerDisplayName)
		agentName := strings.TrimSpace(auth.ExternalAttribution.AgentDisplayName)
		if askerName == "" {
			askerName = "external user"
		}
		reply.AttributionFooter = FormatAttributionWatermark(askerName, agentName)
		reply.Body = AppendAttributionWatermark(reply.Body, askerName, agentName)
		reply.AttributionApplied = true
	}
	return reply, nil
}

const maxRoutedInboundBodyRunes = 16000

func validateBindingDefaultRoom(ctx context.Context, queries *store.Queries, tenantID, agentActorID, roomID string) error {
	agentInfo, err := queries.GetExternalChannelAgentInfo(ctx, store.GetExternalChannelAgentInfoParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if _, err := queries.ValidateWebhookTargetRoom(ctx, store.ValidateWebhookTargetRoomParams{
		OwnerActorID: agentInfo.SponsorActorID,
		RoomID:       roomID,
		TenantID:     tenantID,
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrForbidden
		}
		return err
	}
	return nil
}

// workspaceMatchesBinding enforces that an inbound event belongs to the bound
// external workspace/org/repository so a shared signing secret cannot route or
// authorize identities across unrelated workspaces.
func workspaceMatchesBinding(provider Provider, bindingWorkspaceID, eventWorkspaceID string) bool {
	bound := strings.TrimSpace(bindingWorkspaceID)
	event := strings.TrimSpace(eventWorkspaceID)
	if bound == "" {
		return false
	}
	if event == "" {
		return true
	}
	switch provider {
	case ProviderGitHub:
		if strings.EqualFold(bound, event) {
			return true
		}
		// Allow an org-level GitHub binding (e.g. "acme") to match repos under "acme/<repo>".
		if !strings.Contains(bound, "/") {
			return strings.HasPrefix(strings.ToLower(event), strings.ToLower(bound)+"/")
		}
		return false
	default:
		return event == bound
	}
}

func (s *Service) resolveSponsorRoom(ctx context.Context, binding store.ExternalChannelBinding, sponsorActorID string) (string, error) {
	defaultRoom := ""
	if binding.DefaultRoomID.Valid {
		defaultRoom = strings.TrimSpace(binding.DefaultRoomID.String)
	}
	if s.typedCards != nil {
		roomID, err := s.typedCards.ConfirmationRoom(ctx, typedcard.ConfirmationScope{
			TenantID:     binding.TenantID,
			AgentActorID: binding.AgentActorID,
			RoomID:       defaultRoom,
		}, sponsorActorID)
		if err != nil {
			return "", err
		}
		if roomID == "" {
			return "", ErrNotFound
		}
		return roomID, nil
	}
	if defaultRoom == "" || s.pool == nil {
		return "", ErrNotFound
	}
	if _, err := store.New(s.pool).ValidateWebhookTargetRoom(ctx, store.ValidateWebhookTargetRoomParams{
		OwnerActorID: sponsorActorID,
		RoomID:       defaultRoom,
		TenantID:     binding.TenantID,
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", ErrForbidden
		}
		return "", err
	}
	return defaultRoom, nil
}

func (s *Service) rejectIfExternalNonOwnerContext(ctx context.Context, auth agentauth.Authorization) error {
	// Immutable Run Token or Run-level external non-Owner taint takes precedence
	// and cannot be cleared by muting external_conversation_links.
	if auth.ExternalAttribution.ExternalNonOwner {
		return ErrForbidden
	}
	attr, err := s.ResolveExternalAttribution(ctx, auth.TenantID, auth.AgentActorID, auth.RoomID, auth.ParticipantTaskID)
	if err != nil {
		return err
	}
	if attr.ExternalNonOwner {
		return ErrForbidden
	}
	return nil
}

func externalChannelCredentialsAAD(tenantID, bindingID string) ([]byte, error) {
	return secretbox.BuildAAD("external_channel_bindings", tenantID, bindingID, "credentials")
}

func (s *Service) sealCredentials(tenantID, bindingID string, creds BindingCredentials) ([]byte, []byte, error) {
	meta := CredentialMetadata{
		HasSigningSecret:      creds.SigningSecret != "",
		HasBotToken:           creds.BotToken != "",
		HasConfigRefreshToken: creds.ConfigRefreshToken != "",
		SigningSecretPreview:  redactPreview(creds.SigningSecret),
	}
	metaJSON, err := json.Marshal(meta)
	if err != nil {
		return nil, nil, err
	}
	if !meta.HasSigningSecret && !meta.HasBotToken && !meta.HasConfigRefreshToken {
		return nil, metaJSON, nil
	}
	if s.box == nil {
		return nil, nil, ErrStorageUnavailable
	}
	raw, err := json.Marshal(creds)
	if err != nil {
		return nil, nil, err
	}
	aad, err := externalChannelCredentialsAAD(tenantID, bindingID)
	if err != nil {
		return nil, nil, err
	}
	sealed, err := s.box.SealWithAAD(raw, aad)
	if err != nil {
		return nil, nil, err
	}
	return sealed, metaJSON, nil
}

func (s *Service) openCredentials(tenantID, bindingID string, sealed []byte) (BindingCredentials, error) {
	if len(sealed) == 0 {
		return BindingCredentials{}, nil
	}
	if s.box == nil {
		return BindingCredentials{}, ErrStorageUnavailable
	}
	aad, err := externalChannelCredentialsAAD(tenantID, bindingID)
	if err != nil {
		return BindingCredentials{}, err
	}
	plain, _, err := s.box.OpenWithAADOrLegacy(sealed, aad)
	if err != nil {
		return BindingCredentials{}, err
	}
	var creds BindingCredentials
	if err := json.Unmarshal(plain, &creds); err != nil {
		return BindingCredentials{}, err
	}
	return creds, nil
}

func authorizeHumanWrite(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, agentActorID string,
) (store.AuthorizeExternalChannelWriteRow, error) {
	row, err := queries.AuthorizeExternalChannelWrite(ctx, store.AuthorizeExternalChannelWriteParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
		AccountID:    accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		// Distinguish non-existent Agent (404) from non-Sponsor Human (403).
		if _, readErr := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
			AgentActorID: agentActorID,
			TenantID:     tenantID,
			AccountID:    accountID,
		}); readErr == nil {
			return store.AuthorizeExternalChannelWriteRow{}, ErrForbidden
		}
		return store.AuthorizeExternalChannelWriteRow{}, ErrNotFound
	}
	return row, err
}

func normalizeAllowAskerInput(input AllowAskerInput) (AllowAskerInput, error) {
	provider, err := ParseProvider(string(input.Provider))
	if err != nil {
		return AllowAskerInput{}, ErrInvalid
	}
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	externalUserID := strings.TrimSpace(input.ExternalUserID)
	if workspaceID == "" || externalUserID == "" ||
		utf8.RuneCountInString(workspaceID) > 160 || utf8.RuneCountInString(externalUserID) > 160 {
		return AllowAskerInput{}, ErrInvalid
	}
	displayName := sanitizeLabel(input.DisplayName, 160)
	if displayName == "" {
		displayName = externalUserID
	}
	return AllowAskerInput{
		Provider:       provider,
		WorkspaceID:    workspaceID,
		ExternalUserID: externalUserID,
		DisplayName:    displayName,
	}, nil
}

func askerFromRow(row store.AgentExternalAsker) Asker {
	out := Asker{
		ID:               row.ID,
		TenantID:         row.TenantID,
		AgentActorID:     row.AgentActorID,
		Provider:         Provider(row.Provider),
		WorkspaceID:      row.WorkspaceID,
		ExternalUserID:   row.ExternalUserID,
		DisplayName:      row.DisplayName,
		GrantedByActorID: row.GrantedByActorID,
		Status:           AskerStatus(row.Status),
		CreatedAt:        row.CreatedAt.Time,
		UpdatedAt:        row.UpdatedAt.Time,
	}
	if row.RevokedAt.Valid {
		t := row.RevokedAt.Time
		out.RevokedAt = &t
	}
	return out
}

func bindingFromRow(row store.ExternalChannelBinding) Binding {
	var meta CredentialMetadata
	_ = json.Unmarshal(row.CredentialMetadataJson, &meta)
	out := Binding{
		ID:                  row.ID,
		TenantID:            row.TenantID,
		AgentActorID:        row.AgentActorID,
		Provider:            Provider(row.Provider),
		WorkspaceID:         row.WorkspaceID,
		WorkspaceName:       row.WorkspaceName,
		ExternalBotID:       row.ExternalBotID,
		ExternalBotHandle:   row.ExternalBotHandle,
		OwnerExternalUserID: row.OwnerExternalUserID,
		RelayRouteID:        row.RelayRouteID,
		Credentials:         meta,
		MirrorOwnerReplies:  row.MirrorOwnerReplies,
		Enabled:             row.Enabled,
		CreatedByActorID:    row.CreatedByActorID,
		CreatedAt:           row.CreatedAt.Time,
		UpdatedAt:           row.UpdatedAt.Time,
	}
	if row.DefaultRoomID.Valid {
		v := row.DefaultRoomID.String
		out.DefaultRoomID = &v
	}
	return out
}

func (s *Service) linkFromRow(row store.ExternalConversationLink) ConversationLink {
	out := ConversationLink{
		ID:                    row.ID,
		TenantID:              row.TenantID,
		AgentActorID:          row.AgentActorID,
		Provider:              Provider(row.Provider),
		WorkspaceID:           row.WorkspaceID,
		ChannelID:             row.ChannelID,
		ThreadID:              row.ThreadID,
		RoomID:                row.RoomID,
		TriggerExternalUserID: row.TriggerExternalUserID,
		TriggerDisplayName:    row.TriggerDisplayName,
		TriggeredByOwner:      row.TriggeredByOwner,
		ExternalURL:           row.ExternalUrl,
		DeepLink:              s.deepLinkForRow(row),
		CreatedAt:             row.CreatedAt.Time,
		UpdatedAt:             row.UpdatedAt.Time,
	}
	if row.BindingID.Valid {
		v := row.BindingID.String
		out.BindingID = &v
	}
	if row.ThreadRootMessageID.Valid {
		v := row.ThreadRootMessageID.String
		out.ThreadRootMessageID = &v
	}
	if row.TaskID.Valid {
		v := row.TaskID.String
		out.TaskID = &v
	}
	if row.MutedAt.Valid {
		t := row.MutedAt.Time
		out.MutedAt = &t
	}
	if row.MutedByActorID.Valid {
		v := row.MutedByActorID.String
		out.MutedByActorID = &v
	}
	if row.LastInboundAt.Valid {
		t := row.LastInboundAt.Time
		out.LastInboundAt = &t
	}
	if row.LastOutboundAt.Valid {
		t := row.LastOutboundAt.Time
		out.LastOutboundAt = &t
	}
	return out
}

func (s *Service) deepLinkForRow(row store.ExternalConversationLink) DeepLink {
	rootMsg := ""
	if row.ThreadRootMessageID.Valid {
		rootMsg = row.ThreadRootMessageID.String
	}
	taskID := ""
	if row.TaskID.Valid {
		taskID = row.TaskID.String
	}
	return BuildDeepLink(s.publicBaseURL, row.TenantID, row.RoomID, rootMsg, taskID)
}

func redactPreview(secret string) string {
	trimmed := strings.TrimSpace(secret)
	if trimmed == "" {
		return ""
	}
	runes := []rune(trimmed)
	if len(runes) <= 6 {
		return "••••"
	}
	return "••••" + string(runes[len(runes)-4:])
}

func truncateBody(raw string, maxRunes int) string {
	trimmed := strings.TrimSpace(raw)
	if utf8.RuneCountInString(trimmed) <= maxRunes {
		return trimmed
	}
	return string([]rune(trimmed)[:maxRunes])
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func isForeignKeyViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23503"
}
