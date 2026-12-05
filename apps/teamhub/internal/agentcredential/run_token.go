package agentcredential

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

const (
	// RunTokenPrefix identifies a server-signed short-lived Agent Run Token.
	RunTokenPrefix = secretbox.RunTokenPrefix
	// DefaultRunTokenTTL is the default validity duration of a minted Run Token.
	DefaultRunTokenTTL = 15 * time.Minute
	// MaxRunTokenTTL caps the lifetime of any single Run Token issuance or refresh.
	MaxRunTokenTTL = 30 * time.Minute

	// PolicyModeDefault grants normal Agent API authorization subject to context boundaries.
	PolicyModeDefault = "default"
	// PolicyModeReadOnlySweep locks the Run Token to read-only queries and Look Around suggestions.
	PolicyModeReadOnlySweep = "read_only_sweep"

	// ContextKindRoom binds a Run Token to a Room Meta context.
	ContextKindRoom = "room"
	// ContextKindTask binds a Run Token to a delegated Task AlterEgo context.
	ContextKindTask = "task"
	// ContextKindLookAround binds a Run Token to a read-only Look Around sweep.
	ContextKindLookAround = "look_around"
	// ContextKindDocument binds a Run Token to a Document review/comment context.
	ContextKindDocument = "document"

	maxRunTokenDisplayNameRunes = 160
)

// ExternalTaint is the immutable JSONB structure persisted on agent_local_runs
// and work_items when a Run or delegated Task originates from a non-Owner
// external channel trigger.
type ExternalTaint struct {
	Tainted             bool   `json:"tainted"`
	Provider            string `json:"provider,omitempty"`
	LinkID              string `json:"link_id,omitempty"`
	AskerExternalUserID string `json:"asker_external_user_id,omitempty"`
	AskerDisplayName    string `json:"asker_display_name,omitempty"`
	AgentDisplayName    string `json:"agent_display_name,omitempty"`
	InheritedFromRunID  string `json:"inherited_from_run_id,omitempty"`
}

// ExternalAttribution describes the immutable external non-Owner attribution
// carried on a verified Run Token or derived from persisted Run/Task taint.
type ExternalAttribution struct {
	ExternalNonOwner    bool   `json:"external_non_owner"`
	Provider            string `json:"provider,omitempty"`
	LinkID              string `json:"link_id,omitempty"`
	AskerExternalUserID string `json:"asker_external_user_id,omitempty"`
	AskerDisplayName    string `json:"asker_display_name,omitempty"`
	AgentDisplayName    string `json:"agent_display_name,omitempty"`
	InheritedFromRunID  string `json:"inherited_from_run_id,omitempty"`
}

// ToTaint converts ExternalAttribution into the persisted ExternalTaint JSONB form.
func (a ExternalAttribution) ToTaint(inheritedFromRunID string) ExternalTaint {
	if !a.ExternalNonOwner {
		return ExternalTaint{}
	}
	inherited := strings.TrimSpace(inheritedFromRunID)
	if inherited == "" {
		inherited = strings.TrimSpace(a.InheritedFromRunID)
	}
	return ExternalTaint{
		Tainted:             true,
		Provider:            strings.TrimSpace(a.Provider),
		LinkID:              strings.TrimSpace(a.LinkID),
		AskerExternalUserID: strings.TrimSpace(a.AskerExternalUserID),
		AskerDisplayName:    truncateRunes(strings.TrimSpace(a.AskerDisplayName), maxRunTokenDisplayNameRunes),
		AgentDisplayName:    truncateRunes(strings.TrimSpace(a.AgentDisplayName), maxRunTokenDisplayNameRunes),
		InheritedFromRunID:  inherited,
	}
}

