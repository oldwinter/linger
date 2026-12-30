package typedcard

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Decision kinds. Each kind stores its own request and view. A Connector
// write and an Agent change run an executor once approved; a Runtime
// permission's approval is spent by the Agent's retry; a question and the
// AnotherMe setup cards end with their answer. A connection authorization
// ends when the OAuth the Human started completes, a Composio key request
// when someone saves the key, a browser connection when
// the owner connects Chrome, a computer permission when the Computer reports
// its permissions granted, and a web search key request when someone saves
// any web search key; a Room creation runs in its decision; a Document access
// card follows the Document access request it shows.
const (
	DecisionKindConnectorWrite        = "connector_write"
	DecisionKindAgentChange           = "agent_change"
	DecisionKindQuestion              = "question"
	DecisionKindRuntimePermission     = "runtime_permission"
	DecisionKindProfileSetupApps      = "profile_setup_apps"
	DecisionKindProfileSetupWebSearch = "profile_setup_web_search"
	DecisionKindProfileSetupSources   = "profile_setup_sources"
	DecisionKindConnectionAuth        = "connection_auth"
	DecisionKindProviderKey           = "provider_key"
	DecisionKindBrowserConnection     = "browser_connection"
	DecisionKindRoomCreation          = "room_creation"
	DecisionKindComputerPermission    = "computer_permission"
	DecisionKindSearchKey             = "search_key"
	DecisionKindExternalAccessRequest = "external_access_request"
	DecisionKindCliActionConfirmation = "cli_action_confirmation"
	DecisionKindSecureForm            = "secure_form"
	DecisionKindWebSiteAuth           = "web_site_auth"

	// OutcomeCodeWithdrawnByAgent marks an expired decision card that its
	// requesting Agent explicitly withdrew before a Human decided it.
	OutcomeCodeWithdrawnByAgent = "withdrawn_by_agent"
	// OutcomeCodeStoppedByUser marks an expired decision card invalidated by
	// an explicit user Stop on the originating Run.
	OutcomeCodeStoppedByUser = "stopped_by_user"
	// OutcomeCodeApprovedNoOp marks an approved write whose executor completed
	// without changing the target.
	OutcomeCodeApprovedNoOp          = "approved_no_op"
	OutcomeReasonNoChangesNeeded     = "no_changes_needed"
	OutcomeReasonPreconditionSkipped = "precondition_skipped"
	OutcomeReasonDryRunOnly          = "dry_run_only"
	OutcomeReasonAbortedBeforeApply  = "aborted_before_apply"
)

// decisionTTL bounds how long a Connector write or Agent change waits for its
// Human; an undecided card then expires without running. A delegated Task's
// AlterEgo waits only alterEgoApprovalTTL. Questions and Room permission
// cards wait until they are answered.
const decisionTTL = 24 * time.Hour

var decisionIDPattern = regexp.MustCompile(`^decision_[a-f0-9]{32}$`)

// NewDecisionID generates a canonical decision identifier suitable for
// binding pre-staged resources before CreateDecision persists the card.
func NewDecisionID() string {
	return idgen.New("decision")
}

// decisionRuns reports whether an approved decision of the kind runs an
// executor.
func decisionRuns(kind string) bool {
	return kind == DecisionKindConnectorWrite ||
		kind == DecisionKindAgentChange ||
		kind == DecisionKindCliActionConfirmation
}

// DecisionCommand opens a decision card for one Human in a Room.
type DecisionCommand struct {
	// DecisionID optionally supplies a pre-generated canonical decision ID
	// (from NewDecisionID) so resources staged before CreateDecision can be
	// cryptographically bound to the persisted decision row.
	DecisionID     string
	RunInbox       *agentauth.RunInbox
	Principal      *agentcredential.Principal
	DeciderActorID string
	// RunID is the Local Run that asked, recorded on the card Message so the
	// Run's reply obligations wait for the decision.
	RunID string
	// ClaimedRunID carries the raw Run claim from the incoming request header.
	ClaimedRunID string
	// AlterEgoTaskID is set when a delegated Task's AlterEgo asked: the result
	// then wakes that Task instead of @mentioning the Agent in the Room. A
	// permission card of an AlterEgo Context sets it from the Context.
	AlterEgoTaskID string
	// TriggerSource optionally classifies the request as "foreground" (waits
	// indefinitely) or "background" (auto-expires after BackgroundApprovalTTL).
	// When empty, CreateDecision infers it from RunID's visibility_kind.
	TriggerSource string
	// SharedIdempotencyKey optionally binds this decision creation to a domain
	// idempotency namespace (e.g., Library Gallery Tier B + Tier C writes) inside
	// the same transaction so reusing an operation_id across tiers fails closed
	// with ErrIdempotencyConflict.
	SharedIdempotencyKey *idempotency.Key
	// Exactly one kind is set.
	ConnectorWrite        *ConnectorWriteDecision
	AgentChange           *AgentChangeDecision
	Question              *QuestionDecision
	RuntimePermission     *RuntimePermissionDecision
	ConnectionAuth        *ConnectionAuthDecision
	ProviderKey           *ProviderKeyDecision
	BrowserConnection     *BrowserConnectionDecision
	ComputerPermission    *ComputerPermissionDecision
	SearchKey             *SearchKeyDecision
	CliActionConfirmation *CliActionConfirmationDecision
	SecureForm            *SecureFormDecision
	WebSiteAuth           *WebSiteAuthDecision
}

// decisionDraft is a command's card before it is stored.
type decisionDraft struct {
	kind string
	// text follows the decider's mention in the card Message.
	text          string
	request, view any
	runtime       json.RawMessage
	lifetime      time.Duration
	screenshot    *RuntimePermissionImage
	// connection kinds keep their own lifetime for a delegated Task's
	// AlterEgo and are posted under the Room membership lock.
	connection bool
}

func (command DecisionCommand) draft() (decisionDraft, error) {
	set := 0
	for _, present := range []bool{command.ConnectorWrite != nil, command.AgentChange != nil, command.Question != nil,
		command.RuntimePermission != nil, command.ConnectionAuth != nil, command.ProviderKey != nil,
		command.BrowserConnection != nil, command.ComputerPermission != nil, command.SearchKey != nil,
		command.CliActionConfirmation != nil, command.SecureForm != nil, command.WebSiteAuth != nil} {
		if present {
			set++
		}
	}
	if set != 1 {
		return decisionDraft{}, ErrInvalid
	}
	switch {
	case command.ConnectorWrite != nil:
		write := command.ConnectorWrite
		return decisionDraft{kind: DecisionKindConnectorWrite, text: "Approval needed: " + write.View.Title,
			request: write.Request, view: write.View, lifetime: decisionTTL}, nil
	case command.AgentChange != nil:
		change := command.AgentChange
		if change.View.IsSkillAction() {
			review := change.View.SkillReview
			pub := change.Request.SkillPublish
			if review == nil || pub == nil || strings.TrimSpace(review.SkillName) == "" ||
				strings.TrimSpace(review.Source) == "" || len(review.PackageSHA256) != 64 ||
				len(pub.StagedFiles) == 0 || strings.TrimSpace(pub.AgentManagementID) == "" {
				return decisionDraft{}, ErrInvalid
			}
			if change.View.Changes == nil {
				change.View.Changes = []AgentChange{}
			}
			if review.AllowedTools == nil {
				review.AllowedTools = []string{}
			}
		} else if (change.View.Action != "create" && change.View.Action != "update") ||
			(change.View.Action == "update") != (change.Request.TargetActorID != "") || len(change.View.Changes) == 0 {
			return decisionDraft{}, ErrInvalid
		}
		return decisionDraft{kind: DecisionKindAgentChange, text: "Approval needed: " + agentChangeTitle(change.View),
			request: change.Request, view: change.View, lifetime: decisionTTL}, nil
	case command.Question != nil:
		question := command.Question
		prompt, err := normalizePrompt(question.Prompt)
		if err != nil {
			return decisionDraft{}, err
		}
		questions, err := normalizeQuestions(question.Questions)
		if err != nil {
			return decisionDraft{}, err
		}
		if question.Herdr != nil && question.HerdrCore != nil {
			return decisionDraft{}, ErrInvalid
		}
		if herdr := question.Herdr; herdr != nil && (len(question.Runtime) > 0 || command.AlterEgoTaskID != "" || !herdr.valid() || !herdrAnswerQuestions(questions)) {
			return decisionDraft{}, ErrInvalid
		}
		if herdrCore := question.HerdrCore; herdrCore != nil && (len(question.Runtime) > 0 || command.AlterEgoTaskID != "" || !herdrAnswerQuestions(questions) || !herdrCore.valid(questions)) {
			return decisionDraft{}, ErrInvalid
		}
		return decisionDraft{kind: DecisionKindQuestion, text: prompt, runtime: question.Runtime,
			request: decisionRuntimeRequest{Runtime: question.Runtime, Herdr: question.Herdr, HerdrCore: question.HerdrCore}, view: questionView{Prompt: prompt, Questions: questions}}, nil
	case command.ConnectionAuth != nil:
		return command.ConnectionAuth.draft()
	case command.ProviderKey != nil:
		return command.ProviderKey.draft()
	case command.BrowserConnection != nil:
		return command.BrowserConnection.draft()
	case command.ComputerPermission != nil:
		return command.ComputerPermission.draft()
	case command.SearchKey != nil:
		return command.SearchKey.draft()
	case command.CliActionConfirmation != nil:
		return command.CliActionConfirmation.draft()
	case command.SecureForm != nil:
		return command.SecureForm.draft()
	case command.WebSiteAuth != nil:
		return command.WebSiteAuth.draft()
	default:
		permission := command.RuntimePermission
		if permission.ContextKey == "" || permission.ActionDigest == "" || len(permission.Runtime) == 0 || strings.TrimSpace(permission.Card.Title) == "" {
			return decisionDraft{}, ErrInvalid
		}
		return decisionDraft{kind: DecisionKindRuntimePermission, text: "Approval needed: " + permission.Card.Title,
			runtime: permission.Runtime, screenshot: permission.Screenshot,
			request: runtimePermissionRequest{ContextKey: permission.ContextKey, ActionDigest: permission.ActionDigest, Runtime: permission.Runtime},
			view:    permission.Card}, nil
	}
}

// DecisionExecutor runs what an approved decision of one kind allows.
type DecisionExecutor struct {
	// Rerun declares how a run that stopped midway ends. true: the run is
	// idempotent per decision and runs again on retry. false: the run may have
	// taken effect, so the decision ends unknown and never runs again.
	Rerun bool
	// Run runs the approved request. An error retries the job, which then
	// applies Rerun.
	Run func(ctx context.Context, decision ClaimedDecision) (DecisionResult, error)
}

// ClaimedDecision is an approved decision its executor runs.
type ClaimedDecision struct {
	ID, Kind, TenantID, RoomID string
	RequestedByActorID         string
	DeciderActorID             string
	Status                     string
	ClaimToken                 string
	Request                    json.RawMessage
	View                       json.RawMessage
	Answer                     json.RawMessage
}

