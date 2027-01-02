// Package agentauth authorizes Agent CLI business commands from the current
// Agent credential, the requested target and current resource facts, and
// records their idempotent operation receipts.
package agentauth

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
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
)

type targetKey struct{}
type connectedAppKeyContextKey struct{}
type Target struct{ Kind, ID string }

// Authorization contains current Agent authority and resolved business facts.
// A target chooses a resource; no Runtime Context or Run identity is manufactured.
type Authorization struct {
	*agentcredential.Principal
	Target                                Target
	RoomID, ParticipantTaskID, DocumentID string
	PersonalKnowledgeAgentID              string
	SponsorAccountID                      string
	UserArtifactOwnerAccountID            string
	// RunID is the server-verified Run identifier bound to this authorization.
	RunID string
	// PolicyMode is the server-enforced execution policy ("default" or "read_only_sweep").
	PolicyMode string
	// ExternalAttribution is the immutable external non-Owner taint resolved
	// for this Run.
	ExternalAttribution ExternalAttribution
}

// IsReadOnlySweep reports whether this authorization is restricted by
// policy_mode == "read_only_sweep".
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

// taskContextBlocked reports whether a Task Context AlterEgo is forbidden from
// running action. Unregistered actions fail closed.
func taskContextBlocked(action string) bool {
	policy, ok := LookupActionPolicy(action)
	if !ok {
		return true
	}
	return policyTaskContextBlocked(policy)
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
	mu                  sync.RWMutex
	signingKey          []byte
	now                 func() time.Time
	connectedApps       func() bool
	connectedAppAccount ConnectedAppAccountChecker
}

// New constructs a Service backed by pool.
func New(pool *pgxpool.Pool) *Service { return &Service{pool: pool} }

// SetSigningKey configures the HMAC key used to verify th_run_* Run Tokens.
func (s *Service) SetSigningKey(signingKey []byte) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.signingKey = append([]byte(nil), signingKey...)
	s.mu.Unlock()
}

// SetClock overrides the clock used for Run Token TTL validation in tests.
func (s *Service) SetClock(now func() time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.now = now
	s.mu.Unlock()
}

// SetConnectedApps makes the connected app actions depend on configured: while
// it reports false they are outside the allowlist. Without it they are allowed.
func (s *Service) SetConnectedApps(configured func() bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.connectedApps = configured
	s.mu.Unlock()
}

// SetConnectedAppAccountChecker installs a per-account fallback consulted when
// SetConnectedApps reports false for search_app_tools or execute_app_tool.
// Actions that require a deployment-wide provider (such as
// manage_auto_reminders) still require SetConnectedApps to report true.
func (s *Service) SetConnectedAppAccountChecker(checker ConnectedAppAccountChecker) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.connectedAppAccount = checker
	s.mu.Unlock()
}

func (s *Service) snapshotConfig() (signingKey []byte, now func() time.Time, connectedApps func() bool, accountChecker ConnectedAppAccountChecker) {
	if s == nil {
		return nil, nil, nil, nil
	}
	s.mu.RLock()
	if len(s.signingKey) > 0 {
		signingKey = append([]byte(nil), s.signingKey...)
	}
	now = s.now
	connectedApps = s.connectedApps
	accountChecker = s.connectedAppAccount
	s.mu.RUnlock()
	return signingKey, now, connectedApps, accountChecker
}

// Authorize authenticates and authorizes an Agent command in a standalone transaction.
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

