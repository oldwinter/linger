package agentauth

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
)

var (
	// ErrReadOnlySweepForbidden reports a mutating Agent command rejected by a
	// server-enforced read_only_sweep Run Token or active sweep policy.
	ErrReadOnlySweepForbidden = fmt.Errorf("%w under read_only_sweep policy", ErrForbidden)
	// ErrExternalNonOwnerForbidden reports an administrative or cross-Agent
	// write rejected because the active Run carries external non-Owner taint.
	ErrExternalNonOwnerForbidden = fmt.Errorf("%w in an external non-Owner context", ErrForbidden)
)

// ExternalAttribution carries immutable external non-Owner attribution resolved
// from a verified th_run_* Run Token or persisted Run taint.
type ExternalAttribution struct {
	ExternalNonOwner bool
	AskerDisplayName string
	AgentDisplayName string
	Provider         string
	LinkID           string
}

type herdrCoreToolContextKey struct{}

// WithHerdrCoreTool records the structured herdr-core tool name for the current
// request so read_only_sweep enforcement can distinguish read-only inspection
// tools from mutating/execution tools.
func WithHerdrCoreTool(ctx context.Context, toolName string) context.Context {
	trimmed := strings.TrimSpace(toolName)
	if trimmed == "" {
		return ctx
	}
	return context.WithValue(ctx, herdrCoreToolContextKey{}, trimmed)
}

// HerdrCoreToolFromContext returns the structured herdr-core tool name attached
// by WithHerdrCoreTool, or "" when none was recorded.
func HerdrCoreToolFromContext(ctx context.Context) string {
	toolName, _ := ctx.Value(herdrCoreToolContextKey{}).(string)
	return strings.TrimSpace(toolName)
}

// IsReadOnlyHerdrCoreTool reports whether a herdr-core tool name is strictly
// read-only and permitted during a read_only_sweep Run.
func IsReadOnlyHerdrCoreTool(toolName string) bool {
	switch strings.TrimSpace(toolName) {
	case "doc_get", "file_read", "get", "list", "machines", "read", "status", "templates",
		"worktree_file", "worktree_list", "worktree_status", "worktree_tree":
		return true
	}
	return false
}

// ReadOnlySweepAllowedAction reports whether action is permitted under
// policy_mode == "read_only_sweep". Only read-only queries, read-only
// herdr-core inspection tools, and create_look_around_suggestion are allowed.
// Unregistered actions fail closed.
func ReadOnlySweepAllowedAction(ctx context.Context, action string) bool {
	policy, ok := LookupActionPolicy(action)
	if !ok {
		return false
	}
	return policyReadOnlySweepAllowed(ctx, action, policy)
}

func externalNonOwnerBlockedAction(action string) bool {
	policy, ok := LookupActionPolicy(action)
	if !ok {
		return true
	}
	return policyExternalNonOwnerBlocked(policy)
}

// stage1SensitiveWriteAction reports whether action is subject to Stage 1
// Fail-Closed protection when called with a legacy th_agent_* token.
// Unregistered actions fail closed as sensitive writes.
func stage1SensitiveWriteAction(ctx context.Context, action string) bool {
	policy, ok := LookupActionPolicy(action)
	if !ok {
		return true
	}
	return policyStage1SensitiveWrite(ctx, action, policy)
}