// DecisionResult is how a run ended.
type DecisionResult struct {
	// Status is succeeded, failed (it did not take effect), or unknown.
	Status  string
	Outcome string
	// OutcomeCode and OutcomeReasonCode carry structured terminal semantics
	// that the card and client can render without parsing prose.
	OutcomeCode       string
	OutcomeReasonCode string
	// FenceStatus is optionally set to "pending" when a terminal failed Skill
	// publish could not prove exhaustive legacy-writer fencing yet.
	FenceStatus string
	// Data is what the requesting Agent reads about the result.
	Data any
	// Announce, when set, runs in the transaction that records the result,
	// so a retried job announces once.
	Announce func(ctx context.Context, queries *store.Queries) error
}

// RegisterDecisionExecutor installs the executor of one kind. The app
// registers every executor before its job workers start.
func (s *Service) RegisterDecisionExecutor(kind string, executor DecisionExecutor) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.executors == nil {
		s.executors = map[string]DecisionExecutor{}
	}
	s.executors[kind] = executor
}

// DecisionExpireArgs expires a decision nobody made. It is scheduled for the
// card's expiry when the card is created.
type DecisionExpireArgs struct {
	DecisionID string `json:"decision_id"`
}

// Kind names the job.
func (DecisionExpireArgs) Kind() string { return "decision.expire" }

// InsertOpts retries a failed notice.
func (DecisionExpireArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: jobs.QueueDefault, MaxAttempts: 5}
}

// CreateDecision posts a decision card for the command's Human. A retried
// operation replays its card; an identical connector write still pending in
// the Room reuses its card.
func (s *Service) CreateDecision(
	ctx context.Context,
	roomID, agentManagementID, idempotencyKey string,
	requestHash []byte,
	command DecisionCommand,
) (CreateResult, error) {
	draft, err := command.draft()
	if err != nil {
		return CreateResult{}, err
	}
	if command.DecisionID != "" && !decisionIDPattern.MatchString(command.DecisionID) {
		return CreateResult{}, ErrInvalid
	}
	if command.CliActionConfirmation != nil {
		if strings.TrimSpace(command.DeciderActorID) == "" ||
			command.DeciderActorID != command.CliActionConfirmation.Request.SponsorActorID {
			return CreateResult{}, ErrForbidden
		}
	}
	if permission := command.RuntimePermission; permission != nil {
		if ref, err := agentruntimestate.DecodeContextKey(permission.ContextKey); err == nil && ref.Kind == "alter_ego" {
			command.AlterEgoTaskID = ref.TaskID
		}
	}
	if command.AlterEgoTaskID != "" && !draft.connection {
		draft.lifetime = alterEgoApprovalTTL
	}
	requestJSON, err := json.Marshal(draft.request)
	if err != nil {
		return CreateResult{}, err
	}
	viewJSON, err := json.Marshal(draft.view)
	if err != nil {
		return CreateResult{}, err
	}
	tx, err := s.beginTx(ctx)
	if err != nil {
		return CreateResult{}, err
	}
	defer tx.Rollback(ctx)
	if err := command.lockRunInbox(ctx, tx, roomID, idempotencyKey); err != nil {
		return CreateResult{}, err
	}
	if command.ConnectorWrite != nil {
		checkRunID := strings.TrimSpace(command.RunID)
		if checkRunID == "" {
			checkRunID = strings.TrimSpace(command.ClaimedRunID)
		}
		if checkRunID != "" {
			stopped, err := isOwnedRunExplicitlyStopped(ctx, tx, checkRunID, agentManagementID, command.Principal)
			if err != nil {
				return CreateResult{}, err
			}
			if stopped {
				return CreateResult{}, ErrRunStopped
			}
		}
	}
	// A pending connection card is reused, so its lookup and insert run under
	// the Room membership lock. Non-blocking search_key tips take their wider
	// Human-level cooldown lock first so lock order stays Human -> Room -> rows.
	if draft.connection {
		var humanTipLockKey string
		if command.SearchKey != nil && isNonBlockingSearchKeyReason(command.SearchKey.Reason) {
			humanTipLockKey = command.DeciderActorID
		}
		if err := lockDecisionRoom(ctx, tx, roomID, humanTipLockKey); err != nil {
			return CreateResult{}, err
		}
	}
	if len(draft.runtime) > 0 {
		if err := lockRuntimeSource(ctx, tx, roomID, agentManagementID, draft.runtime); err != nil {
			return CreateResult{}, err
		}
	}
	operation := "createAgentMessage:" + roomID
	authority, replay, found, err := lockCreateReplayByRoomAgent(ctx, tx, roomID, agentManagementID, operation, idempotencyKey, requestHash)
	if err != nil {
		return CreateResult{}, err
	}
	if err := command.revalidatePrincipal(ctx, tx, authority, agentManagementID, found); err != nil {
		return CreateResult{}, err
	}
	if found {
		var (
			status  string
			expired bool
		)
		if replay.DecisionID, status, replay.ExpiresAt, expired, replay.DecisionView, err = decisionMetaOfMessage(ctx, tx, replay.MessageID); err != nil {
			return CreateResult{}, err
		}
		if command.CliActionConfirmation != nil && (status != "pending" || expired) {
			return CreateResult{}, ErrConflict
		}
		return replay, tx.Commit(ctx)
	}
	if sharedKey := command.SharedIdempotencyKey; sharedKey != nil && sharedKey.Key != "" {
		if err := idempotency.Lock(ctx, tx, *sharedKey); err != nil {
			return CreateResult{}, err
		}
		sharedReplay, sharedFound, sharedErr := idempotency.Lookup(ctx, tx, *sharedKey, requestHash)
		if errors.Is(sharedErr, idempotency.ErrConflict) {
			return CreateResult{}, ErrIdempotencyConflict
		}
		if sharedErr != nil {
			return CreateResult{}, sharedErr
		}
		if sharedFound {
			var (
				status       string
				expired      bool
				decision     string
				expiresAt    *time.Time
				decisionView json.RawMessage
			)
			if decision, status, expiresAt, expired, decisionView, err = decisionMetaOfMessage(ctx, tx, sharedReplay.ResourceID); err != nil {
				return CreateResult{}, err
			}
			if command.CliActionConfirmation != nil && (status != "pending" || expired) {
				return CreateResult{}, ErrConflict
			}
			return CreateResult{
				Status:       sharedReplay.Status,
				Body:         sharedReplay.Body,
				Replay:       true,
				MessageID:    sharedReplay.ResourceID,
				DecisionID:   decision,
				ExpiresAt:    expiresAt,
				DecisionView: decisionView,
			}, tx.Commit(ctx)
		}
	}
	queries := store.New(tx)
	if bound := command.RunInbox; bound != nil {
		if err := bound.RequireUnanswered(ctx, queries); err != nil {
			return CreateResult{}, err
		}
	}
	author := actorFromRoomAgent(authority)
	decider, err := queries.GetHumanRoomMemberActor(ctx, store.GetHumanRoomMemberActorParams{
		RoomID: authority.RoomID, ActorID: command.DeciderActorID, TenantID: authority.TenantID, Kind: "human",
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return CreateResult{}, ErrAssigneeNotMember
	}
	if err != nil {
		return CreateResult{}, err
	}
	if command.CliActionConfirmation != nil {
		var actualSponsor string
		err := tx.QueryRow(ctx, `SELECT COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id) FROM agent_registrations
 WHERE actor_id=$1 AND tenant_id=$2 AND status='active'`,
			author.ID, authority.TenantID).Scan(&actualSponsor)
		if errors.Is(err, pgx.ErrNoRows) {
			return CreateResult{}, ErrNotFound
		}
		if err != nil {
			return CreateResult{}, err
		}
		if actualSponsor != decider.ID || actualSponsor != command.CliActionConfirmation.Request.SponsorActorID {
			return CreateResult{}, ErrForbidden
		}
	}
	// A repeated request reuses the card still waiting for it instead of
	// flooding the chat.
	var pending CreateResult
	switch {
	case command.ConnectorWrite != nil:
		pending, found, err = reusePendingConnectorWrite(ctx, tx, queries, authority.TenantID, authority.RoomID, author.ID, decider.ID, command.ConnectorWrite.Request.ConnectionID, command.ConnectorWrite.Request.ActionDigest, command.ConnectorWrite.Request.SourceRoomID, command.AlterEgoTaskID)
	case command.ConnectionAuth != nil:
		pending, found, err = s.reusePendingConnectionAuth(ctx, tx, authority.TenantID, authority.RoomID, author.ID, decider.ID, *command.ConnectionAuth, command.AlterEgoTaskID)
	case command.ProviderKey != nil:
		pending, found, err = reusePendingProviderKey(ctx, tx, authority.TenantID, authority.RoomID, author.ID, decider.ID, command.AlterEgoTaskID)
	case command.BrowserConnection != nil:
		pending, found, err = reusePendingBrowserConnection(ctx, tx, authority.TenantID, authority.RoomID, author.ID, decider.ID, command.BrowserConnection.ComputerID, command.AlterEgoTaskID)
	case command.ComputerPermission != nil:
		pending, found, err = reusePendingComputerPermission(ctx, tx, authority.TenantID, authority.RoomID, author.ID, decider.ID, *command.ComputerPermission, command.AlterEgoTaskID)
	case command.SearchKey != nil && isNonBlockingSearchKeyReason(command.SearchKey.Reason):
		command.RunID, command.AlterEgoTaskID = "", ""
		// Non-blocking tip cards are informational and must not inherit the
		// caller's X-TeamHub-Run-Id claim or stamp messages.local_run_id.
		ctx = messagecreation.WithRunClaim(ctx, "")
		pending, found, err = skipNonBlockingSearchKeyTip(ctx, tx, authority.TenantID, authority.RoomID, author.ID, decider.ID)
	case command.SearchKey != nil:
		pending, found, err = reusePendingSearchKey(ctx, tx, queries, authority.TenantID, authority.RoomID, author.ID, decider.ID, command.AlterEgoTaskID, requestJSON, viewJSON)
	case command.CliActionConfirmation != nil:
		cliReq := draft.request.(CliActionConfirmationRequest)
		pending, found, err = reusePendingCliActionConfirmation(ctx, tx, queries, authority.TenantID, authority.RoomID, author.ID, decider.ID, cliReq.ActionDigest, command.AlterEgoTaskID)
	case command.WebSiteAuth != nil:
		pending, found, err = reusePendingWebSiteAuth(ctx, tx, authority.TenantID, authority.RoomID, author.ID, decider.ID, command.WebSiteAuth.SiteDomain, command.AlterEgoTaskID)
	}
	if err != nil {
		return CreateResult{}, err
	}
	if found {
		if command.CliActionConfirmation != nil {
			replayBody := pending.Body
			if len(replayBody) == 0 {
				replayBody = []byte("{}")
			}
			record := idempotency.Record{ResourceID: pending.MessageID, Status: http.StatusOK, Body: replayBody}
			if err := idempotency.Save(ctx, tx, idempotency.AgentKey(author.ID, operation, idempotencyKey), requestHash, record); err != nil {
				return CreateResult{}, err
			}
			if sharedKey := command.SharedIdempotencyKey; sharedKey != nil && sharedKey.Key != "" {
				if err := idempotency.Save(ctx, tx, *sharedKey, requestHash, record); err != nil {
					return CreateResult{}, err
				}
			}
		}
		return pending, tx.Commit(ctx)
	}
	content, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "reference", Content: messagecreation.MentionToken(decider.DisplayName), Target: decider.ID, TargetType: "user"},
		{Type: "text", Content: " " + draft.text},
	})
	if err != nil {
		return CreateResult{}, err
	}
	message, err := messagecreation.Persist(ctx, queries, messagecreation.Draft{
		TenantID: authority.TenantID, RoomID: authority.RoomID, Author: author, Content: content,
		Mentions: []store.Actor{decider},
		Card: &messagecreation.Card{
			DecisionOwnerActorID: decider.ID, CardType: "personal_notice", Intent: "decision_requested",
		},
		TrustedRunID: command.RunID,
		// Native Run decisions request input without delivering the final reply.
		Continues: command.RunInbox != nil,
	})
	if err != nil {
		return CreateResult{}, err
	}
	requestJSON, err = sealCreateDecisionPayload(ctx, tx, &draft, viewJSON, requestJSON, command, s.effectiveBackgroundApprovalTTL())
	if err != nil {
		return CreateResult{}, err
	}
	decisionID := command.DecisionID
	if decisionID == "" {
		decisionID = idgen.New("decision")
	}
	insert := store.InsertDecisionParams{
		ID: decisionID, TenantID: authority.TenantID, RoomID: authority.RoomID, MessageID: message.Message.ID,
		Kind: draft.kind, RequestedByActorID: author.ID, DeciderActorID: decider.ID,
		AlterEgoTaskID: optionalText(command.AlterEgoTaskID), Request: requestJSON, View: viewJSON,
		LifetimeSeconds: draft.lifetime.Seconds(),
	}
	if image := draft.screenshot; image != nil {
		insert.Screenshot, insert.ScreenshotMediaType = image.Bytes, optionalText(image.MediaType)
	}
	expiresAt, err := queries.InsertDecision(ctx, insert)
	if err != nil {
		return CreateResult{}, err
	}
	if expiresAt.Valid {
		if err := jobs.InsertTx(ctx, tx, DecisionExpireArgs{DecisionID: insert.ID}, &river.InsertOpts{ScheduledAt: expiresAt.Time}); err != nil {
			return CreateResult{}, err
		}
	}
	published, err := publishCardMessage(ctx, queries, message)
	if err != nil {
		return CreateResult{}, err
	}
	newRecord := idempotency.Record{ResourceID: published.Message.ID, Status: http.StatusCreated, Body: published.Payload}
	if err := idempotency.Save(ctx, tx, idempotency.AgentKey(author.ID, operation, idempotencyKey), requestHash, newRecord); err != nil {
		return CreateResult{}, err
	}
	if sharedKey := command.SharedIdempotencyKey; sharedKey != nil && sharedKey.Key != "" {
		if err := idempotency.Save(ctx, tx, *sharedKey, requestHash, newRecord); err != nil {
			return CreateResult{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return CreateResult{}, err
	}
	var expiresAtPtr *time.Time
	if expiresAt.Valid {
		exp := expiresAt.Time.UTC()
		expiresAtPtr = &exp
	}
	return CreateResult{
		Status: http.StatusCreated, Body: published.Payload, MessageID: published.Message.ID, DecisionID: insert.ID, ExpiresAt: expiresAtPtr,
	}, nil
}

func optionalText(value string) pgtype.Text {
	if value == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: value, Valid: true}
}

