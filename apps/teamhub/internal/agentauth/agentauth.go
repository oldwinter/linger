// Package agentauth authorizes Agent CLI business commands from the current
// Agent credential, the requested target and current resource facts, and
// records their idempotent operation receipts.
package agentauth

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var (
	ErrInvalid           = errors.New("invalid Agent command target")
	ErrCredentialInvalid = errors.New("Agent credential is invalid or expired")
	ErrForbidden         = errors.New("Agent operation is forbidden")
	// ErrTaskContextForbidden is the ErrForbidden of a command a Task's
	// AlterEgo may not run: only the Meta speaks and publishes.
	ErrTaskContextForbidden = fmt.Errorf("%w in a Task Context", ErrForbidden)
	// ErrProviderKeyRequired is the ErrForbidden of a connected app action
	// before the deployment has a Composio API key.
	ErrProviderKeyRequired = fmt.Errorf("%w until a Composio API key is added", ErrForbidden)
	// ErrReadOnlySweepForbidden is the ErrForbidden of a write action denied
	// because the active Run is locked to policy_mode="read_only_sweep".
	ErrReadOnlySweepForbidden = fmt.Errorf("%w in read_only_sweep mode", ErrForbidden)
)

type targetKey struct{}
type connectedAppKeyContextKey struct{}
type herdrCoreToolContextKey struct{}

// Target names the business resource context an Agent command operates within.
type Target struct{ Kind, ID string }

// Authorization contains current Agent authority, verified Run security bounds,
// and resolved business facts.
type Authorization struct {
	*agentcredential.Principal
	Target                                Target
	RoomID, ParticipantTaskID, DocumentID string
	RunID                                 string
	PolicyMode                            string
	ExternalAttribution                   agentcredential.ExternalAttribution
	PersonalKnowledgeAgentID              string
	SponsorAccountID                      string
}

// IsExternalNonOwner reports whether this authorization originates from an
// externally triggered non-Owner context (immutable for the Run lifecycle).
func (a Authorization) IsExternalNonOwner() bool {
	return a.ExternalAttribution.ExternalNonOwner
}

// IsReadOnlySweep reports whether this authorization is locked to Look Around
// read-only sweep mode.
func (a Authorization) IsReadOnlySweep() bool {
	return a.PolicyMode == agentcredential.PolicyModeReadOnlySweep
}

// AllowsRoomTarget confines a Room command to the caller's Context Room, which
// the CLI sends from its configuration. A request without a Room Context gets
// no Room.
func AllowsRoomTarget(authority Authorization, roomID string) bool {
	return roomID != "" && authority.RoomID == roomID
}

// TaskContextForbiddenMessage tells a Task's AlterEgo where its output goes
// instead.
const TaskContextForbiddenMessage = "A Task cannot send messages, create Documents, Rooms or Tasks, or manage Tasks. " +
	"In a Task, put what the Meta needs into your final reply and write files to ./playground/<taskId>/"

// taskContextBlocked lists what a Task Context may not do: only its Meta
// speaks and publishes; the AlterEgo reports through its final reply.
func taskContextBlocked(tool string) bool {
	switch tool {
	case "send_message", "send_message_sequence", "send_direct_message", "hand_off_to_room", "send_emoji", "ask_user", "show_fragment",
		"create_document", "create_room", "create_team_md",
		"create_task", "check_task", "send_task", "stop_task", "update_task", "dispatch_agent",
		"list_proactive_subscriptions", "drop_proactive_subscription",
		"create_webhook", "list_webhooks", "get_webhook", "update_webhook", "rotate_webhook_secret", "delete_webhook", "list_webhook_deliveries",
		"update_look_around_config", "trigger_look_around_run",
		"export_agent_package", "import_agent_package",
		"add_subscription_account", "update_subscription_account", "remove_subscription_account", "reset_subscription_account_cooldown",
		"allow_external_asker", "revoke_external_asker", "upsert_external_channel_binding", "delete_external_channel_binding", "leave_external_thread":
		return true
	}
	return false
}

// A target selects a business resource. It never contributes authority.
func WithTarget(ctx context.Context, kind, id string) context.Context {
	return context.WithValue(ctx, targetKey{}, Target{Kind: kind, ID: id})
}
func TargetFromContext(ctx context.Context) Target {
	target, _ := ctx.Value(targetKey{}).(Target)
	return target
}

// WithConnectedAppKey records an explicit connected app key requested by an
// Agent search/tool call so per-account fallback checks distinguish non-Google
// Composio apps from Direct Google OAuth or Feishu Mail.
func WithConnectedAppKey(ctx context.Context, appKey string) context.Context {
	trimmed := strings.TrimSpace(appKey)
	if trimmed == "" {
		return ctx
	}
	return context.WithValue(ctx, connectedAppKeyContextKey{}, trimmed)
}