// RunTokenClaims are the cryptographically signed claims inside a th_run_* token.
type RunTokenClaims struct {
	JTI                string `json:"jti"`
	TenantID           string `json:"tenant_id"`
	AgentActorID       string `json:"agent_actor_id"`
	AgentID            string `json:"agent_id"`
	RunID              string `json:"run_id"`
	ContextKind        string `json:"context_kind"`
	ContextID          string `json:"context_id"`
	ParticipantTaskID  string `json:"participant_task_id,omitempty"`
	PolicyMode         string `json:"policy_mode"`
	ExternalNonOwner   bool   `json:"external_non_owner,omitempty"`
	AskerDisplayName   string `json:"asker_display_name,omitempty"`
	AgentDisplayName   string `json:"agent_display_name,omitempty"`
	AssignmentRevision int64  `json:"assignment_revision"`
	IssuedAt           int64  `json:"iat"`
	ExpiresAt          int64  `json:"exp"`
}

// RunContext holds the server-verified execution context extracted from a th_run_* token.
type RunContext struct {
	TokenID             string
	RunID               string
	ContextKind         string
	ContextID           string
	ParticipantTaskID   string
	PolicyMode          string
	AssignmentRevision  int64
	ExternalAttribution ExternalAttribution
	ExpiresAt           time.Time
}

// IssueRunTokenInput names the active Run and optional placement/hint checks
// when minting a short-lived th_run_* Run Token.
type IssueRunTokenInput struct {
	AgentID          string
	RunID            string
	ComputerID       string
	WorkspaceGrantID string
	ContextKind      string
	ContextID        string
	PolicyMode       string
	TTL              time.Duration
}

// IssuedRunToken is the response returned when TeamHub mints or refreshes a th_run_* token.
type IssuedRunToken struct {
	TokenID          string    `json:"token_id"`
	AccessToken      string    `json:"access_token"`
	AgentID          string    `json:"agent_id"`
	TenantID         string    `json:"tenant_id"`
	RunID            string    `json:"run_id"`
	ContextKind      string    `json:"context_kind"`
	ContextID        string    `json:"context_id"`
	PolicyMode       string    `json:"policy_mode"`
	ExternalNonOwner bool      `json:"external_non_owner"`
	ExpiresAt        time.Time `json:"expires_at"`
}

// IsRunToken reports whether token carries the server-signed Run Token prefix.
func IsRunToken(token string) bool {
	return strings.HasPrefix(token, RunTokenPrefix)
}

// SignRunToken signs claims into a th_run_<payload>.<hmac> token under secretbox.RunTokenDomain.
func SignRunToken(key []byte, claims RunTokenClaims) (string, error) {
	normalized, err := normalizeRunTokenClaims(claims)
	if err != nil {
		return "", err
	}
	return secretbox.SignWithPrefix(key, secretbox.RunTokenDomain, RunTokenPrefix, normalized)
}

// ParseAndVerifyRunToken verifies the HMAC signature, structure, invariants,
// and expiry of a th_run_* token against key at now.
func ParseAndVerifyRunToken(key []byte, token string, now time.Time) (RunTokenClaims, error) {
	if len(key) == 0 || !IsRunToken(token) {
		return RunTokenClaims{}, ErrInvalid
	}
	var claims RunTokenClaims
	if !secretbox.VerifyWithPrefix(key, secretbox.RunTokenDomain, RunTokenPrefix, token, &claims) {
		return RunTokenClaims{}, ErrInvalid
	}
	normalized, err := normalizeRunTokenClaims(claims)
	if err != nil {
		return RunTokenClaims{}, ErrInvalid
	}
	if normalized.ParticipantTaskID != claims.ParticipantTaskID || normalized.PolicyMode != claims.PolicyMode {
		return RunTokenClaims{}, ErrInvalid
	}
	if now.IsZero() {
		now = time.Now()
	}
	if now.UTC().Unix() >= normalized.ExpiresAt {
		return RunTokenClaims{}, ErrInvalid
	}
	return normalized, nil
}