// DecisionAnswerCommand answers a decision with the fields its kind takes:
// approve or deny with an optional reason for a denial (a Room creation's
// denial requires one), approve with the chosen Connection or deny for a
// connection authorization, deny for a browser connection, a computer
// permission or a web search key request, submit with
// answers and an optional note for a question, connected or skipped for the
// apps card, and done or skipped with links and uploads for the sources card.
type DecisionAnswerCommand struct {
	ExpectedVersion       int64
	Decision              string
	Comment               string
	ConnectionID          string
	Remember              bool
	ApprovalScope         string
	Answers               map[string]any
	Links                 []string
	AttachmentUploadIDs   []string
	SavedVaultRef         string
	ExpectedPayloadDigest string
	EditedBody            *string
	EditedSubject         *string
	ViaEmojiReaction      bool
	ViaIMChannel          bool
}

// decisionAnswer is the stored answer. Backend is the web search backend
// whose key answered a search_key card.
type decisionAnswer struct {
	Decision              string         `json:"decision"`
	Comment               string         `json:"comment,omitempty"`
	ConnectionID          string         `json:"connection_id,omitempty"`
	Remember              bool           `json:"remember,omitempty"`
	ApprovalScope         string         `json:"approval_scope,omitempty"`
	Backend               string         `json:"backend,omitempty"`
	SavedVaultRef         string         `json:"saved_vault_ref,omitempty"`
	Answers               map[string]any `json:"answers,omitempty"`
	Links                 []string       `json:"links,omitempty"`
	AttachmentUploadIDs   []string       `json:"attachment_upload_ids,omitempty"`
	ApprovedPayloadDigest string         `json:"approved_payload_digest,omitempty"`
	EditedBodyApplied     bool           `json:"edited_body_applied,omitempty"`
}

// normalizeDecisionAnswer checks an answer against its kind and names the
// status it records.
func normalizeDecisionAnswer(kind string, view []byte, command DecisionAnswerCommand) (decisionAnswer, string, error) {
	if HasInvalidDecisionCommandStrings("", command) {
		return decisionAnswer{}, "", ErrInvalid
	}
	command.Comment = strings.TrimSpace(command.Comment)
	if utf8.RuneCountInString(command.Comment) > 10000 ||
		kind != DecisionKindQuestion && len(command.Answers) > 0 ||
		kind != DecisionKindConnectionAuth && command.ConnectionID != "" ||
		kind != DecisionKindConnectorWrite && kind != DecisionKindRuntimePermission && kind != DecisionKindConnectionAuth && command.Remember ||
		kind != DecisionKindRuntimePermission && kind != DecisionKindWebSiteAuth && command.ApprovalScope != "" ||
		kind != DecisionKindSecureForm && strings.TrimSpace(command.SavedVaultRef) != "" ||
		kind != DecisionKindProfileSetupSources && (len(command.Links) > 0 || len(command.AttachmentUploadIDs) > 0) {
		return decisionAnswer{}, "", ErrInvalid
	}
	if err := validatePayloadLockAnswerCommand(kind, command); err != nil {
		return decisionAnswer{}, "", err
	}
	switch kind {
	case DecisionKindQuestion:
		var stored questionView
		if err := json.Unmarshal(view, &stored); err != nil {
			return decisionAnswer{}, "", err
		}
		if command.Decision != "submit" {
			return decisionAnswer{}, "", ErrInvalid
		}
		answers, err := normalizeQuestionAnswers(stored.Questions, command.Answers)
		if err != nil {
			return decisionAnswer{}, "", err
		}
		return decisionAnswer{Decision: "submit", Comment: command.Comment, Answers: answers}, "answered", nil
	case DecisionKindProfileSetupApps, DecisionKindProfileSetupWebSearch:
		if command.Decision != "connected" && command.Decision != "skipped" || command.Comment != "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		return decisionAnswer{Decision: command.Decision}, "answered", nil
	case DecisionKindProfileSetupSources:
		if command.Comment != "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		answer, err := normalizeProfileSourcesAnswer(command)
		return answer, "answered", err
	case DecisionKindConnectionAuth:
		// The status is the authorization's, which apply works out.
		connectionID := strings.TrimSpace(command.ConnectionID)
		if command.Decision != "approve" && command.Decision != "deny" || command.Comment != "" ||
			(command.Decision == "approve") != (connectionID != "") || len(connectionID) > 128 ||
			(command.Decision == "deny" && command.Remember) {
			return decisionAnswer{}, "", ErrInvalid
		}
		return decisionAnswer{Decision: command.Decision, ConnectionID: connectionID, Remember: command.Remember}, "denied", nil
	case DecisionKindBrowserConnection:
		// Connecting answers the card from the Computer confirmation path.
		// From the card itself, the owner can decline once ("deny") or skip and
		// remember to use Linger's built-in local browser ("skipped").
		if command.Comment != "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		switch command.Decision {
		case "deny":
			return decisionAnswer{Decision: "deny"}, "denied", nil
		case "skipped":
			return decisionAnswer{Decision: "skipped"}, "answered", nil
		default:
			return decisionAnswer{}, "", ErrInvalid
		}
	case DecisionKindSecureForm:
		return normalizeSecureFormAnswer(command)
	case DecisionKindProviderKey, DecisionKindComputerPermission, DecisionKindSearchKey:
		// Only a saved Composio or web search key, or the Computer's report
		// that every permission is granted answers the card otherwise.
		if command.Decision != "deny" || command.Comment != "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		return decisionAnswer{Decision: "deny"}, "denied", nil
	case DecisionKindWebSiteAuth:
		if command.Decision == "approve" {
			if command.Comment != "" {
				return decisionAnswer{}, "", ErrInvalid
			}
			scope := command.ApprovalScope
			if scope == "" {
				scope = "once"
			}
			if scope != "once" && scope != "always" {
				return decisionAnswer{}, "", ErrInvalid
			}
			return decisionAnswer{Decision: "approve", ApprovalScope: scope}, "answered", nil
		}
		if command.Decision != "deny" || command.ApprovalScope != "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		return decisionAnswer{Decision: "deny", Comment: command.Comment}, "denied", nil
	case DecisionKindRoomCreation:
		if command.Decision == "approve" && command.Comment == "" {
			return decisionAnswer{Decision: "approve"}, "succeeded", nil
		}
		if command.Decision != "deny" || command.Comment == "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		return decisionAnswer{Decision: "deny", Comment: command.Comment}, "denied", nil
	case DecisionKindExternalAccessRequest:
		if command.Decision == "approve" && command.Comment == "" {
			return decisionAnswer{Decision: "approve"}, "succeeded", nil
		}
		if command.Decision == "deny" {
			return decisionAnswer{Decision: "deny", Comment: command.Comment}, "denied", nil
		}
		return decisionAnswer{}, "", ErrInvalid
	case DecisionKindCliActionConfirmation:
		if command.Remember || command.ApprovalScope != "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		if command.Decision != "approve" && command.Decision != "deny" || command.Decision == "approve" && command.Comment != "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		status := "denied"
		if command.Decision == "approve" {
			status = "approved"
		}
		return decisionAnswer{Decision: command.Decision, Comment: command.Comment}, status, nil
	case DecisionKindConnectorWrite, DecisionKindAgentChange, DecisionKindRuntimePermission:
		if command.Decision != "approve" && command.Decision != "deny" || command.Decision == "approve" && command.Comment != "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		if command.Remember {
			if !validateRememberForDecision(kind, view, command.Decision) {
				return decisionAnswer{}, "", ErrInvalid
			}
		}
		if command.ApprovalScope != "" {
			if kind != DecisionKindRuntimePermission || command.Decision != "approve" {
				return decisionAnswer{}, "", ErrInvalid
			}
			switch command.ApprovalScope {
			case "once":
			case "task", "always":
				var stored RuntimePermissionCard
				if err := json.Unmarshal(view, &stored); err != nil || stored.ComputerApp == nil || strings.TrimSpace(stored.ComputerApp.BundleID) == "" {
					return decisionAnswer{}, "", ErrInvalid
				}
				if command.ApprovalScope == "always" && (!stored.ComputerApp.CanRemember || strings.TrimSpace(stored.ComputerApp.ComputerID) == "") {
					return decisionAnswer{}, "", ErrInvalid
				}
			default:
				return decisionAnswer{}, "", ErrInvalid
			}
		}
		status := "denied"
		if command.Decision == "approve" {
			status = "approved"
		}
		return decisionAnswer{Decision: command.Decision, Comment: command.Comment, Remember: command.Remember, ApprovalScope: command.ApprovalScope}, status, nil
	default:
		return decisionAnswer{}, "", ErrInvalid
	}
}

