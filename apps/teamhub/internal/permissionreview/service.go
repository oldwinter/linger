package permissionreview

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// ErrForbidden means the Context cannot use permission reviews (for example a
// document Context). ErrConflict means the Run is no longer the active
// execution of the Context.
var (
	ErrForbidden = errors.New("permission review is not available for this context")
	ErrConflict  = errors.New("permission review run is not active")
)

// Judge is the model review; Client implements it.
type Judge interface {
	Judge(ctx context.Context, request Request) (Verdict, error)
}

// Cards creates the asynchronous approval card and spends its approval;
// typedcard.Service implements it.
type Cards interface {
	CreateDecision(ctx context.Context, roomID, agentManagementID, idempotencyKey string, requestHash []byte, command typedcard.DecisionCommand) (typedcard.CreateResult, error)
	ConsumeRuntimePermission(ctx context.Context, contextKey, digest string) (string, error)
	ClaimRuntimeComputerTaskApproval(ctx context.Context, contextKey, bundleID, runID string) (string, error)
}

// Service answers one permission review. In order it consumes a matching
// approval, returns a still-pending card, or asks the judge and opens a card
// when the judge needs a human.
type Service struct {
	Pool  *pgxpool.Pool
	Judge Judge
	Cards Cards
	// Timeout bounds the judge, queue wait and its single Runtime attempt
	// included, so the Daemon and Agent Service deadlines above it always see
	// an answer.
	Timeout time.Duration
	// EnterpriseAutoReviewLock optionally checks Enterprise Policy Lock
	// constraints on graduated autonomy and category Ask-First locks (Track T07).
	EnterpriseAutoReviewLock EnterpriseAutoReviewLockChecker
}

// ReviewInput is the Daemon-assembled request, already decoded.
type ReviewInput struct {
	ContextKey  string
	RunID       string
	OperationID string
	RequestID   string
	Environment Environment
	Action      Action
	Transcript  []TranscriptEntry
	Evidence    Evidence
	AutoReview  *AutoReviewHint
}

// Outcome is the verdict the Runtime acts on.
type Outcome struct {
	Decision      Decision
	ApprovalScope string
	Message       string
	InteractionID string
}

// Messages shown to the Runtime model when the call does not run. The unavailable
// text is kept byte-identical with local-daemon internal/permission/action.go (UnavailableMessage)
// and node-services remote-codex-provider.ts (PERMISSION_REVIEW_UNAVAILABLE).
const (
	approvalMessage    = "This is not a denial. This call needs your sponsor's approval; approval card %s has been sent and is awaiting a decision. Continue with work that does not depend on it; after the approval notice arrives, retry with exactly the same arguments. Do not reach the same effect another way."
	denyMessage        = "This operation was denied by security policy: %s. Do not reach the same effect another way; if it is really needed, explain the reason to the user."
	unavailableMessage = "The permission review service is temporarily unavailable, so this operation did not run. Retry later; do not reach the same effect another way."
)