// enforceStage1LegacyRunBinding protects sensitive write endpoints during
// Stage 1 migration when a caller still presents a durable th_agent_* token
// instead of a signed th_run_* Run Token.
//
// For placement-bound Daemon credentials (p.PlacementBound == true), sensitive
// write actions fail closed unless PostgreSQL confirms an active running
// agent_local_runs row matching the caller's target context. For any durable
// credential, active run policy_mode, task context, and immutable external
// taint are loaded and enforced server-side.
func enforceStage1LegacyRunBinding(ctx context.Context, tx pgx.Tx, auth *Authorization, action string, policy ActionPolicy) error {
	if auth == nil || auth.Principal == nil || auth.Principal.IsRunToken() {
		return nil
	}
	runClaim := messagecreation.RunClaim(ctx)
	matchedActiveTarget := false
	if runClaim != "" {
		if !validAuthTokenField(runClaim, 256) {
			return ErrInvalid
		}
		var err error
		matchedActiveTarget, err = applyActiveLocalRunConstraints(ctx, tx, auth, runClaim)
		if err != nil {
			return err
		}
	}

	// Enforce active Look Around read_only_sweep even if a legacy token is used.
	if err := checkLegacyActiveLookAroundSweep(ctx, tx, auth); err != nil {
		return err
	}

	if !policyStage1SensitiveWrite(ctx, action, policy) {
		if !matchedActiveTarget && !policy.ExternalNonOwnerAllowed {
			if auth.Target.Kind == "" {
				return checkLegacyActiveRestrictedRun(ctx, tx, auth)
			}
			return applyActiveRestrictedRunForTarget(ctx, tx, auth)
		}
		return nil
	}

	// External channel administrative writes and thread leaving can never run
	// without an explicit Room context (preventing header-omission bypasses).
	if policy.ExternalChannelWrite && (auth.Target.Kind != "room" || auth.RoomID == "") {
		return ErrForbidden
	}

	// Placement-bound Computer credentials (issued by EnsureManagedForPlacement)
	// must present a matching active agent_local_runs row for sensitive writes.
	if auth.Principal.PlacementBound {
		if auth.Target.Kind == "" || auth.Target.ID == "" {
			return ErrForbidden
		}
		if err := requireMatchingActiveLocalRun(ctx, tx, auth, runClaim); err != nil {
			return err
		}
		if !matchedActiveTarget && !policy.ExternalNonOwnerAllowed && !auth.ExternalAttribution.ExternalNonOwner {
			return checkLegacyActiveRestrictedRun(ctx, tx, auth)
		}
		return nil
	}

	// For non-placement-bound in-process credentials (fixtures/voice), still
	// fail closed when headers are omitted while an active task or tainted Run
	// exists, and propagate any active non-owner external link on execute_app_tool.
	if auth.Target.Kind == "" {
		var hasRestrictedRun bool
		err := tx.QueryRow(ctx, `SELECT EXISTS(
 SELECT 1 FROM agent_local_runs run
 JOIN agent_execution_contexts exec ON exec.context_key = run.context_key
 WHERE exec.tenant_id = $1
   AND exec.agent_actor_id = $2
   AND run.status = 'running'
   AND (
       exec.context_kind = 'alter_ego'
       OR run.policy_mode = 'read_only_sweep'
       OR (run.external_taint IS NOT NULL AND (run.external_taint->>'tainted')::boolean IS TRUE)
   )
)`, auth.TenantID, auth.AgentActorID).Scan(&hasRestrictedRun)
		if err != nil {
			return err
		}
		if hasRestrictedRun {
			return ErrForbidden
		}
		if action == "execute_app_tool" && !auth.ExternalAttribution.ExternalNonOwner {
			if err := loadAnyActiveNonOwnerExternalLink(ctx, tx, auth); err != nil {
				return err
			}
		}
		return nil
	}
	// When a non-placement-bound legacy credential supplies an explicit target
	// context, still load any active restricted/tainted Run whenever
	// X-TeamHub-Run-Id was omitted or did not match an active running Run bound
	// to that same target context (preventing forged, historical, cross-context,
	// or spoofed untainted-room header bypasses).
	if !matchedActiveTarget && (!policy.ExternalNonOwnerAllowed || !policy.ReadOnlySweepAllowed) {
		return applyActiveRestrictedRunForTarget(ctx, tx, auth)
	}
	return nil
}