// DecideDecision records the decision owner's answer. An approved Connector
// write or Agent change runs, and its Agent hears the result, in the
// decision.run job; every other answer reaches its Agent in this transaction,
// or through that job for a delegated Task's AlterEgo.
func (s *Service) DecideDecision(
	ctx context.Context,
	accountID, decisionID string,
	command DecisionAnswerCommand,
) (CreateResult, error) {
	return s.DecideDecisionWithTxGuard(ctx, accountID, decisionID, command, nil)
}

// DecideDecisionWithTxGuard records the decision owner's answer and runs txGuard
// inside the decision transaction before applying any state mutation so callers
// can lock and re-verify external channel bindings atomically.
func (s *Service) DecideDecisionWithTxGuard(
	ctx context.Context,
	accountID, decisionID string,
	command DecisionAnswerCommand,
	txGuard func(context.Context, *store.Queries) error,
) (CreateResult, error) {
	if strings.TrimSpace(accountID) == "" {
		return CreateResult{}, ErrForbidden
	}
	if strings.TrimSpace(decisionID) == "" || command.ExpectedVersion < 1 || HasInvalidDecisionCommandStrings(decisionID, command) {
		return CreateResult{}, ErrInvalid
	}
	if command.Decision == "skipped" && s.browserConnectionSkipper() != nil {
		if err := s.skipBrowserConnectionBeforeDecision(ctx, s.pool, accountID, decisionID, command); err != nil {
			return CreateResult{}, err
		}
	}
	return s.decideCard(ctx, &decisionAnswerStep{
		service: s, id: decisionID, command: command, accountID: accountID, txGuard: txGuard,
	})
}

// decisionAnswerStep is an answer decideCard records.
type decisionAnswerStep struct {
	service   *Service
	id        string
	command   DecisionAnswerCommand
	accountID string
	txGuard   func(context.Context, *store.Queries) error
	authority store.GetDecisionAuthorityRow
}

// authorizeDecisionAuthority checks whether the caller named by authority is
// allowed to decide the card. Only the decision owner decides a card, except a
// workspace-visible Agent's Room creation which any Room member may decide.
func authorizeDecisionAuthority(authority store.GetDecisionAuthorityRow) error {
	if authority.CallerActorID == "" || authority.DeciderActorID == "" {
		return ErrForbidden
	}
	if authority.CallerActorID != authority.DeciderActorID &&
		(authority.Kind != DecisionKindRoomCreation || authority.RequesterVisibilityScope != "workspace") {
		return ErrForbidden
	}
	return nil
}

// authorize lets any member of the card's Room see the card; only its
// decision owner decides it, or any member a Room creation that an Agent
// visible to the whole workspace asked for.
// It locks the decision and card rows and returns ErrNotFound for a caller who
// cannot see the card, ErrForbidden for one who may not decide it.
func (d *decisionAnswerStep) authorize(ctx context.Context, queries *store.Queries) error {
	if strings.TrimSpace(d.accountID) == "" {
		return ErrForbidden
	}
	authority, err := queries.GetDecisionAuthority(ctx, store.GetDecisionAuthorityParams{AccountID: d.accountID, DecisionID: d.id})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if err := authorizeDecisionAuthority(authority); err != nil {
		return err
	}
	d.authority = authority
	return nil
}

// apply refuses an answer the card no longer takes, records it, and hands it
// off as its kind does.
func (d *decisionAnswerStep) apply(ctx context.Context, tx pgx.Tx, queries *store.Queries) (decisionOutcome, error) {
	authority := d.authority
	var runtime decisionRuntimeRequest
	if err := json.Unmarshal(authority.Request, &runtime); err != nil {
		return decisionOutcome{}, err
	}
	// A native question's answer must still reach its Run; a permission card
	// outlives the Run that asked.
	if authority.Kind == DecisionKindQuestion && len(runtime.Runtime) > 0 {
		if err := requireRuntimeRun(ctx, tx, runtime.Runtime); err != nil {
			return decisionOutcome{}, err
		}
	}
	// An authorization in progress can only be cancelled.
	if authority.CardVersion != d.command.ExpectedVersion || !authority.Open ||
		authority.Status == "authorizing" && d.command.Decision != "deny" {
		return decisionOutcome{}, ErrConflict
	}
	answer, status, err := normalizeDecisionAnswer(authority.Kind, authority.View, d.command)
	if err != nil {
		return decisionOutcome{}, err
	}
	updatedRequest, updatedView, err := verifyAndApplyAnswerPayloadLock(d.service.draftEditor(), authority, d.command, &answer)
	if err != nil {
		return decisionOutcome{}, err
	}
	encoded, err := json.Marshal(answer)
	if err != nil {
		return decisionOutcome{}, err
	}
	// lifetime restarts the card's clock at the decision: an approved Runtime
	// permission lapses, an authorization in progress expires. Persistent
	// "always" grants clear expires_at so the card never flips to expired.
	var lifetime float64
	var clearExpiry bool
	switch {
	case authority.Kind == DecisionKindRuntimePermission && status == "approved":
		if answer.ApprovalScope == "always" {
			clearExpiry = true
			var stored RuntimePermissionCard
			if err := json.Unmarshal(authority.View, &stored); err != nil || stored.ComputerApp == nil ||
				strings.TrimSpace(stored.ComputerApp.BundleID) == "" || strings.TrimSpace(stored.ComputerApp.ComputerID) == "" {
				return decisionOutcome{}, ErrInvalid
			}
			computerID := strings.TrimSpace(stored.ComputerApp.ComputerID)
			var computerOwnerActorID string
			err := tx.QueryRow(ctx, `SELECT owner_actor_id FROM local_computers
				WHERE computer_id=$1 AND owner_tenant_id=$2 AND status <> 'removed' FOR SHARE`,
				computerID, authority.TenantID).Scan(&computerOwnerActorID)
			if errors.Is(err, pgx.ErrNoRows) {
				return decisionOutcome{}, ErrNotFound
			}
			if err != nil {
				return decisionOutcome{}, err
			}
			if computerOwnerActorID != authority.CallerActorID {
				return decisionOutcome{}, ErrForbidden
			}
			bundleID := strings.ToLower(strings.TrimSpace(stored.ComputerApp.BundleID))
			if utf8.RuneCountInString(bundleID) > 255 {
				return decisionOutcome{}, ErrInvalid
			}
			appName := strings.TrimSpace(stored.ComputerApp.AppName)
			if appName == "" {
				appName = strings.TrimSpace(stored.ComputerApp.BundleID)
			}
			if utf8.RuneCountInString(appName) > 200 {
				appName = string([]rune(appName)[:200])
			}
			if _, err := tx.Exec(ctx, `INSERT INTO local_computer_app_grants(
				id, tenant_id, computer_id, owner_actor_id, agent_actor_id, bundle_id, app_name, status
			) VALUES($1,$2,$3,$4,$5,$6,$7,'active')
			ON CONFLICT (tenant_id, computer_id, agent_actor_id, lower(bundle_id)) WHERE status='active'
			DO UPDATE SET app_name=EXCLUDED.app_name, updated_at=clock_timestamp()`,
				idgen.New("local_computer_app_grant"), authority.TenantID, computerID,
				computerOwnerActorID, authority.RequestedByActorID, bundleID, appName); err != nil {
				return decisionOutcome{}, err
			}
		} else {
			lifetime = runtimePermissionApprovalTTL.Seconds()
		}
	case authority.Kind == DecisionKindConnectorWrite && answer.Decision == "approve" && answer.Remember:
		var writeRequest ConnectorWriteRequest
		if err := json.Unmarshal(authority.Request, &writeRequest); err != nil || writeRequest.ConnectionID == "" {
			return decisionOutcome{}, ErrInvalid
		}
		connections := d.service.connectionAuthorizer()
		if connections == nil {
			return decisionOutcome{}, errors.New("connection authorizer is not configured")
		}
		if err := connections.SetAgentConnectionWritePolicyInTx(ctx, tx, d.accountID, writeRequest.ConnectionID, authority.RequestedByActorID, "always_allow"); err != nil {
			var kindErr interface{ ExternalSourceErrorKind() string }
			if errors.As(err, &kindErr) {
				switch kindErr.ExternalSourceErrorKind() {
				case "not_found":
					return decisionOutcome{}, ErrForbidden
				case "not_active":
					return decisionOutcome{}, ErrConflict
				case "invalid":
					return decisionOutcome{}, ErrInvalid
				}
			}
			return decisionOutcome{}, err
		}
	case authority.Kind == DecisionKindConnectionAuth && answer.Decision == "approve":
		if status, err = d.service.beginConnectionAuthorization(ctx, tx, authority, answer.ConnectionID, d.accountID, answer.Remember); err != nil {
			return decisionOutcome{}, err
		}
		if status == "authorizing" {
			lifetime = connectionAuthorizationTTL.Seconds()
		}
	case authority.Kind == DecisionKindCliActionConfirmation:
		if authority.RequestedByActorID == authority.DeciderActorID {
			if authority.CallerActorID != authority.DeciderActorID {
				return decisionOutcome{}, ErrForbidden
			}
			var cliReq CliActionConfirmationRequest
			if err := json.Unmarshal(authority.Request, &cliReq); err != nil {
				return decisionOutcome{}, ErrInvalid
			}
			if cliReq.ActionCode != HumanInitiatedCliActionCodeMcpToolsBaselineApprove ||
				strings.TrimSpace(cliReq.ComputerID) == "" ||
				cliReq.SponsorActorID != authority.DeciderActorID {
				return decisionOutcome{}, ErrForbidden
			}
			if err := verifyHumanCliActionOwnership(ctx, tx, authority.TenantID, authority.DeciderActorID, cliReq.ComputerID); err != nil {
				return decisionOutcome{}, err
			}
		} else {
			var sponsorActorID string
			err := tx.QueryRow(ctx, `SELECT COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id) FROM agent_registrations
 WHERE actor_id=$1 AND tenant_id=$2 AND status='active'`,
				authority.RequestedByActorID, authority.TenantID).Scan(&sponsorActorID)
			if errors.Is(err, pgx.ErrNoRows) {
				return decisionOutcome{}, ErrNotFound
			}
			if err != nil {
				return decisionOutcome{}, err
			}
			if authority.CallerActorID != sponsorActorID || authority.DeciderActorID != sponsorActorID {
				return decisionOutcome{}, ErrForbidden
			}
		}
	case authority.Kind == DecisionKindExternalAccessRequest:
		outcomeText, err := applyExternalAccessRequestDecision(ctx, tx, queries, authority, answer)
		if err != nil {
			return decisionOutcome{}, err
		}
		resultJSON, err := json.Marshal(decisionStoredResult{Outcome: outcomeText})
		if err != nil {
			return decisionOutcome{}, err
		}
		tag, err := tx.Exec(ctx, `UPDATE decisions SET status=$2, answer=$3, result=$4, decided_at=clock_timestamp(), decided_by_actor_id=$5,
 finished_at=clock_timestamp()
 WHERE id=$1 AND status='pending'`, d.id, status, encoded, resultJSON, authority.CallerActorID)
		if err != nil {
			return decisionOutcome{}, err
		}
		if tag.RowsAffected() == 0 {
			return decisionOutcome{}, ErrConflict
		}
		return decisionOutcome{status: status}, nil
	case authority.Kind == DecisionKindWebSiteAuth && answer.Decision == "approve":
		clearExpiry = true
		var stored webSiteAuthView
		if err := json.Unmarshal(authority.View, &stored); err != nil || stored.SiteDomain == "" {
			return decisionOutcome{}, ErrInvalid
		}
		if err := upsertWebSiteAuthorizationInTx(
			ctx, tx, authority.TenantID, authority.DeciderActorID, authority.RequestedByActorID,
			stored.SiteDomain, answer.ApprovalScope,
		); err != nil {
			return decisionOutcome{}, err
		}
	}
	expiresAt, err := updateDecisionAnswerRow(
		ctx, tx, d.id, status, encoded, lifetime, authority.CallerActorID, clearExpiry, updatedRequest, updatedView,
	)
	if err != nil {
		return decisionOutcome{}, err
	}
	switch {
	case status == "authorizing":
		// The OAuth the Human started settles the card, or it expires.
		return decisionOutcome{status: status}, jobs.InsertTx(ctx, tx, DecisionExpireArgs{DecisionID: d.id}, &river.InsertOpts{ScheduledAt: expiresAt.Time})
	case authority.Kind == DecisionKindRoomCreation:
		out, err := d.roomCreationOutcome(ctx, tx, queries, answer)
		out.status = status
		return out, err
	case authority.Kind == DecisionKindProfileSetupApps || authority.Kind == DecisionKindProfileSetupWebSearch || authority.Kind == DecisionKindProfileSetupSources:
		// An AnotherMe setup card answers with visible Messages, never a handoff.
		messages, err := d.service.profileSetupOutcome(ctx, tx, queries, authority, answer, d.accountID, d.id)
		return decisionOutcome{status: status, messages: messages}, err
	case isNonBlockingSearchKeyTip(authority.Kind, authority.View):
		// Non-blocking search_key tip cards update card state only and never
		// wake or notify any Agent.
		return decisionOutcome{status: status}, nil
	case decisionRuns(authority.Kind) || authority.AlterEgoTaskID != "" || runtime.Herdr != nil || runtime.HerdrCore != nil:
		// The run job runs the approved request, hands the answer off to a
		// delegated Task's AlterEgo, or delivers a herdr / herdr-core answer.
		return decisionOutcome{status: status}, d.service.insertJobTx(ctx, tx, jobs.DecisionRunArgs{DecisionID: d.id}, nil)
	}
	text, err := decisionNoticeText(d.id, decisionRecord{Kind: authority.Kind, Status: status, View: authority.View, Answer: encoded})
	if err != nil {
		return decisionOutcome{}, err
	}
	handoff, err := decisionHandoff(ctx, queries, d.id, authority.TenantID, authority.RoomID, authority.MessageID,
		authority.DeciderActorID, authority.RequestedByActorID, " "+text)
	if err != nil {
		return decisionOutcome{}, err
	}
	return decisionOutcome{status: status, messages: []messagecreation.Persisted{handoff}}, nil
}