func (s *Service) Review(ctx context.Context, input ReviewInput) (Outcome, error) {
	if isComputerAppReview(input) && s.Pool != nil && s.Cards != nil {
		authority, err := s.loadAuthority(ctx, input)
		if err != nil {
			return Outcome{}, err
		}
		digest := ComputerActionDigest(input.Action, input.Evidence, authority.computerID)
		input.Action.Digest = digest
		return s.reviewComputerApp(ctx, input, authority, digest)
	}
	if input.Action.Surface == "computer" && strings.EqualFold(input.Environment.Platform, "darwin") &&
		(input.Evidence.Desktop == nil || strings.TrimSpace(input.Evidence.Desktop.BundleID) == "") {
		return Outcome{
			Decision: DecisionDeny,
			Message:  "COMPUTER_TARGET_REQUIRED: could not identify the target macOS application for this action; pass pid or element_token from a window read.",
		}, nil
	}
	if s.Judge == nil {
		// No judge model is configured: the review is off and the Runtime's
		// own rules decide alone, as they did before the review existed.
		return Outcome{Decision: DecisionAllow}, nil
	}
	authority, err := s.loadAuthority(ctx, input)
	if err != nil {
		return Outcome{}, err
	}
	digest := ActionDigest(input.Action, input.Evidence)
	input.Action.Digest = digest

	consumed, err := s.Cards.ConsumeRuntimePermission(ctx, input.ContextKey, digest)
	if errors.Is(err, typedcard.ErrPayloadDigestMismatch) {
		return Outcome{
			Decision: DecisionDeny,
			Message:  "PAYLOAD_DIGEST_MISMATCH: the approved action payload changed before execution, so this call was rejected. Request a fresh approval.",
		}, nil
	}
	if err != nil {
		return Outcome{}, err
	}
	if consumed != "" {
		return Outcome{Decision: DecisionAllow, InteractionID: consumed}, nil
	}

	// A pending card is reused only while its approver can still decide it:
	// its Room is not being deleted and the approver is still a member.
	var pending string
	err = s.Pool.QueryRow(ctx, `SELECT decision.id FROM decisions decision
 JOIN rooms room ON room.id=decision.room_id AND room.deletion_started_at IS NULL
 JOIN active_room_members approver ON approver.room_id=decision.room_id AND approver.actor_id=decision.decider_actor_id
 WHERE decision.kind='runtime_permission' AND decision.request->>'context_key'=$1 AND decision.request->>'action_digest'=$2
   AND decision.status='pending' AND (decision.expires_at IS NULL OR decision.expires_at>clock_timestamp())
 ORDER BY decision.created_at DESC LIMIT 1`, input.ContextKey, digest).Scan(&pending)
	if err == nil {
		return Outcome{Decision: DecisionNeedsApproval, InteractionID: pending, Message: fmt.Sprintf(approvalMessage, pending)}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) && err != nil {
		return Outcome{}, err
	}

	autonomyView, autoAllowedNow := s.buildActionAutonomy(ctx, input, authority)
	if autoAllowedNow {
		return Outcome{Decision: DecisionAllow, ApprovalScope: "always"}, nil
	}
	if shouldSkipCloudJudgeForAutonomy(input.AutoReview, autonomyView) {
		return s.openCardWithAutonomy(ctx, input, authority, digest, Verdict{
			Decision:  DecisionNeedsApproval,
			Rationale: input.AutoReview.Rationale,
		}, autonomyView)
	}

	request := Request{
		Owner:          roomagent.ModelCallOwner{TenantID: authority.tenantID, OwnerActorID: authority.sponsorActorID},
		ContextKey:     input.ContextKey,
		RunOperationID: input.OperationID,
		Environment:    input.Environment,
		Action:         input.Action,
		Transcript:     input.Transcript,
		Evidence:       input.Evidence,
	}
	request.Environment.AgentName = authority.agentName
	request.Environment.ContextKind = authority.kind
	request.Environment.SponsorName = authority.sponsorName
	if request.PriorDecisions, err = s.priorDecisions(ctx, input.ContextKey, digest); err != nil {
		return Outcome{}, err
	}
	if authority.evidenceInbox != "" {
		if request.Authorizations, err = s.authorizations(ctx, authority); err != nil {
			return Outcome{}, err
		}
	}

	judgeCtx, cancel := context.WithTimeout(ctx, s.Timeout)
	verdict, err := s.Judge.Judge(judgeCtx, request)
	cancel()
	if err != nil {
		if ctx.Err() != nil {
			return Outcome{}, ctx.Err()
		}
		slog.WarnContext(ctx, "permission_review.human_fallback", "context_key", input.ContextKey,
			"execution_run_ref", input.RunID, "request_id", input.RequestID, "error", err)
		return s.openCardWithAutonomy(ctx, input, authority, digest, Verdict{
			Decision:  DecisionNeedsApproval,
			Rationale: "The automatic permission review is unavailable. Review this exact action before approving it; it has not run.",
		}, autonomyView)
	}
	switch verdict.Decision {
	case DecisionAllow:
		return Outcome{Decision: DecisionAllow}, nil
	case DecisionDeny:
		return Outcome{Decision: DecisionDeny, Message: fmt.Sprintf(denyMessage, verdict.Rationale)}, nil
	}
	return s.openCardWithAutonomy(ctx, input, authority, digest, verdict, autonomyView)
}