// ConnectedAppKeyFromContext returns the explicit connected app key attached
// by WithConnectedAppKey, or "" when none was specified.
func ConnectedAppKeyFromContext(ctx context.Context) string {
	appKey, _ := ctx.Value(connectedAppKeyContextKey{}).(string)
	return strings.TrimSpace(appKey)
}

// WithHerdrCoreTool attaches the requested herdr_core tool name so server-side
// read_only_sweep enforcement can distinguish read-only inspections from writes.
func WithHerdrCoreTool(ctx context.Context, toolName string) context.Context {
	trimmed := strings.TrimSpace(toolName)
	if trimmed == "" {
		return ctx
	}
	return context.WithValue(ctx, herdrCoreToolContextKey{}, trimmed)
}

// HerdrCoreToolFromContext returns the herdr_core tool name attached by WithHerdrCoreTool.
func HerdrCoreToolFromContext(ctx context.Context) string {
	toolName, _ := ctx.Value(herdrCoreToolContextKey{}).(string)
	return strings.TrimSpace(toolName)
}

// IsReadOnlyHerdrCoreTool reports whether toolName is a read-only herdr_core inspection tool.
func IsReadOnlyHerdrCoreTool(toolName string) bool {
	switch strings.TrimSpace(toolName) {
	case "status", "list", "get", "read", "templates", "machines", "file_read", "doc_get":
		return true
	default:
		return false
	}
}

// ReadOnlySweepAllowed reports whether action is permitted while a Run carries
// policy_mode="read_only_sweep". Only read-only queries and Look Around
// suggestion submission are permitted; all other mutations fail closed.
func ReadOnlySweepAllowed(ctx context.Context, action string) bool {
	switch action {
	case "create_look_around_suggestion",
		"get_look_around_config",
		"list_look_around_suggestions",
		"list_routines",
		"list_agent_templates",
		"list_available_agents",
		"get_agent",
		"list_connected_apps",
		"search_app_tools",
		"get_personal_profile",
		"get_account_profile",
		"read_computer_permissions",
		"web_search",
		"list_mcp_servers",
		"list_proactive_subscriptions",
		"list_webhooks",
		"get_webhook",
		"list_webhook_deliveries",
		"list_subscription_accounts",
		"read_subscription_accounts_usage",
		"list_external_askers",
		"list_external_channel_bindings",
		"list_external_conversation_links",
		"get_document_comment_thread",
		"search_knowledge",
		"read_knowledge",
		"list_tracking_items":
		return true
	case "call_herdr_core":
		return IsReadOnlyHerdrCoreTool(HerdrCoreToolFromContext(ctx))
	default:
		return false
	}
}

// SensitiveLegacyWriteAction reports whether action is a sensitive write
// operation that fails closed under Stage 1 when invoked with a legacy
// placement-bound th_agent_* token lacking a verified active server-side Run.
func SensitiveLegacyWriteAction(action string) bool {
	if taskContextBlocked(action) {
		return true
	}
	switch action {
	case "execute_app_tool", "prepare_external_reply", "create_look_around_suggestion":
		return true
	default:
		return false
	}
}

func isExternalChannelWriteAction(action string) bool {
	switch action {
	case "allow_external_asker",
		"revoke_external_asker",
		"upsert_external_channel_binding",
		"delete_external_channel_binding",
		"leave_external_thread":
		return true
	default:
		return false
	}
}

// isNonComposioAppKey reports whether appKey can be served without a Composio
// API key (Direct Google OAuth services or local Feishu Mail).
func isNonComposioAppKey(appKey string) bool {
	switch strings.TrimSpace(appKey) {
	case "gmail", "google_calendar", "googledrive", "feishu_mail":
		return true
	default:
		return false
	}
}

// ConnectedAppAccountChecker reports whether a connected app tool action may
// proceed without a deployment-wide connection provider (such as Composio) for
// the authenticated Agent's tenant and Sponsor account, such as when Direct
// Google OAuth is configured and active for that account.
type ConnectedAppAccountChecker func(ctx context.Context, tenantID, accountID, action string) (bool, error)

// Service authorizes Agent business commands against current database facts.
type Service struct {
	pool                *pgxpool.Pool
	signingKey          []byte
	now                 func() time.Time
	connectedApps       func() bool
	connectedAppAccount ConnectedAppAccountChecker
}

// New constructs a Service without a Run Token signing key (durable th_agent_* only).
func New(pool *pgxpool.Pool) *Service { return &Service{pool: pool, now: time.Now} }

// NewWithSigningKey constructs a Service configured to verify th_run_* Run Tokens.
func NewWithSigningKey(pool *pgxpool.Pool, signingKey []byte) *Service {
	var keyCopy []byte
	if len(signingKey) > 0 {
		keyCopy = append([]byte(nil), signingKey...)
	}
	return &Service{pool: pool, signingKey: keyCopy, now: time.Now}
}