// RunDecision runs an approved decision once its executor allows, records the
// result, and hands it off. It returns the notice for a delegated Task's
// AlterEgo, which the caller delivers.
func (s *Service) RunDecision(ctx context.Context, decisionID string) (DecisionNotice, error) {
	notice, _, _, handOffErr, runErr := s.runDecisionWithOutcome(ctx, decisionID)
	if handOffErr != nil {
		return DecisionNotice{}, handOffErr
	}
	return notice, runErr
}

func (s *Service) runDecisionWithOutcome(ctx context.Context, decisionID string) (DecisionNotice, DecisionCleanupOutcome, string, error, error) {
	endRun := s.beginActiveDecisionRun(decisionID)
	defer endRun()
	if handled, err := s.deliverHerdrAnswer(ctx, decisionID); handled || err != nil {
		return DecisionNotice{}, DecisionCleanupOutcomeSkipped, "", nil, err
	}
	if handled, err := s.deliverHerdrCoreAnswer(ctx, decisionID); handled || err != nil {
		return DecisionNotice{}, DecisionCleanupOutcomeSkipped, "", nil, err
	}
	claim, executor, run, err := s.claimDecision(ctx, decisionID)
	if errors.Is(err, ErrNotFound) {
		return DecisionNotice{}, DecisionCleanupOutcomeSkipped, "", nil, nil
	}
	if err != nil {
		return DecisionNotice{}, DecisionCleanupOutcomeSkipped, "", nil, err
	}
	var (
		cleanupOutcome = DecisionCleanupOutcomeSkipped
		cleanupErr     error
		finalStatus    = claim.Status
	)
	if run {
		if notice, ok, lockErr := s.checkClaimedDecisionPayloadLock(ctx, decisionID, claim); !ok {
			return notice, DecisionCleanupOutcomeSkipped, "failed", nil, lockErr
		}
		result, err := executor.Run(ctx, claim)
		if err != nil {
			return DecisionNotice{}, DecisionCleanupOutcomeSkipped, claim.Status, nil, err
		}
		out, err := s.finishDecisionWithCleanup(ctx, claim, NormalizeApprovedNoOp(result))
		if err != nil {
			return DecisionNotice{}, DecisionCleanupOutcomeSkipped, claim.Status, nil, err
		}
		cleanupOutcome, finalStatus, cleanupErr = out.cleanupOutcome, out.finalStatus, out.cleanupErr
		if out.ownershipLost && isSkillPublishView(claim.Kind, claim.View) {
			return DecisionNotice{}, cleanupOutcome, finalStatus, nil, cleanupErr
		}
		if out.handedOffInTx {
			return out.notice, cleanupOutcome, finalStatus, nil, cleanupErr
		}
	} else if isTerminalCleanupStatus(claim.Status) &&
		shouldRunDecisionCleanup(claim.Kind, claim.Status, claim.View, claim.Request, claim.Answer) {
		cleanupOutcome, cleanupErr = s.runDecisionCleanup(ctx, claim.Kind, claim.TenantID, claim.ID, claim.Status, claim.Request)
		if cleanupOutcome == DecisionCleanupOutcomeReconciled {
			finalStatus = "succeeded"
		}
		// Never emit a definitive "not applied" notice for an already-failed
		// Skill publish row while cleanup/replay verification was deferred.
		if cleanupErr != nil && claim.Status == "failed" && isSkillPublishView(claim.Kind, claim.View) {
			return DecisionNotice{}, cleanupOutcome, finalStatus, nil, cleanupErr
		}
	}
	notice, handOffErr := s.HandOffDecision(ctx, decisionID)
	if handOffErr != nil {
		return DecisionNotice{}, cleanupOutcome, finalStatus, handOffErr, cleanupErr
	}
	if cleanupOutcome == DecisionCleanupOutcomeReconciled && notice.AlterEgoTaskID == "" {
		_ = s.MarkReconciledNoticeDelivered(ctx, decisionID)
	}
	return notice, cleanupOutcome, finalStatus, nil, cleanupErr
}

// claimDecision marks an approved decision executing before its executor runs
// it. A decision found still executing stopped midway: an executor that
// declares Rerun runs it again; otherwise it ends unknown and never runs. A
// kind without an executor is only handed off.
func (s *Service) claimDecision(ctx context.Context, decisionID string) (ClaimedDecision, DecisionExecutor, bool, error) {
	tx, err := s.beginTx(ctx)
	if err != nil {
		return ClaimedDecision{}, DecisionExecutor{}, false, err
	}
	defer tx.Rollback(ctx)
	claim := ClaimedDecision{ID: decisionID}
	var status string
	err = tx.QueryRow(ctx, `SELECT kind, tenant_id, room_id, requested_by_actor_id, decider_actor_id, request, status, view, answer
 FROM decisions WHERE id=$1 FOR UPDATE`, decisionID).Scan(
		&claim.Kind, &claim.TenantID, &claim.RoomID, &claim.RequestedByActorID, &claim.DeciderActorID, &claim.Request, &status, &claim.View, &claim.Answer)
	if errors.Is(err, pgx.ErrNoRows) {
		return ClaimedDecision{}, DecisionExecutor{}, false, ErrNotFound
	}
	if err != nil {
		return ClaimedDecision{}, DecisionExecutor{}, false, err
	}
	claim.Status = status
	if !decisionRuns(claim.Kind) || status != "approved" && status != "executing" {
		return claim, DecisionExecutor{}, false, nil
	}
	executor, found := s.decisionExecutor(claim.Kind)
	if !found || executor.Run == nil {
		return ClaimedDecision{}, DecisionExecutor{}, false, fmt.Errorf("no executor for decision kind %q", claim.Kind)
	}
	run := status == "approved" || executor.Rerun
	if run {
		claim.ClaimToken = idgen.New("claim")
		claim.Status = "executing"
		_, err = tx.Exec(ctx, `UPDATE decisions SET status='executing', result=jsonb_build_object('claim_token', $2::text) WHERE id=$1`, decisionID, claim.ClaimToken)
	} else {
		claim.Status = "unknown"
		_, err = tx.Exec(ctx, `UPDATE decisions SET status='unknown', finished_at=clock_timestamp(),
 result=jsonb_build_object('outcome', 'TeamHub stopped while running this request, so it may have taken effect.')
 WHERE id=$1`, decisionID)
	}
	if err != nil {
		return ClaimedDecision{}, DecisionExecutor{}, false, err
	}
	return claim, executor, run, tx.Commit(ctx)
}

func encodeDecisionStoredResult(result DecisionResult) ([]byte, error) {
	stored := map[string]any{"outcome": truncateText(result.Outcome, 2000)}
	if code := strings.TrimSpace(result.OutcomeCode); code != "" {
		stored["outcome_code"] = code
	}
	if reason := strings.TrimSpace(result.OutcomeReasonCode); reason != "" {
		stored["outcome_reason_code"] = reason
	}
	if fs := strings.TrimSpace(result.FenceStatus); fs != "" {
		stored["fence_status"] = fs
		if fs == "pending" {
			stored["had_pending_confirmation"] = true
		}
	}
	if result.Data != nil {
		stored["data"] = result.Data
	}
	return json.Marshal(stored)
}

type finishDecisionOutcome struct {
	cleanupOutcome DecisionCleanupOutcome
	finalStatus    string
	ownershipLost  bool
	handedOffInTx  bool
	notice         DecisionNotice
	cleanupErr     error
}