// ParseExternalTaint decodes a persisted external_taint JSONB blob.
func ParseExternalTaint(raw []byte) ExternalTaint {
	if len(raw) == 0 {
		return ExternalTaint{}
	}
	var taint ExternalTaint
	if json.Unmarshal(raw, &taint) != nil || !taint.Tainted {
		return ExternalTaint{}
	}
	taint.Provider = strings.TrimSpace(taint.Provider)
	taint.LinkID = strings.TrimSpace(taint.LinkID)
	taint.AskerExternalUserID = strings.TrimSpace(taint.AskerExternalUserID)
	taint.AskerDisplayName = truncateRunes(strings.TrimSpace(taint.AskerDisplayName), maxRunTokenDisplayNameRunes)
	taint.AgentDisplayName = truncateRunes(strings.TrimSpace(taint.AgentDisplayName), maxRunTokenDisplayNameRunes)
	taint.InheritedFromRunID = strings.TrimSpace(taint.InheritedFromRunID)
	return taint
}

// Attribution converts a persisted ExternalTaint into ExternalAttribution.
func (t ExternalTaint) Attribution() ExternalAttribution {
	if !t.Tainted {
		return ExternalAttribution{}
	}
	asker := strings.TrimSpace(t.AskerDisplayName)
	if asker == "" {
		asker = strings.TrimSpace(t.AskerExternalUserID)
	}
	return ExternalAttribution{
		ExternalNonOwner:    true,
		Provider:            strings.TrimSpace(t.Provider),
		LinkID:              strings.TrimSpace(t.LinkID),
		AskerExternalUserID: strings.TrimSpace(t.AskerExternalUserID),
		AskerDisplayName:    asker,
		AgentDisplayName:    strings.TrimSpace(t.AgentDisplayName),
		InheritedFromRunID:  strings.TrimSpace(t.InheritedFromRunID),
	}
}