// SetSigningKey installs the HMAC signing key used to verify th_run_* Run Tokens.
func (s *Service) SetSigningKey(key []byte) {
	if s == nil {
		return
	}
	if len(key) == 0 {
		s.signingKey = nil
		return
	}
	s.signingKey = append([]byte(nil), key...)
}

// SetClock overrides the clock used for Run Token expiry checks in tests.
func (s *Service) SetClock(now func() time.Time) {
	if s == nil {
		return
	}
	if now == nil {
		s.now = time.Now
		return
	}
	s.now = now
}

func (s *Service) currentTime() time.Time {
	if s == nil || s.now == nil {
		return time.Now()
	}
	return s.now()
}

// SetConnectedApps makes the connected app actions depend on configured: while
// it reports false they are outside the allowlist. Without it they are allowed.
func (s *Service) SetConnectedApps(configured func() bool) { s.connectedApps = configured }

// SetConnectedAppAccountChecker installs a per-account fallback consulted when
// SetConnectedApps reports false for search_app_tools or execute_app_tool.
// Actions that require a deployment-wide provider (such as
// manage_auto_reminders) still require SetConnectedApps to report true.
func (s *Service) SetConnectedAppAccountChecker(checker ConnectedAppAccountChecker) {
	s.connectedAppAccount = checker
}