// finishDecision records how a claimed run ended and triggers post-commit
// cleanup when the decision terminates in failed status without taking effect.
func (s *Service) finishDecision(ctx context.Context, claim ClaimedDecision, result DecisionResult) error {
	out, err := s.finishDecisionWithCleanup(ctx, claim, NormalizeApprovedNoOp(result))
	if err != nil {
		return err
	}
	return out.cleanupErr
}

func (s *Service) finishDecisionWithCleanup(ctx context.Context, claim ClaimedDecision, result DecisionResult) (finishDecisionOutcome, error) {
	if result.Status != "succeeded" && result.Status != "failed" && result.Status != "unknown" {
		return finishDecisionOutcome{}, ErrInvalid
	}
	encoded, err := encodeDecisionStoredResult(result)
	if err != nil {
		return finishDecisionOutcome{}, err
	}
	tx, err := s.beginTx(ctx)
	if err != nil {
		return finishDecisionOutcome{}, err
	}
	defer tx.Rollback(ctx)

	var (
		isRoomSkillFailure bool
		dbMessageID        string
	)
	if s.pool != nil && result.Status == "failed" && isSkillPublishView(claim.Kind, claim.View) {
		var dbRoomID string
		if err := tx.QueryRow(ctx, `SELECT room_id, message_id, alter_ego_task_id IS NULL FROM decisions WHERE id=$1`, claim.ID).Scan(&dbRoomID, &dbMessageID, &isRoomSkillFailure); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return finishDecisionOutcome{}, err
		}
		if isRoomSkillFailure && dbRoomID != "" {
			// Follow canonical lock order (room-membership -> decisions ->
			// message_cards -> unified-agent-skill-policy -> rooms) so a
			// contended message_cards row never blocks while holding the
			// tenant-wide Skill policy shared lock.
			if err := store.New(tx).AcquireAdvisoryTransactionLock(ctx, "room-membership|"+dbRoomID); err != nil {
				return finishDecisionOutcome{}, err
			}
		}
	}

	cleanupView, cleanupRequest, cleanupAnswer := claim.View, claim.Request, claim.Answer
	if result.Status == "failed" {
		if reconciler := s.decisionFailureReconciler(claim.Kind); reconciler != nil {
			var (
				currentStatus string
				dbClaimToken  string
				dbView        json.RawMessage
				dbRequest     json.RawMessage
				dbAnswer      json.RawMessage
			)
			err = tx.QueryRow(ctx, `SELECT status, coalesce(result->>'claim_token', ''), view, request, answer FROM decisions WHERE id=$1 FOR UPDATE`, claim.ID).Scan(
				&currentStatus, &dbClaimToken, &dbView, &dbRequest, &dbAnswer,
			)
			if errors.Is(err, pgx.ErrNoRows) {
				return finishDecisionOutcome{ownershipLost: true}, nil
			}
			if err != nil {
				return finishDecisionOutcome{}, err
			}
			if currentStatus != "executing" {
				return finishDecisionOutcome{finalStatus: currentStatus, ownershipLost: true}, nil
			}
			if claim.ClaimToken != "" && dbClaimToken != claim.ClaimToken {
				return finishDecisionOutcome{finalStatus: currentStatus, ownershipLost: true}, nil
			}
			if isRoomSkillFailure && dbMessageID != "" {
				// Acquire message_cards FOR UPDATE BEFORE reconciler acquires
				// AcquireUnifiedSkillPolicySharedLock so card-row contention
				// never holds the tenant-wide policy lock.
				var cardLocked int
				if cardErr := tx.QueryRow(ctx, `SELECT 1 FROM message_cards WHERE message_id=$1 FOR UPDATE`, dbMessageID).Scan(&cardLocked); cardErr != nil && !errors.Is(cardErr, pgx.ErrNoRows) {
					return finishDecisionOutcome{finalStatus: currentStatus}, cardErr
				}
			}
			claimForReconcile := claim
			if len(dbView) > 0 {
				cleanupView = dbView
				claimForReconcile.View = dbView
			}
			if len(dbRequest) > 0 {
				cleanupRequest = dbRequest
				claimForReconcile.Request = dbRequest
			}
			if len(dbRequest) > 0 {
				cleanupAnswer = dbAnswer
				claimForReconcile.Answer = dbAnswer
			}
			reconciled, ok, reconcileErr := reconciler(ctx, tx, claimForReconcile)
			if reconcileErr != nil {
				return finishDecisionOutcome{finalStatus: currentStatus}, reconcileErr
			}
			if ok {
				if reconciled.Status == "succeeded" {
					result = reconciled
					encoded, err = encodeDecisionStoredResult(result)
					if err != nil {
						return finishDecisionOutcome{finalStatus: currentStatus}, err
					}
				} else if strings.TrimSpace(reconciled.FenceStatus) != "" {
					result.FenceStatus = strings.TrimSpace(reconciled.FenceStatus)
					encoded, err = encodeDecisionStoredResult(result)
					if err != nil {
						return finishDecisionOutcome{finalStatus: currentStatus}, err
					}
				}
			}
		}
	}
	var rowsAffected int64
	if claim.ClaimToken != "" {
		tag, execErr := tx.Exec(ctx, `UPDATE decisions SET status=$2, result=$3, finished_at=clock_timestamp()
 WHERE id=$1 AND status='executing' AND coalesce(result->>'claim_token', '')=$4`,
			claim.ID, result.Status, encoded, claim.ClaimToken)
		err, rowsAffected = execErr, tag.RowsAffected()
	} else {
		tag, execErr := tx.Exec(ctx, `UPDATE decisions SET status=$2, result=$3, finished_at=clock_timestamp()
 WHERE id=$1 AND status='executing'`, claim.ID, result.Status, encoded)
		err, rowsAffected = execErr, tag.RowsAffected()
	}
	if err != nil {
		return finishDecisionOutcome{}, err
	}
	if rowsAffected == 0 {
		return finishDecisionOutcome{ownershipLost: true}, nil
	}
	if result.Announce != nil && result.Status == "succeeded" {
		if err := result.Announce(ctx, store.New(tx)); err != nil {
			return finishDecisionOutcome{}, err
		}
	}
	var (
		handedOffInTx bool
		inTxNotice    DecisionNotice
	)
	if isRoomSkillFailure && result.Status == "failed" && result.FenceStatus == "pending" {
		// Atomically commit failed/pending AND occupy BASE's original Room
		// handoff ID (or record room_deleted skip) in the same transaction.
		// If locking message_cards or publishing fails, rollback keeps the
		// decision executing so BASE can never claim an unoccupied originalID.
		notice, _, handOffErr := handOffDecisionInTxWithOptions(ctx, tx, claim.ID, true)
		if handOffErr != nil {
			return finishDecisionOutcome{finalStatus: claim.Status}, handOffErr
		}
		handedOffInTx = true
		inTxNotice = notice
	}
	if err := tx.Commit(ctx); err != nil {
		return finishDecisionOutcome{}, err
	}
	var (
		cleanupOutcome = DecisionCleanupOutcomeSkipped
		cleanupErr     error
	)
	if result.Status == "failed" {
		// Refuse to run cleanup unless both the stored payload_digest AND an
		// explicit approval answer digest pass verification so a swapped or
		// empty-answer request can never delete another batch's staged objects.
		if shouldRunDecisionCleanup(claim.Kind, result.Status, cleanupView, cleanupRequest, cleanupAnswer) {
			cleanupOutcome, cleanupErr = s.runDecisionCleanup(ctx, claim.Kind, claim.TenantID, claim.ID, result.Status, cleanupRequest)
		}
	}
	return finishDecisionOutcome{
		cleanupOutcome: cleanupOutcome,
		finalStatus:    result.Status,
		handedOffInTx:  handedOffInTx,
		notice:         inTxNotice,
		cleanupErr:     cleanupErr,
	}, nil
}

// ExpireDecision expires a decision nobody made in time, or a connection
// authorization whose OAuth did not complete in time, and hands that off in
// the same transaction: a Room Agent is told there, an AlterEgo through
// decision.run. It reports whether this call expired the decision; one that
// another path ended, a stopped Task's approval or a swept connection
// authorization included, is left alone, because that path handed it off or
// meant to tell nobody. When the decision is not due yet it returns how long
// to wait.
//
// It acquires locks in the same canonical order as decideCard: the Room's
// membership advisory lock, the decision and card rows, then the Room row.
func (s *Service) ExpireDecision(ctx context.Context, decisionID string) (bool, time.Duration, error) {
	tx, err := s.beginTx(ctx)
	if err != nil {
		return false, 0, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	location, err := queries.LocateDecision(ctx, decisionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, 0, nil
	}
	if err != nil {
		return false, 0, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+location.RoomID); err != nil {
		return false, 0, err
	}
	var status string
	var remaining float64
	var kind, requestedByActorID, deciderActorID, alterEgoTaskID string
	var request json.RawMessage
	err = tx.QueryRow(ctx, `SELECT decision.status, extract(epoch FROM decision.expires_at-clock_timestamp())::float8,
 decision.kind, decision.request, decision.requested_by_actor_id, decision.decider_actor_id, coalesce(decision.alter_ego_task_id,'')::text
 FROM decisions decision
 JOIN message_cards card ON card.message_id=decision.message_id
 WHERE decision.id=$1 AND decision.expires_at IS NOT NULL FOR UPDATE OF decision, card`, decisionID).Scan(
		&status, &remaining, &kind, &request, &requestedByActorID, &deciderActorID, &alterEgoTaskID,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, 0, nil
	}
	if err != nil {
		return false, 0, err
	}
	switch {
	case status != "pending" && status != "authorizing":
		return false, 0, nil
	case remaining > 0:
		return false, time.Duration(remaining*float64(time.Second)) + time.Second, nil
	}
	if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: location.TenantID, RoomIds: []string{location.RoomID},
	}); err != nil {
		return false, 0, err
	}
	tag, err := tx.Exec(ctx, `UPDATE decisions SET status='expired', finished_at=clock_timestamp()
 WHERE id=$1 AND status IN ('pending','authorizing')`, decisionID)
	if err != nil {
		return false, 0, err
	}
	if tag.RowsAffected() == 0 {
		return false, 0, nil
	}
	alterEgo := alterEgoTaskID != ""
	if err := endSettledDecision(ctx, tx, decisionID, alterEgo); err != nil {
		return false, 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return false, 0, err
	}
	_, _ = s.runDecisionCleanup(ctx, kind, location.TenantID, decisionID, "expired", request)
	s.notifyDecisionSettled(ctx, DecisionSettledEvent{
		TenantID:           location.TenantID,
		DecisionID:         decisionID,
		Kind:               kind,
		RoomID:             location.RoomID,
		RequestedByActorID: requestedByActorID,
		DeciderActorID:     deciderActorID,
		AlterEgoTaskID:     alterEgoTaskID,
		Decision:           "expired",
		Status:             "expired",
	})
	return true, 0, nil
}

// decisionRecord is the stored decision the projection and notices read.
type decisionRecord = store.ListDecisionsByMessagesRow