// IssueRunToken mints a short-lived server-signed th_run_* token for an active
// server-side Run (agent_local_runs or agent_look_around_runs). All security
// claims are derived authoritatively from PostgreSQL state.
func (s *Service) IssueRunToken(ctx context.Context, input IssueRunTokenInput) (IssuedRunToken, error) {
	if s == nil || s.pool == nil || len(s.signingKey) == 0 {
		return IssuedRunToken{}, ErrInvalid
	}
	agentID := strings.TrimSpace(input.AgentID)
	runID := strings.TrimSpace(input.RunID)
	if agentID == "" || runID == "" || len(runID) > 256 {
		return IssuedRunToken{}, ErrInvalid
	}
	ttl := input.TTL
	if ttl == 0 {
		ttl = DefaultRunTokenTTL
	}
	if ttl <= 0 || ttl > MaxRunTokenTTL {
		return IssuedRunToken{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return IssuedRunToken{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	issued, err := s.issueRunTokenInTx(ctx, tx, input, agentID, runID, ttl)
	if err != nil {
		return IssuedRunToken{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return IssuedRunToken{}, err
	}
	return issued, nil
}

// RefreshRunToken exchanges a placement-bound durable th_agent_* bootstrap
// credential for a refreshed short-lived th_run_* token while runID remains
// active. It rejects th_run_* tokens so workspace subprocesses cannot self-refresh.
func (s *Service) RefreshRunToken(ctx context.Context, bootstrapToken, runID string, ttl time.Duration) (IssuedRunToken, error) {
	if s == nil || s.pool == nil || len(s.signingKey) == 0 || !ValidToken(bootstrapToken) {
		return IssuedRunToken{}, ErrInvalid
	}
	runID = strings.TrimSpace(runID)
	if runID == "" || len(runID) > 256 {
		return IssuedRunToken{}, ErrInvalid
	}
	if ttl == 0 {
		ttl = DefaultRunTokenTTL
	}
	if ttl <= 0 || ttl > MaxRunTokenTTL {
		return IssuedRunToken{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return IssuedRunToken{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	principal, err := AuthenticateInTx(ctx, tx, bootstrapToken)
	if err != nil {
		return IssuedRunToken{}, err
	}
	issued, err := s.issueRunTokenInTx(ctx, tx, IssueRunTokenInput{
		AgentID: principal.AgentID,
		RunID:   runID,
		TTL:     ttl,
	}, principal.AgentID, runID, ttl)
	if err != nil {
		return IssuedRunToken{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return IssuedRunToken{}, err
	}
	return issued, nil
}

func (s *Service) issueRunTokenInTx(
	ctx context.Context,
	tx pgx.Tx,
	input IssueRunTokenInput,
	agentID, runID string,
	ttl time.Duration,
) (IssuedRunToken, error) {
	var actorID, tenantID, computerID, workspaceGrantID, agentDisplayName string
	var assignmentRevision int64
	err := tx.QueryRow(ctx, `SELECT reg.actor_id, reg.tenant_id, COALESCE(reg.computer_id, ''),
 COALESCE(reg.workspace_grant_id, ''), reg.assignment_revision, COALESCE(actor.display_name, '')
 FROM agent_registrations reg
 JOIN actors actor ON actor.id = reg.actor_id AND actor.tenant_id = reg.tenant_id
 WHERE reg.agent_management_id = $1 AND reg.status = 'active'
 FOR SHARE OF reg`, agentID).Scan(
		&actorID, &tenantID, &computerID, &workspaceGrantID, &assignmentRevision, &agentDisplayName,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return IssuedRunToken{}, ErrForbidden
	}
	if err != nil {
		return IssuedRunToken{}, err
	}
	if input.ComputerID != "" || input.WorkspaceGrantID != "" {
		if strings.TrimSpace(input.ComputerID) != computerID || strings.TrimSpace(input.WorkspaceGrantID) != workspaceGrantID {
			return IssuedRunToken{}, ErrForbidden
		}
	}

	resolved, err := resolveActiveRunForTokenInTx(ctx, tx, tenantID, actorID, runID, assignmentRevision, agentDisplayName)
	if err != nil {
		return IssuedRunToken{}, err
	}
	if hintKind := strings.TrimSpace(input.ContextKind); hintKind != "" && hintKind != resolved.contextKind {
		return IssuedRunToken{}, ErrForbidden
	}
	if hintID := strings.TrimSpace(input.ContextID); hintID != "" && hintID != resolved.contextID {
		return IssuedRunToken{}, ErrForbidden
	}
	if hintPolicy := strings.TrimSpace(input.PolicyMode); hintPolicy != "" && hintPolicy != resolved.policyMode {
		return IssuedRunToken{}, ErrForbidden
	}

	jti, err := newRunTokenID()
	if err != nil {
		return IssuedRunToken{}, err
	}
	now := s.currentTime().UTC()
	expiresAt := now.Add(ttl)
	participantTaskID := ""
	if resolved.contextKind == ContextKindTask {
		participantTaskID = resolved.contextID
	}
	claims := RunTokenClaims{
		JTI:                jti,
		TenantID:           tenantID,
		AgentActorID:       actorID,
		AgentID:            agentID,
		RunID:              runID,
		ContextKind:        resolved.contextKind,
		ContextID:          resolved.contextID,
		ParticipantTaskID:  participantTaskID,
		PolicyMode:         resolved.policyMode,
		ExternalNonOwner:   resolved.attribution.ExternalNonOwner,
		AskerDisplayName:   resolved.attribution.AskerDisplayName,
		AgentDisplayName:   resolved.attribution.AgentDisplayName,
		AssignmentRevision: assignmentRevision,
		IssuedAt:           now.Unix(),
		ExpiresAt:          expiresAt.Unix(),
	}
	token, err := SignRunToken(s.signingKey, claims)
	if err != nil {
		return IssuedRunToken{}, err
	}
	return IssuedRunToken{
		TokenID:          jti,
		AccessToken:      token,
		AgentID:          agentID,
		TenantID:         tenantID,
		RunID:            runID,
		ContextKind:      resolved.contextKind,
		ContextID:        resolved.contextID,
		PolicyMode:       resolved.policyMode,
		ExternalNonOwner: resolved.attribution.ExternalNonOwner,
		ExpiresAt:        expiresAt,
	}, nil
}

type resolvedActiveRun struct {
	contextKind string
	contextID   string
	policyMode  string
	attribution ExternalAttribution
}

func resolveActiveRunForTokenInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentActorID, runID string,
	assignmentRevision int64,
	agentDisplayName string,
) (resolvedActiveRun, error) {
	var (
		runContextKind pgtype.Text
		runContextID   pgtype.Text
		execKind       string
		roomID         pgtype.Text
		taskID         pgtype.Text
		documentID     pgtype.Text
		policyMode     string
		externalTaint  []byte
	)
	err := tx.QueryRow(ctx, `SELECT run.context_kind, run.context_id, ctx.context_kind,
 ctx.room_id, ctx.task_id, ctx.document_id, run.policy_mode, run.external_taint
 FROM agent_local_runs run
 JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
 WHERE run.run_id = $1 AND ctx.tenant_id = $2 AND ctx.agent_actor_id = $3
   AND run.status IN ('queued', 'running')
 FOR SHARE OF run`, runID, tenantID, agentActorID).Scan(
		&runContextKind, &runContextID, &execKind,
		&roomID, &taskID, &documentID, &policyMode, &externalTaint,
	)
	if err == nil {
		kind, id := resolveLocalRunContext(runContextKind, runContextID, execKind, roomID, taskID, documentID)
		if kind == "" || id == "" {
			return resolvedActiveRun{}, ErrForbidden
		}
		if policyMode == "" {
			policyMode = PolicyModeDefault
		}
		taint := ParseExternalTaint(externalTaint)
		if !taint.Tainted {
			taint, err = resolveFallbackTaintInTx(ctx, tx, tenantID, agentActorID, kind, id, agentDisplayName)
			if err != nil {
				return resolvedActiveRun{}, err
			}
			if taint.Tainted {
				// Freeze discovered taint onto the Run row so subsequent link muting cannot clear it.
				if raw, mErr := json.Marshal(taint); mErr == nil {
					_, _ = tx.Exec(ctx, `UPDATE agent_local_runs SET external_taint = $2::jsonb, updated_at = clock_timestamp()
 WHERE run_id = $1 AND (external_taint IS NULL OR COALESCE((external_taint ->> 'tainted')::boolean, false) = false)`, runID, raw)
				}
			}
		}
		attr := taint.Attribution()
		if attr.ExternalNonOwner && attr.AgentDisplayName == "" {
			attr.AgentDisplayName = agentDisplayName
		}
		return resolvedActiveRun{
			contextKind: kind,
			contextID:   id,
			policyMode:  policyMode,
			attribution: attr,
		}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return resolvedActiveRun{}, err
	}

	// Check active Look Around sweeps.
	var lookAroundRevision int64
	var lookAroundPolicy string
	err = tx.QueryRow(ctx, `SELECT assignment_revision, policy_mode
 FROM agent_look_around_runs
 WHERE run_id = $1 AND tenant_id = $2 AND agent_actor_id = $3
   AND status IN ('queued', 'running')
 FOR SHARE`, runID, tenantID, agentActorID).Scan(&lookAroundRevision, &lookAroundPolicy)
	if errors.Is(err, pgx.ErrNoRows) {
		return resolvedActiveRun{}, ErrForbidden
	}
	if err != nil {
		return resolvedActiveRun{}, err
	}
	if lookAroundRevision != assignmentRevision {
		return resolvedActiveRun{}, ErrForbidden
	}
	return resolvedActiveRun{
		contextKind: ContextKindLookAround,
		contextID:   runID,
		policyMode:  PolicyModeReadOnlySweep,
	}, nil
}

func resolveLocalRunContext(
	runKind, runID pgtype.Text,
	execKind string,
	roomID, taskID, documentID pgtype.Text,
) (string, string) {
	if runKind.Valid && runID.Valid && runKind.String != "" && runID.String != "" {
		return runKind.String, runID.String
	}
	switch execKind {
	case "meta":
		if roomID.Valid && roomID.String != "" {
			return ContextKindRoom, roomID.String
		}
	case "alter_ego":
		if taskID.Valid && taskID.String != "" {
			return ContextKindTask, taskID.String
		}
	case "document":
		if documentID.Valid && documentID.String != "" {
			return ContextKindDocument, documentID.String
		}
	}
	return "", ""
}

func resolveFallbackTaintInTx(
	ctx context.Context,
	tx interface {
		QueryRow(context.Context, string, ...any) pgx.Row
	},
	tenantID, agentActorID, contextKind, contextID, agentDisplayName string,
) (ExternalTaint, error) {
	if contextKind == ContextKindTask && contextID != "" {
		var workTaint []byte
		err := tx.QueryRow(ctx, `SELECT external_taint FROM work_items WHERE id = $1 AND tenant_id = $2`, contextID, tenantID).Scan(&workTaint)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return ExternalTaint{}, err
		}
		if parsed := ParseExternalTaint(workTaint); parsed.Tainted {
			if parsed.AgentDisplayName == "" {
				parsed.AgentDisplayName = agentDisplayName
			}
			return parsed, nil
		}
	}
	if (contextKind == ContextKindRoom || contextKind == ContextKindTask) && contextID != "" {
		var linkID, provider, extUserID, dispName, rowAgentName string
		err := tx.QueryRow(ctx, `SELECT link.id, link.provider, link.trigger_external_user_id, link.trigger_display_name, actor.display_name
 FROM external_conversation_links link
 JOIN actors actor ON actor.id = link.agent_actor_id AND actor.tenant_id = link.tenant_id
 WHERE link.tenant_id = $1 AND link.agent_actor_id = $2
   AND link.triggered_by_owner = false AND link.muted_at IS NULL
   AND (($3 = 'task' AND link.task_id = $4) OR ($3 = 'room' AND link.room_id = $4))
 ORDER BY link.updated_at DESC, link.id DESC
 LIMIT 1`, tenantID, agentActorID, contextKind, contextID).Scan(&linkID, &provider, &extUserID, &dispName, &rowAgentName)
		if errors.Is(err, pgx.ErrNoRows) {
			return ExternalTaint{}, nil
		}
		if err != nil {
			return ExternalTaint{}, err
		}
		asker := strings.TrimSpace(dispName)
		if asker == "" {
			asker = extUserID
		}
		if rowAgentName == "" {
			rowAgentName = agentDisplayName
		}
		return ExternalTaint{
			Tainted:             true,
			Provider:            provider,
			LinkID:              linkID,
			AskerExternalUserID: extUserID,
			AskerDisplayName:    asker,
			AgentDisplayName:    rowAgentName,
		}, nil
	}
	return ExternalTaint{}, nil
}

// AuthenticateRunTokenInTx verifies a th_run_* Run Token's HMAC signature,
// expiry, active Run liveness, and registration assignment_revision in tx.
func AuthenticateRunTokenInTx(ctx context.Context, tx pgx.Tx, signingKey []byte, token string, now time.Time) (Principal, error) {
	if tx == nil || len(signingKey) == 0 || !IsRunToken(token) {
		return Principal{}, ErrInvalid
	}
	claims, err := ParseAndVerifyRunToken(signingKey, token, now)
	if err != nil {
		return Principal{}, ErrInvalid
	}
	var p Principal
	var assignmentRevision int64
	err = tx.QueryRow(ctx, `SELECT reg.tenant_id, reg.actor_id, reg.agent_management_id, reg.agent_type,
 COALESCE(reg.user_artifact_owner_actor_id, ''), reg.created_by_actor_id, reg.assignment_revision
 FROM agent_registrations reg
 WHERE reg.actor_id = $1 AND reg.tenant_id = $2 AND reg.agent_management_id = $3 AND reg.status = 'active'
 FOR SHARE OF reg`, claims.AgentActorID, claims.TenantID, claims.AgentID).Scan(
		&p.TenantID, &p.AgentActorID, &p.AgentID, &p.AgentType,
		&p.UserArtifactOwnerActorID, &p.SponsorActorID, &assignmentRevision,
	)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && assignmentRevision != claims.AssignmentRevision) {
		return Principal{}, ErrInvalid
	}
	if err != nil {
		return Principal{}, err
	}

	policyMode := claims.PolicyMode
	attr := ExternalAttribution{
		ExternalNonOwner: claims.ExternalNonOwner,
		AskerDisplayName: claims.AskerDisplayName,
		AgentDisplayName: claims.AgentDisplayName,
	}

	if claims.ContextKind == ContextKindLookAround {
		var activePolicy string
		var runRevision int64
		err = tx.QueryRow(ctx, `SELECT policy_mode, assignment_revision
 FROM agent_look_around_runs
 WHERE run_id = $1 AND tenant_id = $2 AND agent_actor_id = $3
   AND status IN ('queued', 'running')
 FOR SHARE`, claims.RunID, claims.TenantID, claims.AgentActorID).Scan(&activePolicy, &runRevision)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && runRevision != claims.AssignmentRevision) {
			return Principal{}, ErrInvalid
		}
		if err != nil {
			return Principal{}, err
		}
		policyMode = PolicyModeReadOnlySweep
	} else {
		var dbPolicy string
		var dbTaintRaw []byte
		err = tx.QueryRow(ctx, `SELECT run.policy_mode, run.external_taint
 FROM agent_local_runs run
 JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
 WHERE run.run_id = $1 AND ctx.tenant_id = $2 AND ctx.agent_actor_id = $3
   AND run.status IN ('queued', 'running')
 FOR SHARE OF run`, claims.RunID, claims.TenantID, claims.AgentActorID).Scan(&dbPolicy, &dbTaintRaw)
		if errors.Is(err, pgx.ErrNoRows) {
			return Principal{}, ErrInvalid
		}
		if err != nil {
			return Principal{}, err
		}
		if dbPolicy == PolicyModeReadOnlySweep {
			policyMode = PolicyModeReadOnlySweep
		}
		if dbTaint := ParseExternalTaint(dbTaintRaw); dbTaint.Tainted {
			dbAttr := dbTaint.Attribution()
			if !attr.ExternalNonOwner {
				attr = dbAttr
			} else {
				if attr.Provider == "" {
					attr.Provider = dbAttr.Provider
				}
				if attr.LinkID == "" {
					attr.LinkID = dbAttr.LinkID
				}
				if attr.AskerExternalUserID == "" {
					attr.AskerExternalUserID = dbAttr.AskerExternalUserID
				}
				if attr.InheritedFromRunID == "" {
					attr.InheritedFromRunID = dbAttr.InheritedFromRunID
				}
				if attr.AskerDisplayName == "" {
					attr.AskerDisplayName = dbAttr.AskerDisplayName
				}
				if attr.AgentDisplayName == "" {
					attr.AgentDisplayName = dbAttr.AgentDisplayName
				}
			}
		}
	}

	p.CredentialID = claims.JTI
	p.Run = &RunContext{
		TokenID:             claims.JTI,
		RunID:               claims.RunID,
		ContextKind:         claims.ContextKind,
		ContextID:           claims.ContextID,
		ParticipantTaskID:   claims.ParticipantTaskID,
		PolicyMode:          policyMode,
		AssignmentRevision:  claims.AssignmentRevision,
		ExternalAttribution: attr,
		ExpiresAt:           time.Unix(claims.ExpiresAt, 0).UTC(),
	}
	if err := validateExpectedIdentity(ctx, p); err != nil {
		return Principal{}, err
	}
	return p, nil
}

func revalidateRunPrincipalInTx(ctx context.Context, tx interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, principal Principal) error {
	run := principal.Run
	if run == nil || run.RunID == "" || time.Now().UTC().Unix() >= run.ExpiresAt.Unix() {
		return ErrInvalid
	}
	var valid bool
	if run.ContextKind == ContextKindLookAround {
		err := tx.QueryRow(ctx, `SELECT true
 FROM agent_look_around_runs run
 JOIN agent_registrations reg
   ON reg.actor_id = run.agent_actor_id AND reg.tenant_id = run.tenant_id
  AND reg.agent_management_id = $4 AND reg.status = 'active'
 WHERE run.run_id = $1 AND run.tenant_id = $2 AND run.agent_actor_id = $3
   AND run.status IN ('queued', 'running')
   AND reg.assignment_revision = $5 AND run.assignment_revision = $5
 FOR SHARE OF run, reg`, run.RunID, principal.TenantID, principal.AgentActorID, principal.AgentID, run.AssignmentRevision).Scan(&valid)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrInvalid
		}
		return err
	}
	err := tx.QueryRow(ctx, `SELECT true
 FROM agent_local_runs run
 JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
 JOIN agent_registrations reg
   ON reg.actor_id = ctx.agent_actor_id AND reg.tenant_id = ctx.tenant_id
  AND reg.agent_management_id = $4 AND reg.status = 'active'
 WHERE run.run_id = $1 AND ctx.tenant_id = $2 AND ctx.agent_actor_id = $3
   AND run.status IN ('queued', 'running')
   AND reg.assignment_revision = $5
 FOR SHARE OF run, reg`, run.RunID, principal.TenantID, principal.AgentActorID, principal.AgentID, run.AssignmentRevision).Scan(&valid)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrInvalid
	}
	return err
}

func normalizeRunTokenClaims(claims RunTokenClaims) (RunTokenClaims, error) {
	claims.JTI = strings.TrimSpace(claims.JTI)
	claims.TenantID = strings.TrimSpace(claims.TenantID)
	claims.AgentActorID = strings.TrimSpace(claims.AgentActorID)
	claims.AgentID = strings.TrimSpace(claims.AgentID)
	claims.RunID = strings.TrimSpace(claims.RunID)
	claims.ContextKind = strings.TrimSpace(claims.ContextKind)
	claims.ContextID = strings.TrimSpace(claims.ContextID)
	claims.ParticipantTaskID = strings.TrimSpace(claims.ParticipantTaskID)
	claims.PolicyMode = strings.TrimSpace(claims.PolicyMode)
	claims.AskerDisplayName = truncateRunes(strings.TrimSpace(claims.AskerDisplayName), maxRunTokenDisplayNameRunes)
	claims.AgentDisplayName = truncateRunes(strings.TrimSpace(claims.AgentDisplayName), maxRunTokenDisplayNameRunes)

	if claims.JTI == "" || claims.TenantID == "" || claims.AgentActorID == "" || claims.AgentID == "" ||
		claims.RunID == "" || claims.ContextID == "" || claims.AssignmentRevision < 1 ||
		claims.IssuedAt <= 0 || claims.ExpiresAt <= claims.IssuedAt {
		return RunTokenClaims{}, ErrInvalid
	}
	switch claims.ContextKind {
	case ContextKindRoom, ContextKindDocument:
		if claims.ParticipantTaskID != "" {
			return RunTokenClaims{}, ErrInvalid
		}
	case ContextKindTask:
		if claims.ParticipantTaskID == "" {
			claims.ParticipantTaskID = claims.ContextID
		} else if claims.ParticipantTaskID != claims.ContextID {
			return RunTokenClaims{}, ErrInvalid
		}
	case ContextKindLookAround:
		if claims.ParticipantTaskID != "" {
			return RunTokenClaims{}, ErrInvalid
		}
		if claims.PolicyMode == "" {
			claims.PolicyMode = PolicyModeReadOnlySweep
		} else if claims.PolicyMode != PolicyModeReadOnlySweep {
			return RunTokenClaims{}, ErrInvalid
		}
	default:
		return RunTokenClaims{}, ErrInvalid
	}
	switch claims.PolicyMode {
	case PolicyModeDefault, PolicyModeReadOnlySweep:
	default:
		return RunTokenClaims{}, ErrInvalid
	}
	if !claims.ExternalNonOwner {
		claims.AskerDisplayName = ""
		claims.AgentDisplayName = ""
	}
	return claims, nil
}

func newRunTokenID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return "run_tok_" + hex.EncodeToString(raw[:]), nil
}

func truncateRunes(value string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	runes := []rune(value)
	return string(runes[:maxRunes])
}