// ActionDigest is the identity an approval binds to: the exact tool call plus
// the content and resolved browser/desktop/delegation targets it would act on.
// A changed script, patch, browser target/URL, desktop target, or delegation is
// a new action so single-use approvals cannot be replayed across contexts.
func ActionDigest(action Action, evidence Evidence) string {
	type canonicalBrowser struct {
		URL        string `json:"url,omitempty"`
		TargetRole string `json:"target_role,omitempty"`
		TargetName string `json:"target_name,omitempty"`
	}
	type canonicalDesktop struct {
		BundleID    string          `json:"bundle_id,omitempty"`
		WindowTitle string          `json:"window_title,omitempty"`
		Targets     []DesktopTarget `json:"targets,omitempty"`
	}
	canonical := struct {
		Surface     string               `json:"surface"`
		Tool        string               `json:"tool"`
		Command     string               `json:"command"`
		Input       any                  `json:"input"`
		Script      string               `json:"script"`
		ScriptSHA   string               `json:"script_sha256"`
		Patch       string               `json:"patch"`
		Browser     *canonicalBrowser    `json:"browser,omitempty"`
		Desktop     *canonicalDesktop    `json:"desktop,omitempty"`
		Delegations []DelegationEvidence `json:"delegations,omitempty"`
	}{Surface: action.Surface, Tool: action.Tool, Command: action.Command, Patch: evidence.Patch}
	// Re-encode the native input so key order and spacing do not matter.
	var input any
	if json.Unmarshal([]byte(action.Input), &input) == nil {
		canonical.Input = input
	} else {
		canonical.Input = action.Input
	}
	if evidence.Script != nil {
		canonical.Script, canonical.ScriptSHA = evidence.Script.Body, evidence.Script.SHA256
	}
	if b := evidence.Browser; b != nil {
		url := strings.TrimSpace(b.URL)
		role := strings.TrimSpace(b.TargetRole)
		name := strings.TrimSpace(b.TargetName)
		if url != "" || role != "" || name != "" {
			canonical.Browser = &canonicalBrowser{URL: url, TargetRole: role, TargetName: name}
		}
	}
	if d := evidence.Desktop; d != nil {
		bundleID := strings.ToLower(strings.TrimSpace(d.BundleID))
		winTitle := strings.TrimSpace(d.WindowTitle)
		if bundleID != "" || winTitle != "" || len(d.Targets) > 0 {
			canonical.Desktop = &canonicalDesktop{
				BundleID:    bundleID,
				WindowTitle: winTitle,
				Targets:     d.Targets,
			}
		}
	}
	if len(evidence.Delegations) > 0 {
		canonical.Delegations = evidence.Delegations
	}
	encoded, _ := json.Marshal(canonical)
	sum := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// ComputerActionDigest binds a computer-app action digest to its target
// computer and normalized macOS bundle identifier so PID reuse cannot spend a
// single-use approval on a different application.
func ComputerActionDigest(action Action, evidence Evidence, computerID string) string {
	base := ActionDigest(action, evidence)
	bundleID := ""
	if evidence.Desktop != nil {
		bundleID = strings.ToLower(strings.TrimSpace(evidence.Desktop.BundleID))
	}
	sum := sha256.Sum256([]byte(base + "\x00" + strings.TrimSpace(computerID) + "\x00" + bundleID))
	return "sha256:" + hex.EncodeToString(sum[:])
}

type authority struct {
	tenantID          string
	agentActorID      string
	agentManagementID string
	agentName         string
	computerID        string
	sponsorActorID    string
	sponsorName       string
	kind              string
	cardRoomID        string
	evidenceInbox     string
	externalNonOwner  bool
}

func (s *Service) loadAuthority(ctx context.Context, input ReviewInput) (authority, error) {
	var a authority
	var roomID *string
	var running bool
	// The card goes to the Room the waiting Context answers in: its own Room
	// for a meta, and the Task's origin Room (the creating meta's Room) for an
	// alter_ego. The sponsor's current direct Room is the fallback.
	err := s.Pool.QueryRow(ctx, `SELECT context.tenant_id, context.agent_actor_id, context.agent_management_id,
 agent.display_name, coalesce(registration.computer_id, ''), registration.created_by_actor_id, sponsor.display_name, context.context_kind,
 CASE
   WHEN context.context_kind='meta' THEN context.room_id
   WHEN context.context_kind='alter_ego' THEN (SELECT link.room_id FROM work_item_room_links link
     JOIN rooms room ON room.id=link.room_id AND room.tenant_id=link.tenant_id AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
     WHERE link.work_item_id=context.task_id AND link.tenant_id=context.tenant_id AND link.link_type='origin')
 END,
 EXISTS(SELECT 1 FROM agent_local_runs run WHERE run.run_id=$2 AND run.context_key=context.context_key
   AND run.status='running' AND NOT run.cancellation_requested),
 (EXISTS(SELECT 1 FROM agent_local_runs run WHERE run.run_id=$2 AND run.context_key=context.context_key
   AND run.external_taint IS NOT NULL AND (run.external_taint->>'tainted')::boolean IS TRUE)
  OR COALESCE((agent_context_active_external_taint(context.context_key)->>'tainted')::boolean, false))
 FROM agent_execution_contexts context
 JOIN agent_registrations registration ON registration.actor_id=context.agent_actor_id AND registration.tenant_id=context.tenant_id
 JOIN actors agent ON agent.id=context.agent_actor_id AND agent.tenant_id=context.tenant_id
 JOIN actors sponsor ON sponsor.id=registration.created_by_actor_id AND sponsor.tenant_id=context.tenant_id
 WHERE context.context_key=$1 AND context.terminal_reason IS NULL`,
		input.ContextKey, input.RunID).Scan(&a.tenantID, &a.agentActorID, &a.agentManagementID, &a.agentName,
		&a.computerID, &a.sponsorActorID, &a.sponsorName, &a.kind, &roomID, &running, &a.externalNonOwner)
	if errors.Is(err, pgx.ErrNoRows) {
		return authority{}, ErrConflict
	}
	if err != nil {
		return authority{}, err
	}
	if !running {
		return authority{}, ErrConflict
	}
	if a.kind == "document" {
		return authority{}, ErrForbidden
	}
	if roomID != nil {
		a.cardRoomID = *roomID
	} else if a.cardRoomID, err = s.directRoom(ctx, a); err != nil {
		return authority{}, err
	}
	if a.cardRoomID != "" {
		// The sponsor's instructions for this work are in the Room the card
		// goes to.
		a.evidenceInbox = "room:" + a.cardRoomID
	}
	return a, nil
}

// directRoom is the sponsor's current direct Room with the Agent, or "" when
// they have none.
func (s *Service) directRoom(ctx context.Context, a authority) (string, error) {
	roomID, err := store.New(s.Pool).GetCurrentDirectRoom(ctx, store.GetCurrentDirectRoomParams{
		TenantID: a.tenantID, HumanActorID: a.sponsorActorID, AgentActorID: a.agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return roomID, err
}

// Authorization evidence budget: the newest messages first, then oldest
// dropped, so the latest revocation is never the one cut.
const (
	maxAuthorizationMessages = 30
	maxAuthorizationRunes    = 2000
	maxAuthorizationTotal    = 40000
)

func (s *Service) authorizations(ctx context.Context, a authority) ([]AuthorizationMessage, error) {
	rows, err := s.Pool.Query(ctx, `SELECT h.message_id, h.author_actor_id, h.author, h.author_kind, h.body, h.message_kind,
 coalesce(h.source_room_id,''), h.created_at, coalesce(m.fired_routine_id,''), coalesce(m.fired_routine_instruction,'')
 FROM agent_history_messages h
 LEFT JOIN messages m ON h.message_kind='agent_runtime' AND m.id=h.message_id AND m.tenant_id=h.tenant_id
 WHERE h.tenant_id=$1 AND h.inbox_id=$2 AND h.message_kind IN ('conversation','agent_runtime')
   AND NOT EXISTS (
     SELECT 1 FROM agent_runtime_inputs withdrawn
     WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=h.message_id
       AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
       AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
   )
 ORDER BY h.source_sequence DESC LIMIT $3`, a.tenantID, a.evidenceInbox, maxAuthorizationMessages)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type firedRoutine struct {
		index             int
		roomID, routineID string
		contaminatedEvent bool
	}
	var newestFirst []AuthorizationMessage
	var routines []firedRoutine
	total := 0
	for rows.Next() {
		var id, authorID, author, authorKind, body, kind, roomID, routineID, instruction string
		var created time.Time
		if err := rows.Scan(&id, &authorID, &author, &authorKind, &body, &kind, &roomID, &created, &routineID, &instruction); err != nil {
			return nil, err
		}
		role, text, canAuthorize, contaminated, include := classifyAuthorizationMessage(
			kind, authorID, authorKind, body, routineID, instruction, a.sponsorActorID,
		)
		if !include {
			continue
		}
		if role == "routine" {
			routines = append(routines, firedRoutine{
				index:             len(newestFirst),
				roomID:            roomID,
				routineID:         routineID,
				contaminatedEvent: contaminated,
			})
		}
		text = truncateRunes(text, maxAuthorizationRunes)
		if total += utf8.RuneCountInString(text); total > maxAuthorizationTotal {
			break
		}
		newestFirst = append(newestFirst, AuthorizationMessage{
			ID: id, Author: author, Role: role, CanAuthorize: canAuthorize,
			At: created.UTC().Format(time.RFC3339Nano), Text: text,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	for _, routine := range routines {
		if routine.index >= len(newestFirst) {
			continue
		}
		canAuth, savedInstruction, err := s.routineAuthorizes(ctx, a, routine.roomID, routine.routineID)
		if err != nil {
			return nil, err
		}
		newestFirst[routine.index].CanAuthorize = canAuth
		if routine.contaminatedEvent && strings.TrimSpace(savedInstruction) != "" {
			newestFirst[routine.index].Text = truncateRunes(strings.TrimSpace(savedInstruction), maxAuthorizationRunes)
		}
	}
	messages := make([]AuthorizationMessage, 0, len(newestFirst))
	for index := len(newestFirst) - 1; index >= 0; index-- {
		messages = append(messages, newestFirst[index])
	}
	return messages, nil
}

func classifyAuthorizationMessage(kind, authorID, authorKind, body, routineID, instruction, sponsorActorID string) (role, text string, canAuthorize, contaminatedEvent, include bool) {
	switch {
	case kind == "agent_runtime":
		// Hidden runtime messages count only as the routine that woke the
		// Agent, posted in the sponsor's name. The scheduler records the
		// origin on the Message; the body is never trusted for it.
		if routineID == "" || authorID != sponsorActorID {
			return "", "", false, false, false
		}
		cleaned, hadEvent := stripUntrustedEventPreamble(instruction)
		return "routine", cleaned, false, hadEvent, true
	case authorID == sponsorActorID:
		// Inbound webhook and once-wait Room messages are posted under the
		// owner's actor ID for delivery, but carry untrusted external data and
		// must never grant sponsor authorization.
		if isUntrustedExternalEventBody(body) {
			return "external_event", body, false, true, true
		}
		return "sponsor", body, true, false, true
	case authorKind == "agent":
		return "agent", body, false, false, true
	default:
		return "room_member", body, false, false, true
	}
}

func isUntrustedExternalEventBody(body string) bool {
	trimmed := strings.TrimSpace(body)
	return strings.HasPrefix(trimmed, "[Inbound webhook event]") ||
		strings.HasPrefix(trimmed, "[Once-wait event matched]") ||
		strings.Contains(body, "<untrusted_webhook_payload>") ||
		strings.Contains(body, "</untrusted_webhook_payload>") ||
		strings.Contains(body, "[Once-wait event matched]\n")
}

// stripUntrustedEventPreamble removes any prepended external event block from a
// fired routine instruction so untrusted webhook/once-wait payloads never enter
// routine authorization text.
func stripUntrustedEventPreamble(instruction string) (string, bool) {
	trimmed := strings.TrimSpace(instruction)
	hasOnceWait := strings.HasPrefix(trimmed, "[Once-wait event matched]")
	hasWebhookFence := strings.Contains(trimmed, "<untrusted_webhook_payload>") || strings.Contains(trimmed, "</untrusted_webhook_payload>")
	if !hasOnceWait && !hasWebhookFence {
		return instruction, false
	}
	if hasOnceWait && !hasWebhookFence {
		if idx := strings.LastIndex(trimmed, "</event>"); idx >= 0 {
			rest := strings.TrimLeft(trimmed[idx+len("</event>"):], "\r\n")
			// Drop the trailing single-line EventData system notice inserted by
			// formatOnceWaitEventContext when present.
			if nl := strings.IndexByte(rest, '\n'); nl >= 0 {
				candidate := strings.TrimSpace(rest[nl+1:])
				if candidate != "" && !isUntrustedExternalEventBody(candidate) {
					return candidate, true
				}
			}
		}
	}
	return "", true
}

// routineAuthorizes reports whether a fired routine speaks for the sponsor:
// the sponsor saved it, or the product provisioned it from a template for this
// exact Agent. A routine the Agent created for itself stays context only, or an
// injected instruction could later authorize itself. It also returns the saved
// instruction text so event-triggered fires can exclude untrusted event blocks.
func (s *Service) routineAuthorizes(ctx context.Context, a authority, roomID, routineID string) (bool, string, error) {
	var creator, templateAgentActorID, savedInstruction string
	var template bool
	err := s.Pool.QueryRow(ctx, `SELECT created_by_actor_id, template_routine_key IS NOT NULL, coalesce(template_agent_actor_id, ''), instruction FROM room_reminders
 WHERE tenant_id=$1 AND id=$2 AND room_id=$3`, a.tenantID, routineID, roomID).Scan(&creator, &template, &templateAgentActorID, &savedInstruction)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, "", nil
	}
	if err != nil {
		return false, "", err
	}
	return routineRecordAuthorizes(creator, template, templateAgentActorID, a.sponsorActorID, a.agentActorID), savedInstruction, nil
}

func routineRecordAuthorizes(creatorActorID string, isTemplate bool, templateAgentActorID, sponsorActorID, agentActorID string) bool {
	if creatorActorID != "" && creatorActorID == sponsorActorID {
		return true
	}
	if isTemplate && templateAgentActorID != "" && templateAgentActorID == agentActorID {
		return true
	}
	return false
}

func (s *Service) priorDecisions(ctx context.Context, contextKey, digest string) ([]PriorDecision, error) {
	rows, err := s.Pool.Query(ctx, `SELECT decision.status, decision.expires_at<=clock_timestamp(),
 coalesce(decision.finished_at, decision.decided_at), coalesce(decider.display_name,''), coalesce(decision.answer->>'comment','')
 FROM decisions decision
 LEFT JOIN actors decider ON decider.id=decision.decider_actor_id AND decider.tenant_id=decision.tenant_id
 WHERE decision.kind='runtime_permission' AND decision.request->>'context_key'=$1 AND decision.request->>'action_digest'=$2
   AND decision.status IN ('approved','denied','consumed')
 ORDER BY coalesce(decision.finished_at, decision.decided_at) DESC LIMIT 5`, contextKey, digest)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var priors []PriorDecision
	for rows.Next() {
		var status, decidedBy, comment string
		var expired *bool
		var at time.Time
		if err := rows.Scan(&status, &expired, &at, &decidedBy, &comment); err != nil {
			return nil, err
		}
		if status == "approved" && expired != nil && *expired {
			status = "expired"
		}
		priors = append(priors, PriorDecision{Digest: digest, Status: status, DecidedBy: decidedBy, At: at.UTC().Format(time.RFC3339Nano), Text: comment})
	}
	return priors, rows.Err()
}

func isComputerAppReview(input ReviewInput) bool {
	return input.Action.Surface == "computer" &&
		input.Evidence.Desktop != nil &&
		strings.TrimSpace(input.Evidence.Desktop.BundleID) != ""
}

// reviewComputerApp enforces per-app desktop grants without invoking the LLM
// judge: a live persistent grant or an active task approval allows with an
// explicit scope so the daemon can cache it; a single-use approval ("once" or
// legacy omitted scope) allows only this call; otherwise one per-app card is
// opened or reused while pending.
func (s *Service) reviewComputerApp(ctx context.Context, input ReviewInput, a authority, digest string) (Outcome, error) {
	bundleID := strings.ToLower(strings.TrimSpace(input.Evidence.Desktop.BundleID))
	if a.computerID != "" {
		var granted bool
		if err := s.Pool.QueryRow(ctx, `SELECT EXISTS(
			SELECT 1 FROM local_computer_app_grants
			WHERE tenant_id=$1 AND computer_id=$2 AND agent_actor_id=$3
			  AND lower(bundle_id)=lower($4) AND status='active'
		)`, a.tenantID, a.computerID, a.agentActorID, bundleID).Scan(&granted); err != nil {
			return Outcome{}, err
		}
		if granted {
			return Outcome{Decision: DecisionAllow, ApprovalScope: "always"}, nil
		}
	}
	if a.kind == "alter_ego" {
		var taskApproved bool
		if err := s.Pool.QueryRow(ctx, `SELECT EXISTS(
			SELECT 1 FROM decisions d
			WHERE d.kind='runtime_permission'
			  AND d.request->>'context_key'=$1
			  AND lower(d.view->'computer_app'->>'bundle_id')=lower($2)
			  AND d.status IN ('approved','consumed')
			  AND d.answer->>'approval_scope' = 'task'
			  AND (d.expires_at IS NULL OR d.expires_at>clock_timestamp())
			  AND NOT EXISTS (
				SELECT 1 FROM decisions newer
				WHERE newer.kind='runtime_permission'
				  AND newer.request->>'context_key'=$1
				  AND lower(newer.view->'computer_app'->>'bundle_id')=lower($2)
				  AND newer.status='denied'
				  AND newer.decided_at > d.decided_at
			  )
		)`, input.ContextKey, bundleID).Scan(&taskApproved); err != nil {
			return Outcome{}, err
		}
		if taskApproved {
			return Outcome{Decision: DecisionAllow, ApprovalScope: "task"}, nil
		}
	} else if strings.TrimSpace(input.RunID) != "" {
		// Meta Room contexts span unrelated runs, and a permission card may be
		// decided after the asking Run ends so its approval notice wakes a new
		// Run. Bind an approved "task" decision to the first Run that claims it
		// so the resumed Run succeeds without leaking to later unrelated Runs.
		claimed, err := s.Cards.ClaimRuntimeComputerTaskApproval(ctx, input.ContextKey, bundleID, input.RunID)
		if errors.Is(err, typedcard.ErrPayloadDigestMismatch) {
			return Outcome{
				Decision: DecisionDeny,
				Message:  "PAYLOAD_DIGEST_MISMATCH: the approved action payload changed before execution, so this call was rejected. Request a fresh approval.",
			}, nil
		}
		if err != nil {
			return Outcome{}, err
		}
		if claimed != "" {
			return Outcome{Decision: DecisionAllow, ApprovalScope: "task", InteractionID: claimed}, nil
		}
	}
	// Single-use ("once") or legacy approvals without approval_scope allow
	// only this exact retried action and do not promote to task-wide approval.
	consumed, err := s.Cards.ConsumeRuntimePermission(ctx, input.ContextKey, digest)
	if errors.Is(err, typedcard.ErrPayloadDigestMismatch) {
		return Outcome{
			Decision: DecisionDeny,
			Message:  "PAYLOAD_DIGEST_MISMATCH: the approved action payload changed before execution, so this call was rejected. Request a fresh approval.",
		}, nil
	}
	if err != nil {
		return Outcome{}, err
	}
	if consumed != "" {
		return Outcome{Decision: DecisionAllow, ApprovalScope: "once", InteractionID: consumed}, nil
	}
	var pending string
	err = s.Pool.QueryRow(ctx, `SELECT decision.id FROM decisions decision
 JOIN rooms room ON room.id=decision.room_id AND room.deletion_started_at IS NULL
 JOIN active_room_members approver ON approver.room_id=decision.room_id AND approver.actor_id=decision.decider_actor_id
 WHERE decision.kind='runtime_permission'
   AND decision.request->>'context_key'=$1
   AND lower(decision.view->'computer_app'->>'bundle_id')=lower($2)
   AND decision.status='pending'
   AND (decision.expires_at IS NULL OR decision.expires_at>clock_timestamp())
 ORDER BY decision.created_at DESC LIMIT 1`, input.ContextKey, bundleID).Scan(&pending)
	if err == nil {
		return Outcome{Decision: DecisionNeedsApproval, InteractionID: pending, Message: fmt.Sprintf(approvalMessage, pending)}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return Outcome{}, err
	}
	card := ComputerAppCard(input.Action, input.Evidence, input.Environment.Workspace, a.agentName, a.computerID)
	return s.openCardWithView(ctx, input, a, digest, card)
}

func (s *Service) openCardWithAutonomy(ctx context.Context, input ReviewInput, a authority, digest string, verdict Verdict, autonomy *typedcard.ActionAutonomyView) (Outcome, error) {
	card := Card(input.Action, input.Evidence, input.Environment.Workspace, verdict.Rationale)
	card.Autonomy = autonomy
	return s.openCardWithView(ctx, input, a, digest, card)
}

func (s *Service) openCardWithView(ctx context.Context, input ReviewInput, a authority, digest string, card typedcard.RuntimePermissionCard) (Outcome, error) {
	if a.cardRoomID == "" {
		return Outcome{Decision: DecisionUnavailable, Message: unavailableMessage}, nil
	}
	binding, _ := json.Marshal(map[string]any{
		"context_key": input.ContextKey, "execution_run_ref": input.RunID, "operation_id": input.OperationID,
		"request_id": input.RequestID, "kind": typedcard.RuntimePermissionKind,
	})
	identity := sha256.Sum256([]byte(input.ContextKey + "\x00" + input.RunID + "\x00" + input.OperationID + "\x00" + input.RequestID))
	command := typedcard.DecisionCommand{
		DeciderActorID: a.sponsorActorID, RunID: input.RunID,
		RuntimePermission: &typedcard.RuntimePermissionDecision{
			ContextKey: input.ContextKey, ActionDigest: digest, Runtime: binding, Card: card,
			Screenshot: cardImage(input.Evidence.Screenshot),
		},
	}
	key := "runtime-permission-" + hex.EncodeToString(identity[:])
	// The idempotency record stores the raw 32-byte hash of the action.
	requestHash, err := hex.DecodeString(strings.TrimPrefix(digest, "sha256:"))
	if err != nil {
		return Outcome{}, err
	}
	created, err := s.Cards.CreateDecision(ctx, a.cardRoomID, a.agentManagementID, key, requestHash, command)
	if errors.Is(err, typedcard.ErrInvalid) || errors.Is(err, typedcard.ErrNotFound) || errors.Is(err, typedcard.ErrForbidden) {
		// The sponsor, or for a delegated Task the Agent, may no longer be a
		// member of the Room; the direct Room always has both.
		directRoomID, directErr := s.directRoom(ctx, a)
		if directErr != nil {
			return Outcome{}, directErr
		}
		if directRoomID != "" && directRoomID != a.cardRoomID {
			created, err = s.Cards.CreateDecision(ctx, directRoomID, a.agentManagementID, key, requestHash, command)
		}
	}
	if err != nil {
		return Outcome{}, fmt.Errorf("create permission card: %w", err)
	}
	return Outcome{
		Decision: DecisionNeedsApproval, InteractionID: created.DecisionID,
		Message: fmt.Sprintf(approvalMessage, created.DecisionID),
	}, nil
}

func cardImage(screenshot *ScreenshotEvidence) *typedcard.RuntimePermissionImage {
	if screenshot == nil {
		return nil
	}
	return &typedcard.RuntimePermissionImage{MediaType: screenshot.MediaType, Bytes: screenshot.Data}
}

func truncateRunes(value string, limit int) string {
	if utf8.RuneCountInString(value) <= limit {
		return value
	}
	runes := []rune(value)
	return string(runes[:limit]) + "…"
}