// HandOffDecision refreshes an ended decision's card and tells the waiting
// Agent how it ended. A Room Agent is told by an @mention in the card's Room;
// a delegated Task's AlterEgo is not reading that Room, so its notice is
// returned. It does nothing while the decision has not ended; an approved
// Runtime permission has, for its Agent may retry now.
func (s *Service) HandOffDecision(ctx context.Context, decisionID string) (DecisionNotice, error) {
	notice, _, err := s.handOffDecisionWithOutcome(ctx, decisionID)
	return notice, err
}

func (s *Service) handOffDecisionWithOutcome(ctx context.Context, decisionID string) (DecisionNotice, roomHandoffOutcome, error) {
	tx, err := s.beginTx(ctx)
	if err != nil {
		return DecisionNotice{}, roomHandoffOutcomeNone, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	location, err := queries.LocateDecision(ctx, decisionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return DecisionNotice{}, roomHandoffOutcomeTerminalSkipped, nil
	}
	if err != nil {
		return DecisionNotice{}, roomHandoffOutcomeNone, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+location.RoomID); err != nil {
		return DecisionNotice{}, roomHandoffOutcomeNone, err
	}
	notice, outcome, err := handOffDecisionInTxWithOptions(ctx, tx, decisionID, s.pool != nil)
	if err != nil {
		return DecisionNotice{}, roomHandoffOutcomeNone, err
	}
	return notice, outcome, tx.Commit(ctx)
}

// handOffDecisionInTx is HandOffDecision in the caller's transaction. The
// caller holds the Room's membership advisory lock. Room Agent handoffs use a
// deterministic Message ID so retries never emit duplicate card advances or
// duplicate wake Messages.
func handOffDecisionInTx(ctx context.Context, tx pgx.Tx, decisionID string) (DecisionNotice, error) {
	notice, _, err := handOffDecisionInTxWithOptions(ctx, tx, decisionID, false)
	return notice, err
}

func handOffDecisionInTxWithOptions(ctx context.Context, tx pgx.Tx, decisionID string, recordRoomStatus bool) (DecisionNotice, roomHandoffOutcome, error) {
	var decision decisionRecord
	var notice DecisionNotice
	var roomLive bool
	err := tx.QueryRow(ctx, `SELECT decision.kind, decision.tenant_id, decision.room_id, decision.message_id,
 decision.requested_by_actor_id, decision.decider_actor_id, decision.status, decision.request, decision.view,
 decision.answer, decision.result, decision.alter_ego_task_id, coalesce(registration.agent_management_id, '')::text,
 (room.deletion_started_at IS NULL AND room.deleted_at IS NULL)::boolean
 FROM decisions decision
 JOIN message_cards card ON card.message_id=decision.message_id
 JOIN rooms room ON room.id=decision.room_id
 LEFT JOIN agent_registrations registration ON registration.actor_id=decision.requested_by_actor_id
  AND registration.tenant_id=decision.tenant_id
 WHERE decision.id=$1 FOR UPDATE OF decision, card`, decisionID).Scan(
		&decision.Kind, &decision.TenantID, &decision.RoomID, &decision.MessageID, &decision.RequestedByActorID,
		&decision.DeciderActorID, &decision.Status, &decision.Request, &decision.View, &decision.Answer, &decision.Result,
		&decision.AlterEgoTaskID, &notice.AgentManagementID, &roomLive)
	if errors.Is(err, pgx.ErrNoRows) {
		if recordRoomStatus {
			if skipErr := recordRoomNotificationSkippedInTx(ctx, tx, decisionID, "room_deleted"); skipErr != nil {
				return DecisionNotice{}, roomHandoffOutcomeNone, skipErr
			}
		}
		return DecisionNotice{}, roomHandoffOutcomeTerminalSkipped, nil
	}
	if err != nil {
		return DecisionNotice{}, roomHandoffOutcomeNone, err
	}
	notice.DecisionID = decisionID
	notice.Status = decisionNoticeStatus(decision.Status, decision.Result)
	notice.AlterEgoTaskID = decision.AlterEgoTaskID.String
	if !decisionEnded(decision.Status) && (decision.Kind != DecisionKindRuntimePermission || decision.Status != "approved") {
		return DecisionNotice{}, roomHandoffOutcomeNone, nil
	}
	if isUnverifiedSkillPublishFailed(decision.Kind, decision.View, decision.Result, decision.Status) {
		return DecisionNotice{}, roomHandoffOutcomeNone, nil
	}
	if notice.AlterEgoTaskID != "" && hasNotifiedDelegatedStatus(decision.Result, notice.Status) {
		return DecisionNotice{}, roomHandoffOutcomeAlreadyDelivered, nil
	}
	if decision.Kind == DecisionKindCliActionConfirmation && decision.RequestedByActorID == decision.DeciderActorID {
		if roomLive {
			queries := store.New(tx)
			if err := messagecreation.AdvanceCards(ctx, queries, decision.TenantID, decision.DeciderActorID, []string{decision.MessageID}); err != nil {
				return DecisionNotice{}, roomHandoffOutcomeNone, err
			}
		}
		return DecisionNotice{}, roomHandoffOutcomeNone, nil
	}
	if notice.AgentManagementID == "" {
		return DecisionNotice{}, roomHandoffOutcomeNone, nil
	}
	if isNonBlockingSearchKeyTip(decision.Kind, decision.View) {
		if roomLive {
			queries := store.New(tx)
			if err := messagecreation.AdvanceCards(ctx, queries, decision.TenantID, decision.DeciderActorID, []string{decision.MessageID}); err != nil {
				return DecisionNotice{}, roomHandoffOutcomeNone, err
			}
		}
		return DecisionNotice{}, roomHandoffOutcomeNone, nil
	}
	notice.Text, err = decisionNoticeText(decisionID, decision)
	if err != nil {
		return DecisionNotice{}, roomHandoffOutcomeNone, err
	}
	handoffMsgID := decisionHandoffMessageID(decisionID)
	usedOriginalID := true
	if notice.AlterEgoTaskID == "" && notice.Text != "" {
		if !roomLive {
			if recordRoomStatus && isSkillPublishView(decision.Kind, decision.View) {
				if skipErr := recordRoomNotificationSkippedInTx(ctx, tx, decisionID, "room_deleted"); skipErr != nil {
					return DecisionNotice{}, roomHandoffOutcomeNone, skipErr
				}
			}
			return notice, roomHandoffOutcomeTerminalSkipped, nil
		}
		targetID, isOriginalID, shouldPublish, resolveErr := resolveRoomHandoffPublishTarget(ctx, tx, decisionID, decision, notice.Status, recordRoomStatus)
		if resolveErr != nil {
			return DecisionNotice{}, roomHandoffOutcomeNone, resolveErr
		}
		if !shouldPublish {
			return notice, roomHandoffOutcomeAlreadyDelivered, nil
		}
		handoffMsgID = targetID
		usedOriginalID = isOriginalID
	}
	queries := store.New(tx)
	if roomLive {
		if err := messagecreation.AdvanceCards(ctx, queries, decision.TenantID, decision.DeciderActorID, []string{decision.MessageID}); err != nil {
			return DecisionNotice{}, roomHandoffOutcomeNone, err
		}
	}
	if notice.AlterEgoTaskID == "" && notice.Text != "" && roomLive {
		handoff, err := decisionHandoffWithID(ctx, queries, handoffMsgID, decision.TenantID, decision.RoomID, decision.MessageID,
			decision.DeciderActorID, decision.RequestedByActorID, " "+notice.Text)
		if err != nil {
			return DecisionNotice{}, roomHandoffOutcomeNone, err
		}
		if _, err := messagecreation.Publish(ctx, queries, handoff); err != nil {
			return DecisionNotice{}, roomHandoffOutcomeNone, err
		}
		if recordRoomStatus && isSkillPublishView(decision.Kind, decision.View) {
			originalStatus := ""
			if usedOriginalID {
				originalStatus = notice.Status
			}
			if err := recordRoomNotifiedStatusInTx(ctx, tx, decisionID, decision.Result, notice.Status, originalStatus); err != nil {
				return DecisionNotice{}, roomHandoffOutcomeNone, err
			}
		}
		return notice, roomHandoffOutcomeDelivered, nil
	}
	return notice, roomHandoffOutcomeNone, nil
}

func decisionEnded(status string) bool {
	return status != "pending" && status != "approved" && status != "executing" && status != "authorizing"
}

type decisionStoredResult struct {
	Outcome           string          `json:"outcome"`
	OutcomeCode       string          `json:"outcome_code,omitempty"`
	OutcomeReasonCode string          `json:"outcome_reason_code,omitempty"`
	FenceStatus       string          `json:"fence_status,omitempty"`
	Data              json.RawMessage `json:"data,omitempty"`
}

// decisionNoticeText tells the requesting Agent how its decision ended. It is
// empty when nobody waits to hear, including setup cards, Room creation,
// completed native questions, and Document access cards.
func decisionNoticeText(decisionID string, decision decisionRecord) (string, error) {
	var answer decisionAnswer
	if len(decision.Answer) > 0 {
		if err := json.Unmarshal(decision.Answer, &answer); err != nil {
			return "", err
		}
	}
	var result decisionStoredResult
	if len(decision.Result) > 0 {
		if err := json.Unmarshal(decision.Result, &result); err != nil {
			return "", err
		}
	}
	switch decision.Kind {
	case DecisionKindConnectorWrite:
		var view ConnectorWriteView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return "", err
		}
		return approvedNoOpNoticeOrFallback(decisionID, decision.Status, result, connectorWriteNoticeText(decisionID, view.Title, decision.Status, answer.Comment, result)), nil
	case DecisionKindAgentChange:
		var view AgentChangeView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return "", err
		}
		return approvedNoOpNoticeOrFallback(decisionID, decision.Status, result, agentChangeNoticeText(decisionID, view, decision.Status, answer.Comment, result)), nil
	case DecisionKindRuntimePermission:
		var view RuntimePermissionCard
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return "", err
		}
		return runtimePermissionNoticeText(decisionID, view, decision.Status, answer.Comment), nil
	case DecisionKindQuestion:
		if decision.Status != "answered" {
			return "", nil
		}
		var view questionView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return "", err
		}
		var request decisionRuntimeRequest
		if len(decision.Request) > 0 {
			if err := json.Unmarshal(decision.Request, &request); err != nil {
				return "", err
			}
		}
		if request.Herdr != nil {
			// The Agent hears a herdr answer once its delivery is recorded.
			delivery, err := herdrNoticeText(*request.Herdr, decision.Result)
			if err != nil || delivery == "" {
				return "", err
			}
			return questionNoticeText(decisionID, view, answer) + delivery, nil
		}
		if request.HerdrCore != nil {
			// The Agent hears a herdr-core answer once its delivery is recorded.
			delivery, err := herdrCoreNoticeText(*request.HerdrCore, decision.Result)
			if err != nil || delivery == "" {
				return "", err
			}
			return questionNoticeText(decisionID, view, answer) + delivery, nil
		}
		return questionNoticeText(decisionID, view, answer), nil
	case DecisionKindConnectionAuth:
		var view connectionView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return "", err
		}
		return connectionAuthNoticeText(decisionID, view, decision.Status, answer, decision.AlterEgoTaskID.Valid), nil
	case DecisionKindProviderKey:
		var view connectionView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return "", err
		}
		return providerKeyNoticeText(decisionID, view, decision.Status, decision.AlterEgoTaskID.Valid), nil
	case DecisionKindBrowserConnection:
		return browserConnectionNoticeText(decisionID, decision.Status, answer, decision.AlterEgoTaskID.Valid), nil
	case DecisionKindComputerPermission:
		var view computerPermissionView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return "", err
		}
		return computerPermissionNoticeText(decisionID, view, decision.Status), nil
	case DecisionKindSearchKey:
		return searchKeyNoticeText(decisionID, decision, answer, result)
	case DecisionKindCliActionConfirmation:
		var view CliActionConfirmationView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return "", err
		}
		return cliActionConfirmationNoticeText(decisionID, view, decision.Status, answer.Comment, result), nil
	case DecisionKindSecureForm:
		return secureFormNoticeText(decisionID, decision.View, decision.Status, answer, decision.AlterEgoTaskID.Valid), nil
	case DecisionKindWebSiteAuth:
		var view webSiteAuthView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return "", err
		}
		return webSiteAuthNoticeText(decisionID, view, decision.Status, answer, decision.AlterEgoTaskID.Valid), nil
	case DecisionKindProfileSetupApps, DecisionKindProfileSetupWebSearch, DecisionKindProfileSetupSources, DecisionKindRoomCreation, DecisionKindExternalAccessRequest:
		return "", nil
	default:
		return "", fmt.Errorf("unsupported decision kind %q", decision.Kind)
	}
}