func (s *Service) Authorize(ctx context.Context, token, action string) (Authorization, error) {
	if s == nil || s.pool == nil {
		return Authorization{}, ErrCredentialInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Authorization{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	authorization, err := s.AuthorizeInTx(ctx, tx, token, action)
	if err != nil {
		return Authorization{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Authorization{}, err
	}
	return authorization, nil
}

// AuthorizeInTx is the shared business authority entry point. It accepts
// server-signed short-lived th_run_* Run Tokens and Stage-1 legacy th_agent_*
// credentials; Runtime Context credentials are never accepted.
func (s *Service) AuthorizeInTx(ctx context.Context, tx pgx.Tx, token, action string) (Authorization, error) {
	if tx == nil || (!strings.HasPrefix(token, agentcredential.RunTokenPrefix) && !strings.HasPrefix(token, "th_agent_")) {
		return Authorization{}, ErrCredentialInvalid
	}
	configured := s.actionConfigured(action)
	if !configured && (s.connectedAppAccount == nil || !supportsDirectConnectedAppAction(action)) {
		return Authorization{}, ErrProviderKeyRequired
	}
	authorization, err := authorizeAgentPrincipalWithKey(ctx, tx, s.signingKey, s.currentTime(), token, action)
	if err != nil {
		return Authorization{}, err
	}
	if !configured {
		if err := s.checkActionConfiguredForAccount(ctx, authorization.TenantID, authorization.SponsorAccountID, action); err != nil {
			return Authorization{}, err
		}
	}
	return authorization, nil
}

// actionConfigured reports whether the deployment currently runs the feature
// behind action. The connected app actions that reach Composio need a
// Composio API key; listing the Agent's grants and asking for a connection do
// not, so an Agent can ask the user for the key.
func (s *Service) actionConfigured(action string) bool {
	switch action {
	case "search_app_tools", "execute_app_tool", "manage_auto_reminders":
		return s.connectedApps == nil || s.connectedApps()
	}
	return true
}

func supportsDirectConnectedAppAction(action string) bool {
	return action == "search_app_tools" || action == "execute_app_tool"
}

func connectedAppAction(action string) bool {
	switch action {
	case "list_connected_apps", "search_app_tools", "execute_app_tool":
		return true
	}
	return false
}

func (s *Service) checkActionConfiguredForAccount(ctx context.Context, tenantID, accountID, action string) error {
	if s.actionConfigured(action) {
		return nil
	}
	if s.connectedAppAccount == nil || !supportsDirectConnectedAppAction(action) ||
		strings.TrimSpace(tenantID) == "" || strings.TrimSpace(accountID) == "" {
		return ErrProviderKeyRequired
	}
	if appKey := ConnectedAppKeyFromContext(ctx); appKey != "" && !isNonComposioAppKey(appKey) {
		return ErrProviderKeyRequired
	}
	allowed, err := s.connectedAppAccount(ctx, tenantID, accountID, action)
	if err != nil {
		return err
	}
	if !allowed {
		return ErrProviderKeyRequired
	}
	return nil
}

func authorizeAgentPrincipalWithKey(ctx context.Context, tx pgx.Tx, signingKey []byte, now time.Time, token, action string) (Authorization, error) {
	if !businessAction(action) {
		return Authorization{}, ErrForbidden
	}
	var (
		p   agentcredential.Principal
		err error
	)
	if agentcredential.IsRunToken(token) {
		p, err = agentcredential.AuthenticateRunTokenInTx(ctx, tx, signingKey, token, now)
	} else {
		p, err = agentcredential.AuthenticateInTx(ctx, tx, token)
	}
	if errors.Is(err, agentcredential.ErrForbidden) {
		return Authorization{}, ErrForbidden
	}
	if errors.Is(err, agentcredential.ErrInvalid) {
		return Authorization{}, ErrCredentialInvalid
	}
	if err != nil {
		return Authorization{}, err
	}
	if p.AgentType != "general" && p.AgentType != "anotherme" {
		return Authorization{}, ErrForbidden
	}

	var (
		target     Target
		runID      string
		policyMode string
		extAttr    agentcredential.ExternalAttribution
	)
	if p.Run != nil {
		// Verified th_run_* tokens are the sole source of execution context,
		// policy_mode, RunID, and external attribution. Client headers are ignored.
		target = Target{Kind: p.Run.ContextKind, ID: p.Run.ContextID}
		runID = p.Run.RunID
		policyMode = p.Run.PolicyMode
		extAttr = p.Run.ExternalAttribution
	} else {
		target = TargetFromContext(ctx)
		runID = messagecreation.RunClaim(ctx)
		resolvedTarget, resolvedPolicy, resolvedAttr, resolveErr := resolveLegacyAgentRunContextInTx(ctx, tx, p, target, runID, action)
		if resolveErr != nil {
			return Authorization{}, resolveErr
		}
		target = resolvedTarget
		policyMode = resolvedPolicy
		extAttr = resolvedAttr
	}

	if policyMode == agentcredential.PolicyModeReadOnlySweep && !ReadOnlySweepAllowed(ctx, action) {
		return Authorization{}, ErrReadOnlySweepForbidden
	}

	i := Authorization{
		Principal:           &p,
		Target:              target,
		RunID:               runID,
		PolicyMode:          policyMode,
		ExternalAttribution: extAttr,
	}
	switch target.Kind {
	case "":
	case "look_around":
		// Look Around sweeps are bound to a synthetic sweep run and locked to
		// read_only_sweep; they hold no Room, Task, or Document membership.
		if policyMode != agentcredential.PolicyModeReadOnlySweep {
			return Authorization{}, ErrForbidden
		}
	case "room":
		err = tx.QueryRow(ctx, `SELECT room.id FROM active_room_members member JOIN rooms room
 ON room.id=member.room_id AND room.tenant_id=member.tenant_id AND room.deletion_started_at IS NULL
 WHERE member.room_id=$1 AND member.tenant_id=$2 AND member.actor_id=$3`, target.ID, p.TenantID, p.AgentActorID).Scan(&i.RoomID)
	case "task":
		var participant bool
		err = tx.QueryRow(ctx, `SELECT COALESCE((SELECT room_id FROM work_item_room_links
 WHERE work_item_id=item.id AND tenant_id=item.tenant_id AND link_type='work' LIMIT 1),''),EXISTS(SELECT 1 FROM task_execution_participants participant WHERE participant.task_id=item.id AND participant.generation=item.task_execution_generation AND participant.actor_id=$3) FROM work_items item
 WHERE item.id=$1 AND item.tenant_id=$2 AND item.kind='task' AND item.archived_at IS NULL
 AND (item.created_by_actor_id=$3 OR EXISTS(SELECT 1 FROM work_item_assignments assignment WHERE assignment.work_item_id=item.id AND assignment.actor_id=$3)
 OR EXISTS(SELECT 1 FROM work_item_access_grants grant_row WHERE grant_row.work_item_id=item.id AND grant_row.actor_id=$3)
 OR EXISTS(SELECT 1 FROM task_execution_participants participant WHERE participant.task_id=item.id
 AND participant.generation=item.task_execution_generation AND participant.actor_id=$3)) FOR SHARE OF item`, target.ID, p.TenantID, p.AgentActorID).Scan(&i.RoomID, &participant)
		if participant || (p.Run != nil && p.Run.ContextKind == agentcredential.ContextKindTask) {
			i.ParticipantTaskID = target.ID
		}
	case "thread":
		if !commentAction(action) {
			return Authorization{}, ErrForbidden
		}
		// Resolve and authorize the thread's Document in this transaction. A
		// client-supplied thread never grants access or requires a second read.
		err = tx.QueryRow(ctx, `SELECT document.id FROM room_document_comment_threads thread
 JOIN documents document ON document.id=thread.document_id AND document.tenant_id=thread.tenant_id
 WHERE thread.id=$1 AND thread.tenant_id=$2 AND document.status='active'
 AND (EXISTS(SELECT 1 FROM resolve_agent_document_access_v2($3,document.id) access
 WHERE access.tenant_id=$2 AND access.actor_id=$4 AND access.can_read)
 OR document_comment_agent_readable($2,document.id,$4))`, target.ID, p.TenantID, p.AgentID, p.AgentActorID).Scan(&i.DocumentID)
		i.Target = Target{Kind: "document", ID: i.DocumentID}
	case "document":
		var allowed bool
		err = tx.QueryRow(ctx, `SELECT true FROM documents document
 WHERE document.id=$2 AND document.tenant_id=$3 AND document.status='active'
 AND (EXISTS(SELECT 1 FROM resolve_agent_document_access_v2($1,$2) access
 WHERE access.tenant_id=$3 AND access.actor_id=$4 AND access.can_read)
 OR ($5 AND document_comment_agent_readable($3,$2,$4)))`, p.AgentID, target.ID, p.TenantID, p.AgentActorID, commentAction(action)).Scan(&allowed)
		i.DocumentID = target.ID
	default:
		return Authorization{}, ErrInvalid
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return Authorization{}, ErrForbidden
	}
	if err != nil {
		return Authorization{}, err
	}
	if i.ParticipantTaskID != "" && taskContextBlocked(action) {
		return Authorization{}, ErrTaskContextForbidden
	}
	// Delegated Tasks and specialist Agent dispatch belong to the caller's Room Context.
	if (action == "create_task" || action == "check_task" || action == "send_task" || action == "stop_task" || action == "update_task" || action == "dispatch_agent") &&
		(target.Kind != "room" || i.RoomID == "") {
		return Authorization{}, ErrForbidden
	}
	knowledge := knowledgeAction(action)
	if knowledge {
		i.PersonalKnowledgeAgentID, err = resolvePersonalKnowledgeAgentID(ctx, store.New(tx), p.TenantID, p.UserArtifactOwnerActorID)
		if err != nil {
			return Authorization{}, err
		}
	}
	if connectedAppAction(action) {
		i.SponsorAccountID, err = resolveSponsorAccountID(ctx, store.New(tx), p.TenantID, p.SponsorActorID)
		if err != nil {
			return Authorization{}, err
		}
	}
	if !businessCapability(i, action) || (knowledge && p.UserArtifactOwnerActorID == "") {
		return Authorization{}, ErrForbidden
	}
	return i, nil
}

// resolveLegacyAgentRunContextInTx enforces the Stage 1 fail-closed transition
// for legacy th_agent_* tokens. Placement-bound Computer credentials cannot
// invoke sensitive write actions without a verified active server-side Run,
// and whenever a Run is located, its DB context, policy_mode, and external_taint
// override client-asserted headers.
func resolveLegacyAgentRunContextInTx(
	ctx context.Context,
	tx pgx.Tx,
	p agentcredential.Principal,
	clientTarget Target,
	runID, action string,
) (Target, string, agentcredential.ExternalAttribution, error) {
	sensitive := SensitiveLegacyWriteAction(action)
	if runID != "" {
		found, target, policyMode, attr, err := lookupActiveRunByIDInTx(ctx, tx, p.TenantID, p.AgentActorID, runID)
		if err != nil {
			return Target{}, "", agentcredential.ExternalAttribution{}, err
		}
		if found {
			return target, policyMode, attr, nil
		}
		if sensitive || p.PlacementBound {
			return Target{}, "", agentcredential.ExternalAttribution{}, ErrForbidden
		}
		return clientTarget, agentcredential.PolicyModeDefault, agentcredential.ExternalAttribution{}, nil
	}

	if p.PlacementBound && sensitive {
		if clientTarget.Kind == "" {
			// A placement-bound Computer token that stripped context headers is
			// denied fail-closed on sensitive write actions.
			if action == "create_look_around_suggestion" {
				found, target, policyMode, err := lookupActiveLookAroundRunInTx(ctx, tx, p.TenantID, p.AgentActorID)
				if err != nil {
					return Target{}, "", agentcredential.ExternalAttribution{}, err
				}
				if found {
					return target, policyMode, agentcredential.ExternalAttribution{}, nil
				}
			}
			return Target{}, "", agentcredential.ExternalAttribution{}, ErrForbidden
		}
		found, target, policyMode, attr, err := lookupActiveRunForContextInTx(ctx, tx, p.TenantID, p.AgentActorID, clientTarget)
		if err != nil {
			return Target{}, "", agentcredential.ExternalAttribution{}, err
		}
		if !found {
			return Target{}, "", agentcredential.ExternalAttribution{}, ErrForbidden
		}
		return target, policyMode, attr, nil
	}

	if !p.PlacementBound && isExternalChannelWriteAction(action) && clientTarget.Kind == "" {
		return Target{}, "", agentcredential.ExternalAttribution{}, ErrForbidden
	}

	// Best-effort DB lookup for active Run taint/policy when an in-process or
	// read-only legacy request names a Room or Task context.
	if clientTarget.Kind == "room" || clientTarget.Kind == "task" {
		found, target, policyMode, attr, err := lookupActiveRunForContextInTx(ctx, tx, p.TenantID, p.AgentActorID, clientTarget)
		if err != nil {
			return Target{}, "", agentcredential.ExternalAttribution{}, err
		}
		if found {
			return target, policyMode, attr, nil
		}
		if clientTarget.Kind == "task" && clientTarget.ID != "" {
			var workTaint []byte
			tErr := tx.QueryRow(ctx, `SELECT external_taint FROM work_items WHERE id = $1 AND tenant_id = $2`, clientTarget.ID, p.TenantID).Scan(&workTaint)
			if tErr != nil && !errors.Is(tErr, pgx.ErrNoRows) {
				return Target{}, "", agentcredential.ExternalAttribution{}, tErr
			}
			if parsed := agentcredential.ParseExternalTaint(workTaint); parsed.Tainted {
				return clientTarget, agentcredential.PolicyModeDefault, parsed.Attribution(), nil
			}
		}
	}
	return clientTarget, agentcredential.PolicyModeDefault, agentcredential.ExternalAttribution{}, nil
}

func lookupActiveRunByIDInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentActorID, runID string,
) (bool, Target, string, agentcredential.ExternalAttribution, error) {
	var (
		runKind, runCtxID     pgtype.Text
		execKind              string
		roomID, taskID, docID pgtype.Text
		policyMode            string
		taintRaw              []byte
	)
	err := tx.QueryRow(ctx, `SELECT run.context_kind, run.context_id, ctx.context_kind,
 ctx.room_id, ctx.task_id, ctx.document_id, run.policy_mode, run.external_taint
 FROM agent_local_runs run
 JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
 WHERE run.run_id = $1 AND ctx.tenant_id = $2 AND ctx.agent_actor_id = $3
   AND run.status IN ('queued', 'running')`, runID, tenantID, agentActorID).Scan(
		&runKind, &runCtxID, &execKind, &roomID, &taskID, &docID, &policyMode, &taintRaw,
	)
	if err == nil {
		target := deriveRunTarget(runKind, runCtxID, execKind, roomID, taskID, docID)
		if policyMode == "" {
			policyMode = agentcredential.PolicyModeDefault
		}
		attr := agentcredential.ParseExternalTaint(taintRaw).Attribution()
		return target.Kind != "" && target.ID != "", target, policyMode, attr, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return false, Target{}, "", agentcredential.ExternalAttribution{}, err
	}
	var lookAroundID string
	err = tx.QueryRow(ctx, `SELECT run_id FROM agent_look_around_runs
 WHERE run_id = $1 AND tenant_id = $2 AND agent_actor_id = $3
   AND status IN ('queued', 'running')`, runID, tenantID, agentActorID).Scan(&lookAroundID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, Target{}, "", agentcredential.ExternalAttribution{}, nil
	}
	if err != nil {
		return false, Target{}, "", agentcredential.ExternalAttribution{}, err
	}
	return true, Target{Kind: agentcredential.ContextKindLookAround, ID: lookAroundID}, agentcredential.PolicyModeReadOnlySweep, agentcredential.ExternalAttribution{}, nil
}

func lookupActiveLookAroundRunInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentActorID string,
) (bool, Target, string, error) {
	var runID string
	err := tx.QueryRow(ctx, `SELECT run_id FROM agent_look_around_runs
 WHERE tenant_id = $1 AND agent_actor_id = $2 AND status IN ('queued', 'running')
 ORDER BY started_at DESC, run_id DESC LIMIT 1`, tenantID, agentActorID).Scan(&runID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, Target{}, "", nil
	}
	if err != nil {
		return false, Target{}, "", err
	}
	return true, Target{Kind: agentcredential.ContextKindLookAround, ID: runID}, agentcredential.PolicyModeReadOnlySweep, nil
}

func lookupActiveRunForContextInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentActorID string,
	target Target,
) (bool, Target, string, agentcredential.ExternalAttribution, error) {
	if target.Kind == agentcredential.ContextKindLookAround {
		found, resolved, policy, err := lookupActiveLookAroundRunInTx(ctx, tx, tenantID, agentActorID)
		return found, resolved, policy, agentcredential.ExternalAttribution{}, err
	}
	var (
		runKind, runCtxID     pgtype.Text
		execKind              string
		roomID, taskID, docID pgtype.Text
		policyMode            string
		taintRaw              []byte
	)
	err := tx.QueryRow(ctx, `SELECT run.context_kind, run.context_id, ctx.context_kind,
 ctx.room_id, ctx.task_id, ctx.document_id, run.policy_mode, run.external_taint
 FROM agent_local_runs run
 JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
 WHERE ctx.tenant_id = $1 AND ctx.agent_actor_id = $2
   AND run.status IN ('queued', 'running')
   AND (
       (run.context_kind = $3 AND run.context_id = $4)
       OR ($3 = 'room' AND ctx.context_kind = 'meta' AND ctx.room_id = $4)
       OR ($3 = 'task' AND ctx.context_kind = 'alter_ego' AND ctx.task_id = $4)
       OR ($3 = 'document' AND ctx.context_kind = 'document' AND ctx.document_id = $4)
   )
 ORDER BY CASE WHEN run.status = 'running' THEN 0 ELSE 1 END, run.created_at DESC, run.run_id DESC
 LIMIT 1`, tenantID, agentActorID, target.Kind, target.ID).Scan(
		&runKind, &runCtxID, &execKind, &roomID, &taskID, &docID, &policyMode, &taintRaw,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, Target{}, "", agentcredential.ExternalAttribution{}, nil
	}
	if err != nil {
		return false, Target{}, "", agentcredential.ExternalAttribution{}, err
	}
	resolved := deriveRunTarget(runKind, runCtxID, execKind, roomID, taskID, docID)
	if resolved.Kind == "" || resolved.ID == "" {
		resolved = target
	}
	if policyMode == "" {
		policyMode = agentcredential.PolicyModeDefault
	}
	return true, resolved, policyMode, agentcredential.ParseExternalTaint(taintRaw).Attribution(), nil
}