// AuthorizeInTx is the shared business authority entry point. Runtime Context
// credentials only identify resource sessions and cannot authorize Agent commands.
func (s *Service) AuthorizeInTx(ctx context.Context, tx pgx.Tx, token, action string) (Authorization, error) {
	if s == nil || tx == nil || (!strings.HasPrefix(token, "th_agent_") && !strings.HasPrefix(token, agentcredential.RunTokenPrefix)) {
		return Authorization{}, ErrCredentialInvalid
	}
	signingKey, now, _, _ := s.snapshotConfig()
	if len(signingKey) > 0 && len(agentcredential.RunTokenSigningKeyFromContext(ctx)) == 0 {
		ctx = agentcredential.WithRunTokenSigningKey(ctx, signingKey)
	}
	if now != nil {
		ctx = agentcredential.WithClock(ctx, now)
	}
	// Always authenticate the caller before checking deployment-wide provider
	// configuration so unauthenticated tokens cannot probe whether provider
	// keys are configured.
	authorization, err := authorizeAgentPrincipal(ctx, tx, token, action)
	if err != nil {
		return Authorization{}, err
	}
	if !s.actionConfigured(action) {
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
	if s == nil {
		return false
	}
	_, _, connectedApps, _ := s.snapshotConfig()
	switch action {
	case "search_app_tools", "execute_app_tool", "manage_auto_reminders":
		return connectedApps == nil || connectedApps()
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
	if s == nil {
		return ErrProviderKeyRequired
	}
	if s.actionConfigured(action) {
		return nil
	}
	_, _, _, accountChecker := s.snapshotConfig()
	if accountChecker == nil || !supportsDirectConnectedAppAction(action) ||
		strings.TrimSpace(tenantID) == "" || strings.TrimSpace(accountID) == "" {
		return ErrProviderKeyRequired
	}
	if appKey := ConnectedAppKeyFromContext(ctx); appKey != "" && !isNonComposioAppKey(appKey) {
		return ErrProviderKeyRequired
	}
	allowed, err := accountChecker(ctx, tenantID, accountID, action)
	if err != nil {
		return err
	}
	if !allowed {
		return ErrProviderKeyRequired
	}
	return nil
}

func authorizeAgentPrincipal(ctx context.Context, tx pgx.Tx, token, action string) (Authorization, error) {
	return authorizeAgentPrincipalWithLookup(ctx, tx, token, action, LookupActionPolicy)
}

func authorizeAgentPrincipalWithLookup(
	ctx context.Context,
	tx pgx.Tx,
	token, action string,
	lookup func(string) (ActionPolicy, bool),
) (Authorization, error) {
	if lookup == nil {
		return Authorization{}, ErrForbidden
	}
	policy, ok := lookup(action)
	if !ok || ValidateActionPolicy(action, policy) != nil {
		return Authorization{}, ErrForbidden
	}
	p, err := agentcredential.AuthenticateInTx(ctx, tx, token)
	if errors.Is(err, agentcredential.ErrForbidden) {
		return Authorization{}, ErrForbidden
	}
	if errors.Is(err, agentcredential.ErrInvalid) {
		return Authorization{}, ErrCredentialInvalid
	}
	if err != nil {
		return Authorization{}, err
	}
	if strings.TrimSpace(p.TenantID) == "" || strings.TrimSpace(p.AgentActorID) == "" || strings.TrimSpace(p.AgentID) == "" {
		return Authorization{}, ErrCredentialInvalid
	}
	if p.AgentType != "general" && p.AgentType != "anotherme" {
		return Authorization{}, ErrForbidden
	}
	target := TargetFromContext(ctx)
	i := Authorization{
		Principal:  &p,
		Target:     target,
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	if p.RunToken != nil {
		if p.RunToken.TenantID != p.TenantID || p.RunToken.AgentActorID != p.AgentActorID || p.RunToken.AgentID != p.AgentID {
			return Authorization{}, ErrCredentialInvalid
		}
		if !validPolicyMode(p.RunToken.PolicyMode) {
			return Authorization{}, ErrForbidden
		}
		// Signed th_run_* claims are the sole source of truth for execution
		// context, policy mode, and external taint; client headers are ignored.
		target = Target{Kind: p.RunToken.ContextKind, ID: p.RunToken.ContextID}
		i.Target = target
		i.RunID = p.RunToken.RunID
		i.PolicyMode = p.RunToken.PolicyMode
		if p.RunToken.ExternalNonOwner {
			i.ExternalAttribution = ExternalAttribution{
				ExternalNonOwner: true,
				AskerDisplayName: strings.TrimSpace(p.RunToken.AskerDisplayName),
				AgentDisplayName: strings.TrimSpace(p.RunToken.AgentDisplayName),
			}
		}
		if p.RunToken.ContextKind == agentcredential.ContextKindTask {
			i.ParticipantTaskID = p.RunToken.ContextID
		}
	}
	if !validTargetShape(target) {
		return Authorization{}, ErrInvalid
	}
	switch target.Kind {
	case "":
	case "room":
		err = tx.QueryRow(ctx, `SELECT room.id
 FROM rooms room
 JOIN rooms access_room
   ON access_room.id=COALESCE(room.parent_room_id, room.id)
  AND access_room.tenant_id=room.tenant_id
  AND access_room.parent_room_id IS NULL
  AND access_room.deleted_at IS NULL
  AND access_room.deletion_started_at IS NULL
 JOIN active_room_members member
   ON member.room_id=access_room.id
  AND member.tenant_id=room.tenant_id
  AND member.actor_id=$3
 JOIN agent_registrations reg
   ON reg.actor_id=$3
  AND reg.tenant_id=$2
  AND reg.status='active'
 WHERE room.id=$1
   AND room.tenant_id=$2
   AND room.deleted_at IS NULL
   AND room.deletion_started_at IS NULL
   AND room_actor_participating(access_room.id, $3)
   AND (
       room.side_chat_kind <> 'btw'
       OR (
           member.room_id = room.id
           AND (reg.agent_type <> 'anotherme' OR room.owner_human_actor_id = reg.represented_human_actor_id)
       )
   )
   AND (
       access_room.side_chat_kind <> 'btw'
       OR reg.agent_type <> 'anotherme'
       OR access_room.owner_human_actor_id = reg.represented_human_actor_id
   )
   AND (
       reg.agent_type <> 'anotherme'
       OR (
           reg.represented_human_actor_id IS NOT NULL
           AND EXISTS (
               SELECT 1
               FROM active_room_members owner_member
               WHERE owner_member.room_id=access_room.id
                 AND owner_member.tenant_id=$2
                 AND owner_member.actor_id=reg.represented_human_actor_id
           )
           AND room_actor_participating(access_room.id, reg.represented_human_actor_id)
       )
   )
   AND (
       reg.visibility_scope <> 'sponsor'
       OR COALESCE(reg.user_artifact_owner_actor_id, reg.represented_human_actor_id, reg.created_by_actor_id) IS NULL
       OR room_actor_participating(
           access_room.id,
           COALESCE(reg.user_artifact_owner_actor_id, reg.represented_human_actor_id, reg.created_by_actor_id)
       )
   )`, target.ID, p.TenantID, p.AgentActorID).Scan(&i.RoomID)
	case "task":
		var participant bool
		err = tx.QueryRow(ctx, `SELECT COALESCE((SELECT room_id FROM work_item_room_links
 WHERE work_item_id=item.id AND tenant_id=item.tenant_id AND link_type='work' LIMIT 1),''),EXISTS(SELECT 1 FROM task_execution_participants participant WHERE participant.task_id=item.id AND participant.generation=item.task_execution_generation AND participant.actor_id=$3) FROM work_items item
 WHERE item.id=$1 AND item.tenant_id=$2 AND item.kind='task' AND item.archived_at IS NULL
 AND (item.created_by_actor_id=$3 OR EXISTS(SELECT 1 FROM work_item_assignments assignment WHERE assignment.work_item_id=item.id AND assignment.actor_id=$3)
 OR EXISTS(SELECT 1 FROM work_item_access_grants grant_row WHERE grant_row.work_item_id=item.id AND grant_row.actor_id=$3)
 OR EXISTS(SELECT 1 FROM task_execution_participants participant WHERE participant.task_id=item.id
 AND participant.generation=item.task_execution_generation AND participant.actor_id=$3)) FOR SHARE OF item`, target.ID, p.TenantID, p.AgentActorID).Scan(&i.RoomID, &participant)
		if err == nil && (participant || p.RunToken != nil) {
			i.ParticipantTaskID = target.ID
		}
	case "look_around":
		if i.PolicyMode != agentcredential.PolicyModeReadOnlySweep {
			return Authorization{}, ErrForbidden
		}
	case "thread":
		if !policy.CommentAction {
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
		if err == nil {
			i.Target = Target{Kind: "document", ID: i.DocumentID}
		}
	case "document":
		var allowed bool
		err = tx.QueryRow(ctx, `SELECT true FROM documents document
 WHERE document.id=$2 AND document.tenant_id=$3 AND document.status='active'
 AND (EXISTS(SELECT 1 FROM resolve_agent_document_access_v2($1,$2) access
 WHERE access.tenant_id=$3 AND access.actor_id=$4 AND access.can_read)
 OR ($5 AND document_comment_agent_readable($3,$2,$4)))`, p.AgentID, target.ID, p.TenantID, p.AgentActorID, policy.CommentAction).Scan(&allowed)
		if err == nil {
			i.DocumentID = target.ID
		}
	default:
		return Authorization{}, ErrInvalid
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return Authorization{}, ErrForbidden
	}
	if err != nil {
		return Authorization{}, err
	}
	if err := enforceStage1LegacyRunBinding(ctx, tx, &i, action, policy); err != nil {
		return Authorization{}, err
	}
	if err := enforceActionPolicy(ctx, i, action, policy); err != nil {
		return Authorization{}, err
	}
	if reqDocID, hasReqDoc := RequestedDocumentIDFromContext(ctx); hasReqDoc && !AllowsDocumentTarget(i, reqDocID) {
		return Authorization{}, ErrDocumentScopeForbidden
	}
	// Delegated Tasks and specialist Agent dispatch belong to the caller's Room Context.
	if (action == "create_task" || action == "check_task" || action == "send_task" || action == "stop_task" || action == "update_task" || action == "dispatch_agent") &&
		(target.Kind != "room" || i.RoomID == "") {
		return Authorization{}, ErrForbidden
	}
	knowledge := knowledgeAction(action)
	ownerScoped := userArtifactOwnerAction(action)
	if ownerScoped {
		ownerActorID := strings.TrimSpace(p.UserArtifactOwnerActorID)
		sponsorActorID := strings.TrimSpace(p.SponsorActorID)
		if ownerActorID == "" || (sponsorActorID != "" && ownerActorID != sponsorActorID) {
			return Authorization{}, ErrForbidden
		}
		i.UserArtifactOwnerAccountID, err = resolveSponsorAccountID(ctx, store.New(tx), p.TenantID, ownerActorID)
		if err != nil {
			return Authorization{}, err
		}
		if policy.Tier != ActionTierLegacy && i.UserArtifactOwnerAccountID == "" {
			return Authorization{}, ErrForbidden
		}
	}
	if knowledge {
		i.PersonalKnowledgeAgentID, err = resolvePersonalKnowledgeAgentID(ctx, store.New(tx), p.TenantID, p.UserArtifactOwnerActorID)
		if err != nil {
			return Authorization{}, err
		}
	}
	if action == "web_search" || connectedAppAction(action) || policy.Tier != ActionTierLegacy {
		i.SponsorAccountID, err = resolveSponsorAccountID(ctx, store.New(tx), p.TenantID, p.SponsorActorID)
		if err != nil {
			return Authorization{}, err
		}
	}
	if !businessCapabilityForPolicy(i, action, policy) || (ownerScoped && strings.TrimSpace(p.UserArtifactOwnerActorID) == "") {
		return Authorization{}, ErrForbidden
	}
	return i, nil
}

// This is an API action allowlist backed by ActionPolicyTable. Each owning
// service independently enforces the action's current permissions.
func businessAction(action string) bool {
	_, ok := LookupActionPolicy(action)
	return ok
}

// Knowledge actions read or mutate the Agent owner's personal knowledge,
// meetings, Personal Wiki, Personal Memory, and tracking items.
func knowledgeAction(action string) bool {
	switch action {
	case "search_knowledge", "read_knowledge", "list_meetings", "regenerate_meeting_summary", "list_tracking_items", "add_tracking_item", "update_tracking_item", "complete_tracking_item",
		"wiki_sync_export", "wiki_sync_pull", "wiki_garden_export", "wiki_propose",
		"wiki_status", "wiki_refresh", "wiki_preview", "wiki_graph", "wiki_related",
		"wiki_annotations_list", "wiki_annotations_add", "wiki_annotations_update", "wiki_annotations_delete",
		"wiki_memory_list", "wiki_memory_get":
		return true
	}
	return false
}

// userArtifactOwnerAction reports whether action accesses Human-owned personal
// artifacts that strictly require a bound UserArtifactOwnerActorID without ever
// falling back to created_by_actor_id.
func userArtifactOwnerAction(action string) bool {
	if knowledgeAction(action) {
		return true
	}
	switch action {
	case "alchemy_status", "alchemy_tickets_generate", "alchemy_tickets_update", "alchemy_flashback_act", "alchemy_undercurrents_act",
		"studio_snapshot", "studio_timelapse",
		"widgets_list", "widgets_create", "widgets_update", "widgets_delete",
		"inbox_needs_you_list", "inbox_needs_you_snooze", "inbox_needs_you_unsnooze",
		"briefing_context", "briefing_barge_in", "briefing_latest", "briefing_generate", "briefing_audio",
		"gallery_list", "gallery_hide", "gallery_restore", "gallery_restore_all", "gallery_clear",
		"library_docs_search", "library_storage_summary", "library_trash_list",
		"library_trash_move", "library_trash_restore", "library_trash_purge",
		"meetings_memo_get", "meetings_memo_set", "meetings_transcript_get", "meetings_transcript_edit",
		"meetings_speaker_set", "meetings_speaker_delete", "meetings_hide",
		"meetings_preferences_get", "meetings_preferences_set",
		"meetings_templates_list", "meetings_templates_create", "meetings_templates_update",
		"meetings_templates_delete", "meetings_templates_favorite",
		"meetings_series_defaults_set", "meetings_series_defaults_delete":
		return true
	}
	return false
}

// AllowsAction reports whether auth is permitted to perform action under the
// current actionPolicyTable rules.
func AllowsAction(auth Authorization, action string) bool {
	return businessCapability(auth, action)
}

// Admit actions using the current Agent type and resolved resource role.
// Target is only request shape; ParticipantTaskID comes from current database membership.
func businessCapability(i Authorization, action string) bool {
	policy, ok := LookupActionPolicy(action)
	if !ok {
		return false
	}
	return businessCapabilityForPolicy(i, action, policy)
}

func businessCapabilityForPolicy(i Authorization, action string, policy ActionPolicy) bool {
	if i.Principal == nil || ValidateActionPolicy(action, policy) != nil {
		return false
	}
	if i.AgentType != "general" && i.AgentType != "anotherme" {
		return false
	}
	if i.PolicyMode != "" && !validPolicyMode(i.PolicyMode) {
		return false
	}
	if i.ExternalAttribution.ExternalNonOwner && policyExternalNonOwnerBlocked(policy) {
		return false
	}
	if i.PolicyMode == agentcredential.PolicyModeReadOnlySweep &&
		action != "call_herdr_core" &&
		!policyReadOnlySweepAllowed(context.Background(), action, policy) {
		return false
	}
	if i.ParticipantTaskID != "" && policyTaskContextBlocked(policy) {
		return false
	}
	if policy.Tier == ActionTierB && i.AgentType != "anotherme" {
		return false
	}
	if !policy.GeneralAgentAllowed && i.AgentType != "anotherme" {
		return false
	}
	if policy.Tier != ActionTierLegacy {
		if action == "whoami_capabilities" {
			return true
		}
		if userArtifactOwnerAction(action) {
			ownerActorID := strings.TrimSpace(i.UserArtifactOwnerActorID)
			sponsorActorID := strings.TrimSpace(i.SponsorActorID)
			if ownerActorID == "" || (sponsorActorID != "" && ownerActorID != sponsorActorID) {
				return false
			}
		}
		if policy.CommentAction {
			return i.Target.Kind == "document"
		}
		return i.Target.Kind != "document"
	}
	switch action {
	case "list_agent_templates", "list_available_agents", "get_agent", "create_agent", "update_agent", "update_agent_avatar", "export_agent_package", "publish_agent_skill_package":
		// Any meta Context; an alter_ego cannot manage Agents or publish Skill packages.
		return i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "import_agent_package":
		// Only AnotherMe in a meta Context may import Agent packages or workspace bundles.
		return i.AgentType == "anotherme" && i.ParticipantTaskID == "" && i.Target.Kind != "document"
	case "wiki_sync_export", "wiki_sync_pull", "wiki_garden_export":
		// Bulk Wiki Vault sync and Knowledge Garden export require a Meta Context with a bound Human owner.
		return i.ParticipantTaskID == "" && i.UserArtifactOwnerActorID != "" && i.Target.Kind != "document"
	case "wiki_propose":
		// Specialized Agents may submit cited Wiki proposals from Meta Rooms or background Tasks for their bound Human owner.
		return i.UserArtifactOwnerActorID != "" && i.Target.Kind != "document"
	case "get_personal_profile", "get_personal_goals", "write_personal_profile", "start_personal_profile_build", "get_account_profile", "update_account_profile":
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
	case "get_document_comment_thread", "reply_document_comment", "replace_document_comment_text":
		return i.Target.Kind == "document"
	case "apply_document_semantic_mutation",
		"list_agent_files", "download_agent_file", "download_agent_document_asset",
		"get_agent_skill_package",
		"replace_agent_document_body", "upload_agent_document_asset",
		"read_agent_messages", "search_agent_messages":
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

func validPolicyMode(mode string) bool {
	return mode == agentcredential.PolicyModeDefault || mode == agentcredential.PolicyModeReadOnlySweep
}

func validTargetShape(target Target) bool {
	if target.Kind == "" {
		return target.ID == ""
	}
	return validAuthTokenField(target.ID, 256)
}

func validAuthTokenField(value string, maxBytes int) bool {
	if value == "" || len(value) > maxBytes || strings.TrimSpace(value) != value || !utf8.ValidString(value) {
		return false
	}
	for i := 0; i < len(value); i++ {
		if value[i] < 0x20 || value[i] == 0x7f {
			return false
		}
	}
	return true
}
