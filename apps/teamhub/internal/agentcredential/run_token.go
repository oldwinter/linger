package agentcredential

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

const (
	// RunTokenPrefix distinguishes short-lived server-signed Run Tokens from
	// durable Agent bootstrap credentials (th_agent_*).
	RunTokenPrefix = "th_run_"
	// RunTokenSigningDomain isolates Run Token HMAC signatures from other
	// secretbox signing uses sharing the TeamHub signing key.
	RunTokenSigningDomain = "teamhub.run_token.v1" //nolint:gosec // G101: HMAC signing domain separator, not a credential
	// DefaultRunTokenTTL is the default validity window of a signed Run Token.
	DefaultRunTokenTTL = 15 * time.Minute
	// MaxRunTokenTTL caps the lifetime of any issued Run Token.
	MaxRunTokenTTL = 1 * time.Hour

	runTokenIDPrefix          = "run_token_"
	runTokenClockSkew         = 30 * time.Second
	maxRunTokenDisplayRunes   = 128
	maxRunTokenContextIDBytes = 256

	// PolicyModeDefault grants normal Context-scoped execution rights.
	PolicyModeDefault = "default"
	// PolicyModeReadOnlySweep restricts API access to read-only inspection and
	// Look Around suggestion creation.
	PolicyModeReadOnlySweep = "read_only_sweep"

	// ContextKindRoom binds a Run Token to a Meta Room Context.
	ContextKindRoom = "room"
	// ContextKindTask binds a Run Token to an AlterEgo Task Context.
	ContextKindTask = "task"
	// ContextKindLookAround binds a Run Token to a Look Around sweep.
	ContextKindLookAround = "look_around"
	// ContextKindDocument binds a Run Token to a Document Context.
	ContextKindDocument = "document"
)

var runTokenIDValuePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$`)

// ExternalTaint records immutable external non-Owner attribution persisted on
// Runs, delegated Tasks, and Run Token rows.
type ExternalTaint struct {
	Tainted             bool   `json:"tainted"`
	Provider            string `json:"provider,omitempty"`
	LinkID              string `json:"link_id,omitempty"`
	AskerExternalUserID string `json:"asker_external_user_id,omitempty"`
	AskerDisplayName    string `json:"asker_display_name,omitempty"`
	AgentDisplayName    string `json:"agent_display_name,omitempty"`
	InheritedFromRunID  string `json:"inherited_from_run_id,omitempty"`
}

// RunTokenClaims holds the server-signed claims embedded in a th_run_* token.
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
	IAT                int64  `json:"iat"`
	EXP                int64  `json:"exp"`
}

// IssueRunTokenInput describes a request to mint a short-lived signed Run Token.
type IssueRunTokenInput struct {
	AgentID          string
	RunID            string
	ContextKind      string
	ContextID        string
	PolicyMode       string
	ComputerID       string
	WorkspaceGrantID string
	TTL              time.Duration
}

// IssuedRunToken is the response returned when TeamHub mints a th_run_* token.
type IssuedRunToken struct {
	JTI                string    `json:"jti"`
	AccessToken        string    `json:"access_token"`
	RunID              string    `json:"run_id"`
	AgentID            string    `json:"agent_id"`
	AgentActorID       string    `json:"agent_actor_id"`
	TenantID           string    `json:"tenant_id"`
	ContextKind        string    `json:"context_kind"`
	ContextID          string    `json:"context_id"`
	ParticipantTaskID  string    `json:"participant_task_id,omitempty"`
	PolicyMode         string    `json:"policy_mode"`
	ExternalNonOwner   bool      `json:"external_non_owner"`
	AskerDisplayName   string    `json:"asker_display_name,omitempty"`
	AgentDisplayName   string    `json:"agent_display_name,omitempty"`
	AssignmentRevision int64     `json:"assignment_revision"`
	ExpiresAt          time.Time `json:"expires_at"`
}

type runTokenSigningKeyContextKey struct{}
type runTokenClockContextKey struct{}

// WithRunTokenSigningKey attaches the TeamHub HMAC key used to verify th_run_*
// Run Tokens during request authentication.
func WithRunTokenSigningKey(ctx context.Context, key []byte) context.Context {
	if len(key) == 0 {
		return ctx
	}
	copied := append([]byte(nil), key...)
	return context.WithValue(ctx, runTokenSigningKeyContextKey{}, copied)
}

// RunTokenSigningKeyFromContext returns the Run Token signing key attached by
// WithRunTokenSigningKey, or nil when absent.
func RunTokenSigningKeyFromContext(ctx context.Context) []byte {
	key, _ := ctx.Value(runTokenSigningKeyContextKey{}).([]byte)
	return key
}

// WithClock overrides the clock used for Run Token expiry checks in tests.
func WithClock(ctx context.Context, now func() time.Time) context.Context {
	if now == nil {
		return ctx
	}
	return context.WithValue(ctx, runTokenClockContextKey{}, now)
}

func runTokenNow(ctx context.Context, fallback func() time.Time) time.Time {
	if clock, ok := ctx.Value(runTokenClockContextKey{}).(func() time.Time); ok && clock != nil {
		return clock().UTC()
	}
	if fallback != nil {
		return fallback().UTC()
	}
	return time.Now().UTC()
}

// ValidRunTokenFormat reports whether token has the syntactic prefix and
// segment structure of a server-signed Run Token without verifying its MAC.
func ValidRunTokenFormat(token string) bool {
	if !strings.HasPrefix(token, RunTokenPrefix) {
		return false
	}
	body := strings.TrimPrefix(token, RunTokenPrefix)
	if len(body) == 0 || len(body) > secretbox.MaxSignedLength {
		return false
	}
	encoded, mac, ok := strings.Cut(body, ".")
	return ok && encoded != "" && mac != "" && !strings.Contains(mac, ".")
}

// SignRunToken encodes and signs claims into a th_run_* bearer token using
// TeamHub's HMAC signing key under RunTokenSigningDomain.
func SignRunToken(signingKey []byte, claims RunTokenClaims) (string, error) {
	if len(signingKey) == 0 {
		return "", ErrInvalid
	}
	claims.AskerDisplayName = truncateRunes(strings.TrimSpace(claims.AskerDisplayName), maxRunTokenDisplayRunes)
	claims.AgentDisplayName = truncateRunes(strings.TrimSpace(claims.AgentDisplayName), maxRunTokenDisplayRunes)
	if err := validateRunTokenClaims(claims); err != nil {
		return "", err
	}
	signed, err := secretbox.Sign(signingKey, RunTokenSigningDomain, claims)
	if err != nil {
		return "", err
	}
	return RunTokenPrefix + signed, nil
}

// ParseAndVerifyRunToken checks the HMAC signature, structure, and TTL of a
// th_run_* bearer token and returns its verified claims.
func ParseAndVerifyRunToken(token string, signingKey []byte, now time.Time) (RunTokenClaims, error) {
	if len(signingKey) == 0 || !ValidRunTokenFormat(token) {
		return RunTokenClaims{}, ErrInvalid
	}
	body := strings.TrimPrefix(token, RunTokenPrefix)
	var claims RunTokenClaims
	if !secretbox.Verify(signingKey, RunTokenSigningDomain, body, &claims) {
		return RunTokenClaims{}, ErrInvalid
	}
	if err := validateRunTokenClaims(claims); err != nil {
		return RunTokenClaims{}, ErrInvalid
	}
	nowUnix := now.UTC().Unix()
	if nowUnix >= claims.EXP {
		return RunTokenClaims{}, ErrInvalid
	}
	if nowUnix+int64(runTokenClockSkew.Seconds()) < claims.IAT {
		return RunTokenClaims{}, ErrInvalid
	}
	return claims, nil
}

func validateRunTokenClaims(claims RunTokenClaims) error {
	if !strings.HasPrefix(claims.JTI, runTokenIDPrefix) || len(claims.JTI) > 128 ||
		!runTokenIDValuePattern.MatchString(claims.TenantID) ||
		!runTokenIDValuePattern.MatchString(claims.AgentActorID) ||
		!runTokenIDValuePattern.MatchString(claims.AgentID) ||
		!runTokenIDValuePattern.MatchString(claims.RunID) ||
		!runTokenIDValuePattern.MatchString(claims.ContextID) ||
		len(claims.ContextID) > maxRunTokenContextIDBytes ||
		claims.AssignmentRevision < 0 ||
		claims.IAT <= 0 || claims.EXP <= claims.IAT {
		return ErrInvalid
	}
	switch claims.PolicyMode {
	case PolicyModeDefault, PolicyModeReadOnlySweep:
	default:
		return ErrInvalid
	}
	switch claims.ContextKind {
	case ContextKindRoom, ContextKindDocument:
		if claims.ParticipantTaskID != "" {
			return ErrInvalid
		}
	case ContextKindTask:
		if claims.ParticipantTaskID != claims.ContextID {
			return ErrInvalid
		}
	case ContextKindLookAround:
		if claims.PolicyMode != PolicyModeReadOnlySweep || claims.ParticipantTaskID != "" {
			return ErrInvalid
		}
	default:
		return ErrInvalid
	}
	return nil
}

// ParseExternalTaintJSON decodes a persisted external_taint JSONB column.
func ParseExternalTaintJSON(raw []byte) ExternalTaint {
	if len(raw) == 0 {
		return ExternalTaint{}
	}
	var taint ExternalTaint
	if err := json.Unmarshal(raw, &taint); err != nil {
		return ExternalTaint{}
	}
	return taint
}

// IssueRunToken mints a short-lived server-signed th_run_* Run Token bound to
// authoritative database state for the specified Agent and Run.
func (s *Service) IssueRunToken(ctx context.Context, input IssueRunTokenInput) (IssuedRunToken, error) {
	if s == nil || s.pool == nil {
		return IssuedRunToken{}, ErrInvalid
	}
	signingKey := s.getSigningKey(ctx)
	if len(signingKey) == 0 {
		return IssuedRunToken{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return IssuedRunToken{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	issued, err := s.issueRunTokenInTx(ctx, tx, signingKey, input)
	if err != nil {
		return IssuedRunToken{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return IssuedRunToken{}, err
	}
	return issued, nil
}

// ExchangeBootstrapForRunToken validates a durable th_agent_* bootstrap
// credential and exchanges it for a short-lived th_run_* token bound to
// authoritative database state for the requested Run. Run Tokens can never be
// exchanged to mint another Run Token.
func (s *Service) ExchangeBootstrapForRunToken(ctx context.Context, bootstrapToken string, input IssueRunTokenInput) (IssuedRunToken, error) {
	if s == nil || s.pool == nil || !ValidToken(bootstrapToken) {
		return IssuedRunToken{}, ErrInvalid
	}
	signingKey := s.getSigningKey(ctx)
	if len(signingKey) == 0 {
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
	if input.AgentID != "" && input.AgentID != principal.AgentID {
		return IssuedRunToken{}, ErrForbidden
	}
	input.AgentID = principal.AgentID
	issued, err := s.issueRunTokenInTx(ctx, tx, signingKey, input)
	if err != nil {
		return IssuedRunToken{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return IssuedRunToken{}, err
	}
	return issued, nil
}

// RevokeRunTokens revokes active Run Tokens matching the given scope.
func (s *Service) RevokeRunTokens(ctx context.Context, tenantID, agentID, runID, jti string) (int64, error) {
	tenantID = strings.TrimSpace(tenantID)
	agentID = strings.TrimSpace(agentID)
	runID = strings.TrimSpace(runID)
	jti = strings.TrimSpace(jti)
	if s == nil || s.pool == nil || (runID == "" && jti == "" && agentID == "") {
		return 0, ErrInvalid
	}
	// Build an explicit sargable WHERE clause so PostgreSQL selects
	// agent_run_tokens_pkey, agent_run_tokens_active_run_id_idx, or
	// agent_run_tokens_active_agent_mgmt_idx even under generic cached plans.
	clauses := []string{"revoked_at IS NULL"}
	args := make([]any, 0, 4)
	addFilter := func(column, value string) {
		if value == "" {
			return
		}
		args = append(args, value)
		clauses = append(clauses, fmt.Sprintf("%s = $%d", column, len(args)))
	}
	addFilter("jti", jti)
	addFilter("run_id", runID)
	addFilter("agent_management_id", agentID)
	addFilter("tenant_id", tenantID)

	query := "UPDATE agent_run_tokens SET revoked_at = clock_timestamp() WHERE " + strings.Join(clauses, " AND ")
	tag, err := s.pool.Exec(ctx, query, args...)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

func (s *Service) issueRunTokenInTx(ctx context.Context, tx pgx.Tx, signingKey []byte, input IssueRunTokenInput) (IssuedRunToken, error) {
	agentID := strings.TrimSpace(input.AgentID)
	runID := strings.TrimSpace(input.RunID)
	reqKind := strings.TrimSpace(input.ContextKind)
	reqContextID := strings.TrimSpace(input.ContextID)
	reqPolicy := strings.TrimSpace(input.PolicyMode)
	if agentID == "" || !runTokenIDValuePattern.MatchString(runID) {
		return IssuedRunToken{}, ErrInvalid
	}
	if reqPolicy != "" && reqPolicy != PolicyModeDefault && reqPolicy != PolicyModeReadOnlySweep {
		return IssuedRunToken{}, ErrInvalid
	}
	if reqKind != "" && reqKind != ContextKindRoom && reqKind != ContextKindTask && reqKind != ContextKindLookAround && reqKind != ContextKindDocument {
		return IssuedRunToken{}, ErrInvalid
	}
	ttl := input.TTL
	if ttl == 0 {
		ttl = DefaultRunTokenTTL
	}
	if ttl < time.Second || ttl > MaxRunTokenTTL {
		return IssuedRunToken{}, ErrInvalid
	}

	var actorID, tenantID, agentType, computerID, workspaceGrantID, agentDisplayName string
	var assignmentRevision int64
	err := tx.QueryRow(ctx, `SELECT reg.actor_id, reg.tenant_id, reg.agent_type,
 COALESCE(reg.computer_id, ''), COALESCE(reg.workspace_grant_id, ''), reg.assignment_revision,
 COALESCE(actor.display_name, '')
 FROM agent_registrations reg
 LEFT JOIN actors actor ON actor.id = reg.actor_id AND actor.tenant_id = reg.tenant_id
 WHERE reg.agent_management_id = $1 AND reg.status = 'active'
   AND `+activeEnterpriseMembershipSQL("reg")+`
 FOR SHARE OF reg`, agentID).Scan(
		&actorID, &tenantID, &agentType, &computerID, &workspaceGrantID, &assignmentRevision, &agentDisplayName,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return IssuedRunToken{}, ErrForbidden
	}
	if err != nil {
		return IssuedRunToken{}, err
	}
	if agentType != "general" && agentType != "anotherme" {
		return IssuedRunToken{}, ErrForbidden
	}
	if input.ComputerID != "" && input.ComputerID != computerID {
		return IssuedRunToken{}, ErrForbidden
	}
	if input.WorkspaceGrantID != "" && input.WorkspaceGrantID != workspaceGrantID {
		return IssuedRunToken{}, ErrForbidden
	}

	// Resolve authoritative Run state from agent_local_runs whenever the Run exists.
	var (
		resolvedKind       string
		resolvedContextID  string
		resolvedPolicyMode = PolicyModeDefault
		resolvedTaint      ExternalTaint
		foundLocalRun      bool
	)
	var (
		runStatus      string
		runPolicyMode  string
		runContextKind pgtype.Text
		runContextID   pgtype.Text
		runTaintRaw    []byte
		execKind       string
		execTenantID   string
		execAgentActor string
		execAgentMgmt  string
		execRoomID     pgtype.Text
		execTaskID     pgtype.Text
		execDocumentID pgtype.Text
	)
	err = tx.QueryRow(ctx, `SELECT run.status, run.policy_mode, run.context_kind, run.context_id, run.external_taint,
 exec.context_kind, exec.tenant_id, exec.agent_actor_id, exec.agent_management_id,
 exec.room_id, exec.task_id, exec.document_id
 FROM agent_local_runs run
 JOIN agent_execution_contexts exec ON exec.context_key = run.context_key
 WHERE run.run_id = $1
 FOR SHARE OF run`, runID).Scan(
		&runStatus, &runPolicyMode, &runContextKind, &runContextID, &runTaintRaw,
		&execKind, &execTenantID, &execAgentActor, &execAgentMgmt,
		&execRoomID, &execTaskID, &execDocumentID,
	)
	if err == nil {
		foundLocalRun = true
		if execTenantID != tenantID || execAgentActor != actorID || execAgentMgmt != agentID {
			return IssuedRunToken{}, ErrForbidden
		}
		if runStatus != "queued" && runStatus != "running" {
			return IssuedRunToken{}, ErrForbidden
		}
		switch execKind {
		case "meta":
			resolvedKind = ContextKindRoom
			resolvedContextID = execRoomID.String
		case "alter_ego":
			resolvedKind = ContextKindTask
			resolvedContextID = execTaskID.String
		case "document":
			resolvedKind = ContextKindDocument
			resolvedContextID = execDocumentID.String
		default:
			return IssuedRunToken{}, ErrForbidden
		}
		if runContextKind.Valid && runContextKind.String != "" {
			resolvedKind = runContextKind.String
		}
		if runContextID.Valid && runContextID.String != "" {
			resolvedContextID = runContextID.String
		}
		if resolvedContextID == "" {
			return IssuedRunToken{}, ErrForbidden
		}
		// Never allow a caller to override a Run's authoritative context binding.
		if reqKind != "" && reqKind != resolvedKind {
			return IssuedRunToken{}, ErrForbidden
		}
		if reqContextID != "" && reqContextID != resolvedContextID {
			return IssuedRunToken{}, ErrForbidden
		}
		// Policy mode can only tighten monotonically toward read_only_sweep.
		resolvedPolicyMode = runPolicyMode
		if resolvedPolicyMode == "" {
			resolvedPolicyMode = PolicyModeDefault
		}
		if reqPolicy == PolicyModeReadOnlySweep {
			resolvedPolicyMode = PolicyModeReadOnlySweep
		}
		if resolvedPolicyMode == PolicyModeReadOnlySweep && reqPolicy == PolicyModeDefault {
			return IssuedRunToken{}, ErrForbidden
		}

		// Resolve immutable external taint: persisted run taint is authoritative
		// once tainted; otherwise inherit from work_items or active external link
		// and freeze onto agent_local_runs.
		resolvedTaint = ParseExternalTaintJSON(runTaintRaw)
		if !resolvedTaint.Tainted {
			inherited, inheritErr := resolveAuthoritativeExternalTaintInTx(ctx, tx, tenantID, actorID, resolvedKind, resolvedContextID, agentDisplayName)
			if inheritErr != nil {
				return IssuedRunToken{}, inheritErr
			}
			if inherited.Tainted {
				resolvedTaint = inherited
			}
		}
		if resolvedTaint.Tainted && resolvedTaint.AgentDisplayName == "" {
			resolvedTaint.AgentDisplayName = agentDisplayName
		}
		var freezeTaintJSON []byte
		if resolvedTaint.Tainted {
			freezeTaintJSON, err = json.Marshal(resolvedTaint)
			if err != nil {
				return IssuedRunToken{}, err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE agent_local_runs
 SET context_kind = COALESCE(context_kind, $1),
     context_id = COALESCE(context_id, $2),
     policy_mode = $3,
     external_taint = CASE
         WHEN external_taint IS NOT NULL AND (external_taint->>'tainted')::boolean IS TRUE THEN external_taint
         ELSE COALESCE($4::jsonb, external_taint)
     END
 WHERE run_id = $5`,
			resolvedKind, resolvedContextID, resolvedPolicyMode, nullableJSONBytes(freezeTaintJSON), runID,
		); err != nil {
			return IssuedRunToken{}, err
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return IssuedRunToken{}, err
	}

	if !foundLocalRun {
		// Look Around sweeps run outside agent_execution_contexts; every other
		// context kind requires a live agent_local_runs row so clients cannot
		// mint arbitrary room/task tokens for nonexistent or completed runs.
		if reqKind != ContextKindLookAround && reqPolicy != PolicyModeReadOnlySweep {
			return IssuedRunToken{}, ErrForbidden
		}
		var lastStatus string
		cfgErr := tx.QueryRow(ctx, `SELECT last_status FROM agent_look_around_configs
 WHERE tenant_id = $1 AND agent_actor_id = $2 FOR SHARE`, tenantID, actorID).Scan(&lastStatus)
		if errors.Is(cfgErr, pgx.ErrNoRows) {
			return IssuedRunToken{}, ErrForbidden
		}
		if cfgErr != nil {
			return IssuedRunToken{}, cfgErr
		}
		if lastStatus != "queued" && lastStatus != "running" {
			return IssuedRunToken{}, ErrForbidden
		}
		resolvedKind = ContextKindLookAround
		resolvedContextID = reqContextID
		if resolvedContextID == "" {
			resolvedContextID = runID
		}
		resolvedPolicyMode = PolicyModeReadOnlySweep
	}

	participantTaskID := ""
	if resolvedKind == ContextKindTask {
		participantTaskID = resolvedContextID
	}

	jti, err := newRunTokenID()
	if err != nil {
		return IssuedRunToken{}, err
	}
	now := runTokenNow(ctx, s.getClock())
	expiresAt := now.Add(ttl)

	claims := RunTokenClaims{
		JTI:                jti,
		TenantID:           tenantID,
		AgentActorID:       actorID,
		AgentID:            agentID,
		RunID:              runID,
		ContextKind:        resolvedKind,
		ContextID:          resolvedContextID,
		ParticipantTaskID:  participantTaskID,
		PolicyMode:         resolvedPolicyMode,
		ExternalNonOwner:   resolvedTaint.Tainted,
		AskerDisplayName:   truncateRunes(strings.TrimSpace(resolvedTaint.AskerDisplayName), maxRunTokenDisplayRunes),
		AgentDisplayName:   truncateRunes(strings.TrimSpace(resolvedTaint.AgentDisplayName), maxRunTokenDisplayRunes),
		AssignmentRevision: assignmentRevision,
		IAT:                now.Unix(),
		EXP:                expiresAt.Unix(),
	}
	accessToken, err := SignRunToken(signingKey, claims)
	if err != nil {
		return IssuedRunToken{}, err
	}

	var storedTaintJSON []byte
	if resolvedTaint.Tainted {
		storedTaintJSON, err = json.Marshal(resolvedTaint)
		if err != nil {
			return IssuedRunToken{}, err
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO agent_run_tokens (
 jti, tenant_id, agent_actor_id, agent_management_id, run_id,
 context_kind, context_id, participant_task_id, policy_mode,
 external_taint, assignment_revision, issued_at, expires_at
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13)`,
		jti, tenantID, actorID, agentID, runID,
		resolvedKind, resolvedContextID, participantTaskID, resolvedPolicyMode,
		nullableJSONBytes(storedTaintJSON), assignmentRevision, now, expiresAt,
	); err != nil {
		return IssuedRunToken{}, err
	}

	return IssuedRunToken{
		JTI:                jti,
		AccessToken:        accessToken,
		RunID:              runID,
		AgentID:            agentID,
		AgentActorID:       actorID,
		TenantID:           tenantID,
		ContextKind:        resolvedKind,
		ContextID:          resolvedContextID,
		ParticipantTaskID:  participantTaskID,
		PolicyMode:         resolvedPolicyMode,
		ExternalNonOwner:   claims.ExternalNonOwner,
		AskerDisplayName:   claims.AskerDisplayName,
		AgentDisplayName:   claims.AgentDisplayName,
		AssignmentRevision: assignmentRevision,
		ExpiresAt:          expiresAt,
	}, nil
}

// AuthenticateRunTokenInTx verifies a th_run_* token's HMAC signature, TTL,
// revocation row, active Agent assignment revision, and active Run status.
func AuthenticateRunTokenInTx(ctx context.Context, tx pgx.Tx, token string, signingKey []byte) (Principal, error) {
	if tx == nil {
		return Principal{}, ErrInvalid
	}
	if len(signingKey) == 0 {
		signingKey = RunTokenSigningKeyFromContext(ctx)
	}
	now := runTokenNow(ctx, nil)
	claims, err := ParseAndVerifyRunToken(token, signingKey, now)
	if err != nil {
		return Principal{}, ErrInvalid
	}

	var p Principal
	var representedHumanActorID, createdByActorID, computerID string
	var regRevision int64
	err = tx.QueryRow(ctx, `SELECT reg.tenant_id, reg.actor_id, reg.agent_management_id, reg.agent_type,
 COALESCE(reg.user_artifact_owner_actor_id, ''), COALESCE(reg.represented_human_actor_id, ''),
 reg.created_by_actor_id, COALESCE(reg.computer_id, ''), reg.assignment_revision
 FROM agent_run_tokens rt
 JOIN agent_registrations reg
   ON reg.actor_id = rt.agent_actor_id
  AND reg.tenant_id = rt.tenant_id
  AND reg.agent_management_id = rt.agent_management_id
  AND reg.status = 'active'
 WHERE rt.jti = $1
   AND rt.tenant_id = $2
   AND rt.agent_actor_id = $3
   AND rt.agent_management_id = $4
   AND rt.run_id = $5
   AND rt.assignment_revision = $6
   AND rt.revoked_at IS NULL
   AND rt.expires_at > $7
   AND `+activeEnterpriseMembershipSQL("reg")+`
 FOR SHARE OF rt, reg`,
		claims.JTI, claims.TenantID, claims.AgentActorID, claims.AgentID,
		claims.RunID, claims.AssignmentRevision, now,
	).Scan(
		&p.TenantID, &p.AgentActorID, &p.AgentID, &p.AgentType,
		&p.UserArtifactOwnerActorID, &representedHumanActorID, &createdByActorID, &computerID, &regRevision,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return Principal{}, ErrInvalid
	}
	if err != nil {
		return Principal{}, err
	}
	bindPrincipalSponsorActorID(&p, representedHumanActorID, createdByActorID)
	if regRevision != claims.AssignmentRevision {
		return Principal{}, ErrInvalid
	}
	if err := verifyRunLivenessInTx(ctx, tx, claims.TenantID, claims.AgentActorID, claims.RunID, claims.ContextKind); err != nil {
		return Principal{}, err
	}

	claimsCopy := claims
	p.CredentialID = claims.JTI
	p.PlacementBound = true
	p.RunToken = &claimsCopy
	if err := validateExpectedIdentity(ctx, p); err != nil {
		return Principal{}, err
	}
	if err := hydrateEnterpriseIdentityInTx(ctx, tx, &p, representedHumanActorID, createdByActorID, computerID); err != nil {
		if errors.Is(err, ErrAuditorForbidden) {
			return p, err
		}
		return Principal{}, err
	}
	return p, nil
}

func revalidateRunTokenInTx(ctx context.Context, tx interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, principal Principal) (Principal, error) {
	var (
		runID                    string
		contextKind              string
		contextID                string
		participantTaskID        string
		policyMode               string
		taintRaw                 []byte
		storedRev                int64
		regRev                   int64
		agentType                string
		userArtifactOwnerActorID string
		representedHumanActorID  string
		createdByActorID         string
		computerID               string
	)
	now := runTokenNow(ctx, nil)
	err := tx.QueryRow(ctx, `SELECT rt.run_id, rt.context_kind, rt.context_id, rt.participant_task_id,
 rt.policy_mode, rt.external_taint, rt.assignment_revision, reg.assignment_revision,
 reg.agent_type, COALESCE(reg.user_artifact_owner_actor_id, ''),
 COALESCE(reg.represented_human_actor_id, ''), reg.created_by_actor_id, COALESCE(reg.computer_id, '')
 FROM agent_run_tokens rt
 JOIN agent_registrations reg
   ON reg.actor_id = rt.agent_actor_id
  AND reg.tenant_id = rt.tenant_id
  AND reg.agent_management_id = rt.agent_management_id
  AND reg.status = 'active'
 WHERE rt.jti = $1
   AND rt.tenant_id = $2
   AND rt.agent_actor_id = $3
   AND rt.agent_management_id = $4
   AND rt.revoked_at IS NULL
   AND rt.expires_at > $5
   AND `+activeEnterpriseMembershipSQL("reg")+`
 FOR SHARE OF rt, reg`,
		principal.CredentialID, principal.TenantID, principal.AgentActorID, principal.AgentID, now,
	).Scan(
		&runID, &contextKind, &contextID, &participantTaskID, &policyMode, &taintRaw, &storedRev, &regRev,
		&agentType, &userArtifactOwnerActorID, &representedHumanActorID, &createdByActorID, &computerID,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return Principal{}, ErrInvalid
	}
	if err != nil {
		return Principal{}, err
	}
	if storedRev != regRev {
		return Principal{}, ErrInvalid
	}
	taint := ParseExternalTaintJSON(taintRaw)
	if principal.RunToken != nil {
		if principal.RunToken.JTI != principal.CredentialID ||
			principal.RunToken.TenantID != principal.TenantID ||
			principal.RunToken.AgentActorID != principal.AgentActorID ||
			principal.RunToken.AgentID != principal.AgentID ||
			principal.RunToken.RunID != runID ||
			principal.RunToken.ContextKind != contextKind ||
			principal.RunToken.ContextID != contextID ||
			principal.RunToken.ParticipantTaskID != participantTaskID ||
			principal.RunToken.PolicyMode != policyMode ||
			principal.RunToken.AssignmentRevision != regRev ||
			(principal.RunToken.EXP > 0 && now.UTC().Unix() >= principal.RunToken.EXP) ||
			(taint.Tainted && !principal.RunToken.ExternalNonOwner) {
			return Principal{}, ErrInvalid
		}
	}
	if err := verifyRunLivenessInTx(ctx, tx, principal.TenantID, principal.AgentActorID, runID, contextKind); err != nil {
		return Principal{}, err
	}
	verified := principal
	verified.PlacementBound = true
	if verified.AgentType == "" {
		verified.AgentType = agentType
	}
	if verified.UserArtifactOwnerActorID == "" {
		verified.UserArtifactOwnerActorID = userArtifactOwnerActorID
	}
	bindPrincipalSponsorActorID(&verified, representedHumanActorID, createdByActorID)
	if err := hydrateEnterpriseIdentityInTx(ctx, tx, &verified, representedHumanActorID, createdByActorID, computerID); err != nil {
		if errors.Is(err, ErrAuditorForbidden) {
			return verified, err
		}
		return Principal{}, err
	}
	if principal.RunToken != nil {
		claimsCopy := *principal.RunToken
		verified.RunToken = &claimsCopy
	} else {
		verified.RunToken = &RunTokenClaims{
			JTI:                principal.CredentialID,
			TenantID:           principal.TenantID,
			AgentActorID:       principal.AgentActorID,
			AgentID:            principal.AgentID,
			RunID:              runID,
			ContextKind:        contextKind,
			ContextID:          contextID,
			ParticipantTaskID:  participantTaskID,
			PolicyMode:         policyMode,
			ExternalNonOwner:   taint.Tainted,
			AskerDisplayName:   strings.TrimSpace(taint.AskerDisplayName),
			AgentDisplayName:   strings.TrimSpace(taint.AgentDisplayName),
			AssignmentRevision: regRev,
		}
	}
	return verified, nil
}

func verifyRunLivenessInTx(ctx context.Context, tx interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, tenantID, agentActorID, runID, contextKind string) error {
	var status string
	err := tx.QueryRow(ctx, `SELECT status FROM agent_local_runs WHERE run_id = $1`, runID).Scan(&status)
	if err == nil {
		if status != "queued" && status != "running" {
			return ErrInvalid
		}
		return nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if contextKind == ContextKindLookAround {
		var lastStatus string
		cfgErr := tx.QueryRow(ctx, `SELECT last_status FROM agent_look_around_configs
 WHERE tenant_id = $1 AND agent_actor_id = $2`, tenantID, agentActorID).Scan(&lastStatus)
		if errors.Is(cfgErr, pgx.ErrNoRows) {
			return ErrInvalid
		}
		if cfgErr != nil {
			return cfgErr
		}
		if lastStatus != "queued" && lastStatus != "running" {
			return ErrInvalid
		}
		return nil
	}
	return ErrInvalid
}

func resolveAuthoritativeExternalTaintInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentActorID, contextKind, contextID, fallbackAgentDisplayName string,
) (ExternalTaint, error) {
	if contextKind == ContextKindTask && contextID != "" {
		var raw []byte
		err := tx.QueryRow(ctx, `SELECT external_taint FROM work_items WHERE id = $1 AND tenant_id = $2`, contextID, tenantID).Scan(&raw)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return ExternalTaint{}, err
		}
		if taint := ParseExternalTaintJSON(raw); taint.Tainted {
			if taint.AgentDisplayName == "" {
				taint.AgentDisplayName = fallbackAgentDisplayName
			}
			return taint, nil
		}
	}
	if (contextKind != ContextKindRoom && contextKind != ContextKindTask) || contextID == "" {
		return ExternalTaint{}, nil
	}
	// Split task vs room lookups so PostgreSQL consistently selects
	// external_conversation_links_task_idx or external_conversation_links_room_idx
	// under generic cached plans without a redundant actors join.
	var query string
	if contextKind == ContextKindTask {
		query = `SELECT link.id, link.provider, link.trigger_external_user_id, link.trigger_display_name
 FROM external_conversation_links link
 WHERE link.tenant_id = $1
   AND link.agent_actor_id = $2
   AND link.triggered_by_owner = false
   AND link.muted_at IS NULL
   AND link.task_id = $3
 ORDER BY link.updated_at DESC, link.id DESC
 LIMIT 1`
	} else {
		query = `SELECT link.id, link.provider, link.trigger_external_user_id, link.trigger_display_name
 FROM external_conversation_links link
 WHERE link.tenant_id = $1
   AND link.agent_actor_id = $2
   AND link.triggered_by_owner = false
   AND link.muted_at IS NULL
   AND link.room_id = $3
 ORDER BY link.updated_at DESC, link.id DESC
 LIMIT 1`
	}
	var linkID, provider, triggerUserID, triggerDisplayName string
	err := tx.QueryRow(ctx, query, tenantID, agentActorID, contextID).Scan(&linkID, &provider, &triggerUserID, &triggerDisplayName)
	if errors.Is(err, pgx.ErrNoRows) {
		return ExternalTaint{}, nil
	}
	if err != nil {
		return ExternalTaint{}, err
	}
	asker := strings.TrimSpace(triggerDisplayName)
	if asker == "" {
		asker = triggerUserID
	}
	return ExternalTaint{
		Tainted:             true,
		Provider:            provider,
		LinkID:              linkID,
		AskerExternalUserID: triggerUserID,
		AskerDisplayName:    asker,
		AgentDisplayName:    fallbackAgentDisplayName,
	}, nil
}

func newRunTokenID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return runTokenIDPrefix + hex.EncodeToString(raw[:]), nil
}

func nullableJSONBytes(raw []byte) any {
	if len(raw) == 0 {
		return nil
	}
	return string(raw)
}

func truncateRunes(value string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(value) <= limit {
		return value
	}
	runes := []rune(value)
	return string(runes[:limit])
}