func checkLegacyActiveRestrictedRun(ctx context.Context, tx pgx.Tx, auth *Authorization) error {
	var (
		runID    string
		taintRaw []byte
	)
	err := tx.QueryRow(ctx, `SELECT run.run_id, run.external_taint
 FROM agent_local_runs run
 JOIN agent_execution_contexts exec ON exec.context_key = run.context_key
 WHERE exec.tenant_id = $1
   AND exec.agent_actor_id = $2
   AND run.status = 'running'
   AND run.external_taint IS NOT NULL
   AND (run.external_taint->>'tainted')::boolean IS TRUE
 ORDER BY run.started_at DESC NULLS LAST, run.run_id DESC
 LIMIT 1`, auth.TenantID, auth.AgentActorID).Scan(&runID, &taintRaw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	auth.RunID = runID
	if taint := agentcredential.ParseExternalTaintJSON(taintRaw); taint.Tainted {
		auth.ExternalAttribution = externalAttributionFromTaint(taint)
	} else {
		auth.ExternalAttribution.ExternalNonOwner = true
	}
	return ErrExternalNonOwnerForbidden
}

func applyActiveRestrictedRunForTarget(ctx context.Context, tx pgx.Tx, auth *Authorization) error {
	var (
		runID      string
		policyMode string
		execKind   string
		taskID     pgtype.Text
		taintRaw   []byte
	)
	targetKind := auth.Target.Kind
	targetID := auth.Target.ID
	if targetKind == "room" && auth.RoomID != "" {
		targetID = auth.RoomID
	}
	err := tx.QueryRow(ctx, `SELECT run.run_id, run.policy_mode, exec.context_kind, exec.task_id, run.external_taint
 FROM agent_local_runs run
 JOIN agent_execution_contexts exec ON exec.context_key = run.context_key
 WHERE exec.tenant_id = $1
   AND exec.agent_actor_id = $2
   AND run.status = 'running'
   AND (
       (run.external_taint IS NOT NULL AND (run.external_taint->>'tainted')::boolean IS TRUE)
       OR (
           (
               ($3 = 'room' AND exec.context_kind = 'meta' AND exec.room_id = $4)
               OR ($3 = 'task' AND exec.context_kind = 'alter_ego' AND exec.task_id = $4)
               OR ($3 = 'document' AND exec.context_kind = 'document' AND exec.document_id = $4)
           )
           AND (
               exec.context_kind = 'alter_ego'
               OR run.policy_mode = 'read_only_sweep'
           )
       )
   )
 ORDER BY (run.external_taint IS NOT NULL AND (run.external_taint->>'tainted')::boolean IS TRUE) DESC,
          run.started_at DESC NULLS LAST, run.run_id DESC
 LIMIT 1`, auth.TenantID, auth.AgentActorID, targetKind, targetID).Scan(
		&runID, &policyMode, &execKind, &taskID, &taintRaw,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	auth.RunID = runID
	if policyMode != "" && !validPolicyMode(policyMode) {
		return ErrForbidden
	}
	if policyMode == agentcredential.PolicyModeReadOnlySweep {
		auth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	}
	if execKind == "alter_ego" {
		if !taskID.Valid || strings.TrimSpace(taskID.String) == "" {
			return ErrForbidden
		}
		auth.ParticipantTaskID = taskID.String
	}
	if taint := agentcredential.ParseExternalTaintJSON(taintRaw); taint.Tainted {
		auth.ExternalAttribution = externalAttributionFromTaint(taint)
	}
	return nil
}

func applyActiveLocalRunConstraints(ctx context.Context, tx pgx.Tx, auth *Authorization, runID string) (bool, error) {
	var (
		status     string
		policyMode string
		execKind   string
		roomID     pgtype.Text
		taskID     pgtype.Text
		documentID pgtype.Text
		taintRaw   []byte
	)
	err := tx.QueryRow(ctx, `SELECT run.status, run.policy_mode, exec.context_kind,
 exec.room_id, exec.task_id, exec.document_id, run.external_taint
 FROM agent_local_runs run
 JOIN agent_execution_contexts exec ON exec.context_key = run.context_key
 WHERE run.run_id = $1
   AND exec.tenant_id = $2
   AND exec.agent_actor_id = $3`, runID, auth.TenantID, auth.AgentActorID).Scan(
		&status, &policyMode, &execKind, &roomID, &taskID, &documentID, &taintRaw,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	auth.RunID = runID
	if policyMode != "" && !validPolicyMode(policyMode) {
		return false, ErrForbidden
	}
	if policyMode == agentcredential.PolicyModeReadOnlySweep {
		auth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	}
	if execKind == "alter_ego" {
		if !taskID.Valid || strings.TrimSpace(taskID.String) == "" {
			return false, ErrForbidden
		}
		auth.ParticipantTaskID = taskID.String
	}
	if taint := agentcredential.ParseExternalTaintJSON(taintRaw); taint.Tainted {
		auth.ExternalAttribution = externalAttributionFromTaint(taint)
	}
	if auth.Principal.PlacementBound && status != "queued" && status != "running" {
		return false, ErrForbidden
	}
	targetKind := auth.Target.Kind
	targetID := auth.Target.ID
	if targetKind == "room" && auth.RoomID != "" {
		targetID = auth.RoomID
	}
	matchedActiveTarget := status == "running" &&
		((targetKind == "room" && execKind == "meta" && roomID.Valid && roomID.String == targetID) ||
			(targetKind == "task" && execKind == "alter_ego" && taskID.Valid && taskID.String == targetID) ||
			(targetKind == "document" && execKind == "document" && documentID.Valid && documentID.String == targetID))
	return matchedActiveTarget, nil
}

func requireMatchingActiveLocalRun(ctx context.Context, tx pgx.Tx, auth *Authorization, runClaim string) error {
	var (
		runID      string
		policyMode string
		execKind   string
		taskID     pgtype.Text
		taintRaw   []byte
	)
	targetKind := auth.Target.Kind
	targetID := auth.Target.ID
	if targetKind == "room" && auth.RoomID != "" {
		targetID = auth.RoomID
	}
	err := tx.QueryRow(ctx, `SELECT run.run_id, run.policy_mode, exec.context_kind, exec.task_id, run.external_taint
 FROM agent_local_runs run
 JOIN agent_execution_contexts exec ON exec.context_key = run.context_key
 WHERE exec.tenant_id = $1
   AND exec.agent_actor_id = $2
   AND run.status = 'running'
   AND ($3::text = '' OR run.run_id = $3)
   AND (
       ($4 = 'room' AND exec.context_kind = 'meta' AND exec.room_id = $5)
       OR ($4 = 'task' AND exec.context_kind = 'alter_ego' AND exec.task_id = $5)
       OR ($4 = 'document' AND exec.context_kind = 'document' AND exec.document_id = $5)
   )
 ORDER BY run.started_at DESC NULLS LAST, run.run_id DESC
 LIMIT 1`, auth.TenantID, auth.AgentActorID, runClaim, targetKind, targetID).Scan(
		&runID, &policyMode, &execKind, &taskID, &taintRaw,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrForbidden
	}
	if err != nil {
		return err
	}
	auth.RunID = runID
	if policyMode != "" && !validPolicyMode(policyMode) {
		return ErrForbidden
	}
	if policyMode == agentcredential.PolicyModeReadOnlySweep {
		auth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	}
	if execKind == "alter_ego" {
		if !taskID.Valid || strings.TrimSpace(taskID.String) == "" {
			return ErrForbidden
		}
		auth.ParticipantTaskID = taskID.String
	}
	if taint := agentcredential.ParseExternalTaintJSON(taintRaw); taint.Tainted {
		auth.ExternalAttribution = externalAttributionFromTaint(taint)
	}
	return nil
}

func checkLegacyActiveLookAroundSweep(ctx context.Context, tx pgx.Tx, auth *Authorization) error {
	if auth.PolicyMode == agentcredential.PolicyModeReadOnlySweep {
		return nil
	}
	if auth.Target.Kind != "" && auth.Target.Kind != agentcredential.ContextKindLookAround {
		return nil
	}
	var lastStatus string
	err := tx.QueryRow(ctx, `SELECT last_status FROM agent_look_around_configs
 WHERE tenant_id = $1 AND agent_actor_id = $2`, auth.TenantID, auth.AgentActorID).Scan(&lastStatus)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if lastStatus == "running" {
		auth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	}
	return nil
}

func loadAnyActiveNonOwnerExternalLink(ctx context.Context, tx pgx.Tx, auth *Authorization) error {
	var linkID, provider, triggerUserID, triggerDisplayName, agentName string
	err := tx.QueryRow(ctx, `SELECT link.id, link.provider, link.trigger_external_user_id,
 link.trigger_display_name, COALESCE(agent.display_name, '')
 FROM external_conversation_links link
 LEFT JOIN actors agent ON agent.id = link.agent_actor_id AND agent.tenant_id = link.tenant_id
 WHERE link.tenant_id = $1
   AND link.agent_actor_id = $2
   AND link.triggered_by_owner = false
   AND link.muted_at IS NULL
 ORDER BY link.updated_at DESC, link.id DESC
 LIMIT 1`, auth.TenantID, auth.AgentActorID).Scan(&linkID, &provider, &triggerUserID, &triggerDisplayName, &agentName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	asker := strings.TrimSpace(triggerDisplayName)
	if asker == "" {
		asker = triggerUserID
	}
	auth.ExternalAttribution = ExternalAttribution{
		ExternalNonOwner: true,
		AskerDisplayName: asker,
		AgentDisplayName: agentName,
		Provider:         provider,
		LinkID:           linkID,
	}
	return nil
}

func externalAttributionFromTaint(taint agentcredential.ExternalTaint) ExternalAttribution {
	if !taint.Tainted {
		return ExternalAttribution{}
	}
	asker := strings.TrimSpace(taint.AskerDisplayName)
	if asker == "" {
		asker = strings.TrimSpace(taint.AskerExternalUserID)
	}
	return ExternalAttribution{
		ExternalNonOwner: true,
		AskerDisplayName: asker,
		AgentDisplayName: strings.TrimSpace(taint.AgentDisplayName),
		Provider:         strings.TrimSpace(taint.Provider),
		LinkID:           strings.TrimSpace(taint.LinkID),
	}
}