func deriveRunTarget(runKind, runCtxID pgtype.Text, execKind string, roomID, taskID, docID pgtype.Text) Target {
	if runKind.Valid && runCtxID.Valid && runKind.String != "" && runCtxID.String != "" {
		return Target{Kind: runKind.String, ID: runCtxID.String}
	}
	switch execKind {
	case "meta":
		if roomID.Valid && roomID.String != "" {
			return Target{Kind: agentcredential.ContextKindRoom, ID: roomID.String}
		}
	case "alter_ego":
		if taskID.Valid && taskID.String != "" {
			return Target{Kind: agentcredential.ContextKindTask, ID: taskID.String}
		}
	case "document":
		if docID.Valid && docID.String != "" {
			return Target{Kind: agentcredential.ContextKindDocument, ID: docID.String}
		}
	}
	return Target{}
}

// This is an API action allowlist, not a transport inventory. Each owning
// service independently enforces the action's current permissions.
func businessAction(action string) bool {
	switch action {
	case "apply_document_semantic_mutation", "ask_user", "check_task", "create_document", "create_task", "create_room", "create_routine", "create_team_md", "delete_routine", "enable_routine", "get_document_comment_thread", "hand_off_to_room", "list_agent_templates", "list_available_agents", "list_routines", "pause_routine", "replace_document_comment_text", "reply_document_comment", "run_routine", "send_direct_message", "send_emoji", "send_message", "send_message_sequence", "send_task", "show_fragment", "stop_task", "update_routine", "update_task", "upload_artifact_tree", "upload_artifacts",
		"add_room_member", "create_agent", "dispatch_agent", "get_agent", "update_agent", "export_agent_package", "import_agent_package", "list_connected_apps", "search_app_tools", "execute_app_tool", "manage_auto_reminders",
		"get_personal_profile", "write_personal_profile", "start_personal_profile_build", "get_account_profile", "update_account_profile",
		"request_browser_connection", "read_computer_permissions", "request_computer_permission", "web_search", "list_mcp_servers", "generate_local_media",
		"record_shadow_divergence", "act_under_mandate", "list_proactive_subscriptions", "drop_proactive_subscription", "ask_herdr_pane", "ask_herdr_core_terminal", "call_herdr_core",
		"create_webhook", "list_webhooks", "get_webhook", "update_webhook", "rotate_webhook_secret", "delete_webhook", "list_webhook_deliveries",
		"get_look_around_config", "update_look_around_config", "trigger_look_around_run", "list_look_around_suggestions", "create_look_around_suggestion",
		"list_subscription_accounts", "add_subscription_account", "update_subscription_account", "remove_subscription_account", "reset_subscription_account_cooldown", "read_subscription_accounts_usage",
		"list_external_askers", "allow_external_asker", "revoke_external_asker",
		"list_external_channel_bindings", "upsert_external_channel_binding", "delete_external_channel_binding",
		"list_external_conversation_links", "leave_external_thread", "prepare_external_reply":
		return true
	}
	return knowledgeAction(action)
}