// deniedNotice is the shared ending of a denial notice.
func deniedNotice(text, comment string) string {
	if comment != "" {
		text += "\nReason: " + comment
	}
	return text + "\nDo not try to achieve the same effect another way."
}

// decisionCard is the projection of a decision card.
type decisionCard struct {
	CardType          string          `json:"card_type"`
	Intent            string          `json:"intent"`
	Version           int64           `json:"version"`
	DecisionOwner     cardActor       `json:"decision_owner"`
	Requester         cardActor       `json:"requester"`
	DecisionID        string          `json:"decision_id"`
	Kind              string          `json:"kind"`
	Title             string          `json:"title"`
	Status            string          `json:"status"`
	Outcome           string          `json:"outcome,omitempty"`
	OutcomeCode       string          `json:"outcome_code,omitempty"`
	OutcomeReasonCode string          `json:"outcome_reason_code,omitempty"`
	ExpiresAt         *time.Time      `json:"expires_at,omitempty"`
	PayloadDigest     string          `json:"payload_digest,omitempty"`
	TriggerSource     string          `json:"trigger_source,omitempty"`
	Answer            *decisionAnswer `json:"answer,omitempty"`
	DecidedBy         *cardActor      `json:"decided_by,omitempty"`
	DecidedAt         *time.Time      `json:"decided_at,omitempty"`
	// Exactly the view named by Kind is set; both AnotherMe setup kinds use
	// ProfileSetup.
	ConnectorWrite        json.RawMessage `json:"connector_write,omitempty"`
	AgentChange           json.RawMessage `json:"agent_change,omitempty"`
	Question              json.RawMessage `json:"question,omitempty"`
	RuntimePermission     json.RawMessage `json:"runtime_permission,omitempty"`
	ProfileSetup          json.RawMessage `json:"profile_setup,omitempty"`
	ConnectionAuth        json.RawMessage `json:"connection_auth,omitempty"`
	ProviderKey           json.RawMessage `json:"provider_key,omitempty"`
	BrowserConnection     json.RawMessage `json:"browser_connection,omitempty"`
	RoomCreation          json.RawMessage `json:"room_creation,omitempty"`
	ComputerPermission    json.RawMessage `json:"computer_permission,omitempty"`
	SearchKey             json.RawMessage `json:"search_key,omitempty"`
	ExternalAccessRequest json.RawMessage `json:"external_access_request,omitempty"`
	CliActionConfirmation json.RawMessage `json:"cli_action_confirmation,omitempty"`
	SecureForm            json.RawMessage `json:"secure_form,omitempty"`
	WebSiteAuth           json.RawMessage `json:"web_site_auth,omitempty"`
}

// encodeDecisionCard projects one decision card. decidedBy is the Human who
// decided it.
func encodeDecisionCard(
	record store.MessageCard, decider, requester store.Actor, decidedBy *store.Actor,
	decision decisionRecord,
) (json.RawMessage, error) {
	card := decisionCard{
		CardType: record.CardType, Intent: record.Intent, Version: record.Version,
		DecisionOwner: cardActorValue(decider), Requester: cardActorValue(requester),
		DecisionID: decision.ID, Kind: decision.Kind, Status: decision.Status,
	}
	if decision.ExpiresAt.Valid {
		expiresAt := decision.ExpiresAt.Time
		card.ExpiresAt = &expiresAt
	}
	populateDecisionCardPayloadMeta(&card, decision)
	var err error
	switch decision.Kind {
	case DecisionKindConnectorWrite:
		var view ConnectorWriteView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title, card.ConnectorWrite = view.Title, decision.View
	case DecisionKindAgentChange:
		var view AgentChangeView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title, card.AgentChange = agentChangeTitle(view), decision.View
	case DecisionKindRuntimePermission:
		var view RuntimePermissionCard
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title = view.Title
		if card.RuntimePermission, err = runtimePermissionCardView(decision.ID, decision.View); err != nil {
			return nil, err
		}
	case DecisionKindQuestion, DecisionKindProfileSetupApps, DecisionKindProfileSetupWebSearch, DecisionKindProfileSetupSources:
		var view openingView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title = view.Prompt
		if decision.Kind == DecisionKindQuestion {
			card.Question, err = json.Marshal(struct {
				Questions []DecisionQuestion `json:"questions"`
			}{view.Questions})
		} else {
			card.ProfileSetup, err = json.Marshal(struct {
				Apps              []string `json:"apps,omitempty"`
				MoreApps          []string `json:"more_apps,omitempty"`
				WebSearchBackends []string `json:"web_search_backends,omitempty"`
			}{view.Apps, view.MoreApps, view.WebSearchBackends})
		}
		if err != nil {
			return nil, err
		}
	case DecisionKindConnectionAuth, DecisionKindBrowserConnection:
		var view connectionView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title = view.Prompt
		if card.ConnectionAuth, card.BrowserConnection, err = connectionCardView(decision.Kind, view, decision.Answer); err != nil {
			return nil, err
		}
	case DecisionKindProviderKey:
		var view connectionView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title = view.Prompt
		if card.ProviderKey, err = json.Marshal(struct {
			AppKey string `json:"app_key,omitempty"`
		}{view.AppKey}); err != nil {
			return nil, err
		}
	case DecisionKindRoomCreation:
		if card.Title, card.RoomCreation, err = roomCreationCardView(decision.View, decision.Result); err != nil {
			return nil, err
		}
	case DecisionKindComputerPermission:
		card.Title, card.ComputerPermission = computerPermissionTitle, decision.View
	case DecisionKindSearchKey:
		var view searchKeyView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title = view.Prompt
		if card.SearchKey, err = searchKeyCardView(view); err != nil {
			return nil, err
		}
	case DecisionKindExternalAccessRequest:
		var view ExternalAccessRequestView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title = view.Prompt
		card.ExternalAccessRequest = decision.View
	case DecisionKindCliActionConfirmation:
		var view CliActionConfirmationView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title = cliActionConfirmationTitle(view)
		card.CliActionConfirmation = decision.View
	case DecisionKindSecureForm:
		if card.Title, card.SecureForm, err = secureFormCardView(decision.View); err != nil {
			return nil, err
		}
	case DecisionKindWebSiteAuth:
		var view webSiteAuthView
		if err := json.Unmarshal(decision.View, &view); err != nil {
			return nil, err
		}
		card.Title = view.Prompt
		if card.WebSiteAuth, err = webSiteAuthCardView(view); err != nil {
			return nil, err
		}
	default:
		return nil, fmt.Errorf("unsupported decision kind %q", decision.Kind)
	}
	if len(decision.Result) > 0 {
		var result decisionStoredResult
		if err := json.Unmarshal(decision.Result, &result); err != nil {
			return nil, err
		}
		card.Outcome = result.Outcome
		card.OutcomeCode = result.OutcomeCode
		card.OutcomeReasonCode = result.OutcomeReasonCode
	}
	if len(decision.Answer) > 0 {
		card.Answer = &decisionAnswer{}
		if err := json.Unmarshal(decision.Answer, card.Answer); err != nil {
			return nil, err
		}
		if decidedBy == nil {
			return nil, errors.New("answered decision has no decider")
		}
		actor := cardActorValue(*decidedBy)
		card.DecidedBy = &actor
		decidedAt := decision.DecidedAt.Time
		card.DecidedAt = &decidedAt
	}
	return json.Marshal(card)
}

func actorFromRoomAgent(authority store.GetRoomAgentMessageAuthorityRow) store.Actor {
	return store.Actor{
		ID: authority.AgentID, TenantID: authority.TenantID, Kind: authority.AgentKind,
		DisplayName: authority.AgentDisplayName, AccountID: authority.AgentAccountID,
		Handle: authority.AgentHandle, CreatedAt: authority.AgentCreatedAt,
	}
}

// decisionHandoffMessageID derives a deterministic Message ID for a decision's
// Room Agent handoff so retries cannot emit duplicate wake Messages.
func decisionHandoffMessageID(decisionID string) string {
	digest := sha256.Sum256([]byte("decision-handoff:" + decisionID))
	return "message_" + hex.EncodeToString(digest[:16])
}

// decisionHandoff persists the hidden Message that hands a decision's result,
// written as text, to the Agent waiting on it.
func decisionHandoff(
	ctx context.Context,
	queries *store.Queries,
	decisionID, tenantID, roomID, cardMessageID, humanID, agentID, text string,
) (messagecreation.Persisted, error) {
	return decisionHandoffWithID(ctx, queries, decisionHandoffMessageID(decisionID), tenantID, roomID, cardMessageID, humanID, agentID, text)
}

func decisionHandoffWithID(
	ctx context.Context,
	queries *store.Queries,
	messageID, tenantID, roomID, cardMessageID, humanID, agentID, text string,
) (messagecreation.Persisted, error) {
	human, err := queries.GetActor(ctx, store.GetActorParams{ID: humanID, TenantID: tenantID})
	if err != nil {
		return messagecreation.Persisted{}, err
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: agentID, TenantID: tenantID})
	if err != nil {
		return messagecreation.Persisted{}, err
	}
	return messagecreation.CardHandoff(ctx, queries, messagecreation.Draft{
		ID: messageID, TenantID: tenantID, RoomID: roomID, Author: human,
		CardContextMessageID: cardMessageID, HumanWaiting: true,
	}, agent, text)
}

// DecideOnce validates a transient permission with the same rules as a runtime
// card, without persisting local network metadata in a Room message.
func DecideOnce(command DecisionAnswerCommand) (bool, error) {
	if command.Decision == "approve" && command.ApprovalScope != "once" {
		return false, ErrInvalid
	}
	_, status, err := normalizeDecisionAnswer(DecisionKindRuntimePermission, nil, command)
	return status == "approved", err
}