// Knowledge actions read the Agent owner's personal knowledge and tracking items.
func knowledgeAction(action string) bool {
	switch action {
	case "search_knowledge", "read_knowledge", "list_tracking_items", "add_tracking_item", "update_tracking_item", "complete_tracking_item":
		return true
	}
	return false
}

func commentAction(action string) bool {
	return action == "get_document_comment_thread" || action == "reply_document_comment" || action == "replace_document_comment_text"
}

// Admit actions using the current Agent type and resolved resource role.
// Target is only request shape; ParticipantTaskID comes from current database membership.
func businessCapability(i Authorization, action string) bool {
	if i.AgentType != "general" && i.AgentType != "anotherme" {
		return false
	}
	switch action {
	case "list_agent_templates", "list_available_agents", "get_agent", "create_agent", "update_agent", "export_agent_package", "import_agent_package":
		// Any meta Context; an alter_ego cannot manage Agents.
		return i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "get_personal_profile", "write_personal_profile", "start_personal_profile_build", "get_account_profile", "update_account_profile":
		// Only an AnotherMe acts on its owner's Profile, from its Meta or a Task.
		return i.AgentType == "anotherme" && i.UserArtifactOwnerActorID != "" && i.Target.Kind != "document"
	case "ask_herdr_pane", "ask_herdr_core_terminal":
		// Only an AnotherMe asks its owner about their terminal, from its Meta.
		return i.AgentType == "anotherme" && i.UserArtifactOwnerActorID != "" && i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "call_herdr_core":
		// An Agent placed on a Local Computer may invoke allowlisted herdr_core tools.
		return i.Target.Kind != "document"
	case "send_message_sequence":
		return i.AgentType == "anotherme" && i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "record_shadow_divergence", "list_proactive_subscriptions", "drop_proactive_subscription":
		// Only an AnotherMe judges proactively and manages its owner's
		// follow-up subscriptions, from its Meta.
		return i.AgentType == "anotherme" && i.UserArtifactOwnerActorID != "" && i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "act_under_mandate":
		// An AnotherMe acts from its Room under its owner's mandates; each act
		// still checks the owner's current rules.
		return i.AgentType == "anotherme" && i.UserArtifactOwnerActorID != "" && i.ParticipantTaskID == "" && i.Target.Kind == "room" && i.RoomID != ""
	case "hand_off_to_room":
		// From an Agent's Meta in a Room; the service requires its direct chat
		// with its represented Human (AnotherMe) or Sponsor (General Agent).
		return i.ParticipantTaskID == "" && i.Target.Kind == "room" && i.RoomID != ""
	case "create_task", "check_task", "send_task", "stop_task", "update_task", "create_room", "create_team_md", "show_fragment":
		return i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "dispatch_agent":
		return i.ParticipantTaskID == "" && i.Target.Kind == "room" && i.RoomID != ""
	case "create_webhook", "list_webhooks", "get_webhook", "update_webhook", "rotate_webhook_secret", "delete_webhook", "list_webhook_deliveries":
		// Webhook endpoints belong to the Agent's Human owner and are managed from Meta.
		return i.ParticipantTaskID == "" && i.UserArtifactOwnerActorID != "" && i.Target.Kind != "document"
	case "update_look_around_config", "trigger_look_around_run":
		// Updating Look Around schedule config or triggering sweeps is restricted to the Agent's Meta context.
		return i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "get_look_around_config", "list_look_around_suggestions", "create_look_around_suggestion":
		// Reading Look Around state and recording suggestions are allowed during read-only sweeps and Meta runs.
		return i.Target.Kind != "document"
	case "add_subscription_account", "update_subscription_account", "remove_subscription_account", "reset_subscription_account_cooldown":
		// Mutating a Computer's subscription account pool requires a Meta context.
		return i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "list_subscription_accounts", "read_subscription_accounts_usage":
		return i.Target.Kind != "document"
	case "get_document_comment_thread", "reply_document_comment", "replace_document_comment_text":
		return i.Target.Kind == "document"
	case "apply_document_semantic_mutation":
		return true
	case "send_direct_message":
		return i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "ask_user":
		// A question card goes to the caller's Context Room.
		return i.ParticipantTaskID == "" && i.Target.Kind == "room" && i.RoomID != ""
	case "add_room_member":
		// The member joins the caller's Context Room, from its Meta.
		return i.ParticipantTaskID == "" && i.Target.Kind == "room" && i.RoomID != ""
	case "upload_artifacts", "upload_artifact_tree", "list_connected_apps", "search_app_tools", "execute_app_tool":
		return i.Target.Kind != "document"
	default:
		return i.Target.Kind != "document"
	}
}

func resolvePersonalKnowledgeAgentID(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string) (string, error) {
	if ownerActorID == "" {
		return "", nil
	}
	registration, err := queries.GetAnotherMeRegistration(ctx, store.GetAnotherMeRegistrationParams{
		TenantID: tenantID, RepresentedHumanActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !registration.UserArtifactOwnerActorID.Valid || registration.UserArtifactOwnerActorID.String != ownerActorID ||
		!registration.AgentManagementID.Valid || registration.Status != "active" {
		return "", nil
	}
	return registration.AgentManagementID.String, nil
}

func resolveSponsorAccountID(ctx context.Context, queries *store.Queries, tenantID, sponsorActorID string) (string, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(sponsorActorID) == "" {
		return "", nil
	}
	actor, err := queries.GetActor(ctx, store.GetActorParams{ID: sponsorActorID, TenantID: tenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if actor.Kind != "human" || !actor.AccountID.Valid {
		return "", nil
	}
	return strings.TrimSpace(actor.AccountID.String), nil
}
