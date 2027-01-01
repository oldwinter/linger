package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxExternalAskersPerAgent caps active "Who can ask" entries per Agent.
	MaxExternalAskersPerAgent = 200
	// externalAccessRequestTTL bounds how long an unanswered external access
	// request card stays open before expiring.
	externalAccessRequestTTL = 7 * 24 * time.Hour
	maxExternalPreviewRunes  = 500
)

// ExternalAccessRequestDecision describes an unauthorized external asker who
// tried to trigger an Agent from Slack, GitHub, or Linear. The resulting card's
// DeciderActorID is strictly locked to the Agent's Sponsor.
type ExternalAccessRequestDecision struct {
	Prompt              string
	AgentActorID        string
	AgentDisplayName    string
	Provider            string
	WorkspaceID         string
	WorkspaceName       string
	ExternalUserID      string
	ExternalDisplayName string
	ChannelID           string
	ThreadID            string
	ExternalURL         string
	MessagePreview      string
}

// ExternalAccessRequestView is the public view serialized onto an
// external_access_request Typed Card for Web and Mobile clients.
type ExternalAccessRequestView struct {
	Prompt              string `json:"prompt"`
	AgentActorID        string `json:"agent_actor_id"`
	AgentDisplayName    string `json:"agent_display_name"`
	Provider            string `json:"provider"`
	WorkspaceID         string `json:"workspace_id"`
	WorkspaceName       string `json:"workspace_name,omitempty"`
	ExternalUserID      string `json:"external_user_id"`
	ExternalDisplayName string `json:"external_display_name"`
	ChannelID           string `json:"channel_id,omitempty"`
	ThreadID            string `json:"thread_id,omitempty"`
	ExternalURL         string `json:"external_url,omitempty"`
	MessagePreview      string `json:"message_preview,omitempty"`
}

type externalAccessRequestPayload struct {
	AgentActorID   string `json:"agent_actor_id"`
	Provider       string `json:"provider"`
	WorkspaceID    string `json:"workspace_id"`
	ExternalUserID string `json:"external_user_id"`
	DisplayName    string `json:"display_name"`
}

func normalizeExternalAccessRequest(req ExternalAccessRequestDecision) (externalAccessRequestPayload, ExternalAccessRequestView, error) {
	provider := strings.ToLower(strings.TrimSpace(req.Provider))
	if !slices.Contains([]string{"slack", "github", "linear"}, provider) {
		return externalAccessRequestPayload{}, ExternalAccessRequestView{}, ErrInvalid
	}
	agentID := strings.TrimSpace(req.AgentActorID)
	workspaceID := strings.TrimSpace(req.WorkspaceID)
	externalUserID := strings.TrimSpace(req.ExternalUserID)
	if agentID == "" || workspaceID == "" || externalUserID == "" ||
		utf8.RuneCountInString(workspaceID) > 160 || utf8.RuneCountInString(externalUserID) > 160 {
		return externalAccessRequestPayload{}, ExternalAccessRequestView{}, ErrInvalid
	}
	displayName := sanitizeSingleLine(req.ExternalDisplayName, 160)
	if displayName == "" {
		displayName = externalUserID
	}
	agentName := sanitizeSingleLine(req.AgentDisplayName, 160)
	if agentName == "" {
		agentName = agentID
	}
	workspaceName := sanitizeSingleLine(req.WorkspaceName, 160)
	channelID := sanitizeSingleLine(req.ChannelID, 160)
	threadID := sanitizeSingleLine(req.ThreadID, 200)
	externalURL := sanitizeSafeExternalURL(req.ExternalURL)
	preview := truncateRunes(strings.TrimSpace(req.MessagePreview), maxExternalPreviewRunes)

	prompt := sanitizeSingleLine(req.Prompt, 500)
	if prompt == "" {
		prompt = fmt.Sprintf("Allow %s to ask %s from %s?", displayName, agentName, providerLabel(provider))
	}

	payload := externalAccessRequestPayload{
		AgentActorID:   agentID,
		Provider:       provider,
		WorkspaceID:    workspaceID,
		ExternalUserID: externalUserID,
		DisplayName:    displayName,
	}
	view := ExternalAccessRequestView{
		Prompt:              prompt,
		AgentActorID:        agentID,
		AgentDisplayName:    agentName,
		Provider:            provider,
		WorkspaceID:         workspaceID,
		WorkspaceName:       workspaceName,
		ExternalUserID:      externalUserID,
		ExternalDisplayName: displayName,
		ChannelID:           channelID,
		ThreadID:            threadID,
		ExternalURL:         externalURL,
		MessagePreview:      preview,
	}
	return payload, view, nil
}

// OpenExternalAccessRequest opens (or reuses an existing pending) external
// access request card in roomID. DeciderActorID is strictly verified and
// locked to the Agent's Sponsor so no non-owner can approve external access.
func (s *Service) OpenExternalAccessRequest(
	ctx context.Context,
	tenantID, roomID, agentActorID, sponsorActorID string,
	req ExternalAccessRequestDecision,
) (CreateResult, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(tenantID) == "" ||
		strings.TrimSpace(roomID) == "" || strings.TrimSpace(agentActorID) == "" ||
		strings.TrimSpace(sponsorActorID) == "" {
		return CreateResult{}, ErrInvalid
	}
	req.AgentActorID = agentActorID
	payload, view, err := normalizeExternalAccessRequest(req)
	if err != nil {
		return CreateResult{}, err
	}
	requestJSON, err := json.Marshal(payload)
	if err != nil {
		return CreateResult{}, err
	}
	viewJSON, err := json.Marshal(view)
	if err != nil {
		return CreateResult{}, err
	}
	requestJSON, _, err = sealDecisionRequestEnvelope(DecisionKindExternalAccessRequest, viewJSON, requestJSON, TriggerSourceForeground)
	if err != nil {
		return CreateResult{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return CreateResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := lockDecisionRoom(ctx, tx, roomID, ""); err != nil {
		return CreateResult{}, err
	}
	queries := store.New(tx)

	// Hard security invariant: verify sponsorActorID is the Agent's actual Sponsor.
	var actualSponsor string
	err = tx.QueryRow(ctx, `SELECT COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id) FROM agent_registrations
		WHERE actor_id = $1 AND tenant_id = $2 AND status = 'active'`,
		agentActorID, tenantID).Scan(&actualSponsor)
	if errors.Is(err, pgx.ErrNoRows) {
		return CreateResult{}, ErrNotFound
	}
	if err != nil {
		return CreateResult{}, err
	}
	if actualSponsor != sponsorActorID {
		return CreateResult{}, ErrForbidden
	}

	author, err := queries.GetActor(ctx, store.GetActorParams{ID: agentActorID, TenantID: tenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return CreateResult{}, ErrNotFound
	}
	if err != nil {
		return CreateResult{}, err
	}
	decider, err := queries.GetHumanRoomMemberActor(ctx, store.GetHumanRoomMemberActorParams{
		RoomID:   roomID,
		ActorID:  sponsorActorID,
		TenantID: tenantID,
		Kind:     "human",
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return CreateResult{}, ErrAssigneeNotMember
	}
	if err != nil {
		return CreateResult{}, err
	}

	// Reuse an existing pending external_access_request card for the same
	// unauthorized external asker so repeated mentions do not flood Needs You.
	var existingMsgID, existingDecisionID string
	err = tx.QueryRow(ctx, `SELECT message_id, id FROM decisions
		WHERE tenant_id = $1
		  AND room_id = $2
		  AND requested_by_actor_id = $3
		  AND decider_actor_id = $4
		  AND kind = 'external_access_request'
		  AND status = 'pending'
		  AND (expires_at IS NULL OR expires_at > clock_timestamp())
		  AND request->>'provider' = $5
		  AND request->>'workspace_id' = $6
		  AND request->>'external_user_id' = $7
		ORDER BY created_at DESC LIMIT 1`,
		tenantID, roomID, agentActorID, sponsorActorID,
		payload.Provider, payload.WorkspaceID, payload.ExternalUserID,
	).Scan(&existingMsgID, &existingDecisionID)
	if err == nil {
		body, loadErr := loadTypedCardMessageResponse(ctx, queries, existingMsgID)
		if loadErr != nil {
			return CreateResult{}, loadErr
		}
		if commitErr := tx.Commit(ctx); commitErr != nil {
			return CreateResult{}, commitErr
		}
		return CreateResult{
			Status:     http.StatusOK,
			Body:       body,
			Replay:     true,
			MessageID:  existingMsgID,
			DecisionID: existingDecisionID,
		}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return CreateResult{}, err
	}

	content, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "reference", Content: messagecreation.MentionToken(decider.DisplayName), Target: decider.ID, TargetType: "user"},
		{Type: "text", Content: " " + view.Prompt},
	})
	if err != nil {
		return CreateResult{}, err
	}
	message, err := messagecreation.Persist(ctx, queries, messagecreation.Draft{
		TenantID: tenantID,
		RoomID:   roomID,
		Author:   author,
		Content:  content,
		Mentions: []store.Actor{decider},
		Card: &messagecreation.Card{
			DecisionOwnerActorID: decider.ID,
			CardType:             "personal_notice",
			Intent:               "decision_requested",
		},
	})
	if err != nil {
		return CreateResult{}, err
	}
	insert := store.InsertDecisionParams{
		ID:                 idgen.New("decision"),
		TenantID:           tenantID,
		RoomID:             roomID,
		MessageID:          message.Message.ID,
		Kind:               DecisionKindExternalAccessRequest,
		RequestedByActorID: author.ID,
		DeciderActorID:     decider.ID,
		Request:            requestJSON,
		View:               viewJSON,
		LifetimeSeconds:    externalAccessRequestTTL.Seconds(),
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
	if err := tx.Commit(ctx); err != nil {
		return CreateResult{}, err
	}
	return CreateResult{
		Status:     http.StatusCreated,
		Body:       published.Payload,
		MessageID:  published.Message.ID,
		DecisionID: insert.ID,
	}, nil
}

// applyExternalAccessRequestDecision grants or declines an external asker
// inside the decision transaction. Only the Agent's Sponsor may decide it.
func applyExternalAccessRequestDecision(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	authority store.GetDecisionAuthorityRow,
	answer decisionAnswer,
) (string, error) {
	var sponsorActorID string
	err := tx.QueryRow(ctx, `SELECT COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id) FROM agent_registrations
		WHERE actor_id = $1 AND tenant_id = $2 AND status = 'active'`,
		authority.RequestedByActorID, authority.TenantID).Scan(&sponsorActorID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if authority.CallerActorID != sponsorActorID || authority.DeciderActorID != sponsorActorID {
		return "", ErrForbidden
	}

	var req externalAccessRequestPayload
	if err := json.Unmarshal(authority.Request, &req); err != nil {
		return "", ErrInvalid
	}
	displayName := req.DisplayName
	if displayName == "" {
		displayName = req.ExternalUserID
	}

	if answer.Decision != "approve" {
		return fmt.Sprintf("Declined external access for %s.", displayName), nil
	}

	if err := grantExternalAskerInTx(
		ctx,
		queries,
		authority.TenantID,
		authority.RequestedByActorID,
		authority.CallerActorID,
		req,
		displayName,
	); err != nil {
		return "", err
	}
	return fmt.Sprintf("Granted external access to %s (%s).", displayName, providerLabel(req.Provider)), nil
}

type externalAccessGrantStore interface {
	AcquireAdvisoryTransactionLock(ctx context.Context, lockKey string) error
	GetExternalAskerByIdentity(ctx context.Context, arg store.GetExternalAskerByIdentityParams) (store.AgentExternalAsker, error)
	CountActiveExternalAskersForAgent(ctx context.Context, arg store.CountActiveExternalAskersForAgentParams) (int64, error)
	UpsertExternalAsker(ctx context.Context, arg store.UpsertExternalAskerParams) (store.AgentExternalAsker, error)
}

func externalAskersLockKey(tenantID, agentActorID string) string {
	return "external-askers|" + tenantID + "|" + agentActorID
}

// grantExternalAskerInTx serializes per-Agent external asker grants using the
// same PostgreSQL transaction-scoped advisory lock key as
// externalchannel.allowAskerInTx so concurrent approvals cannot exceed
// MaxExternalAskersPerAgent.
func grantExternalAskerInTx(
	ctx context.Context,
	queries externalAccessGrantStore,
	tenantID, agentActorID, grantedByActorID string,
	req externalAccessRequestPayload,
	displayName string,
) error {
	if err := queries.AcquireAdvisoryTransactionLock(ctx, externalAskersLockKey(tenantID, agentActorID)); err != nil {
		return err
	}
	// Check whether this external asker is already active; if not, enforce the
	// 200 active external askers per-Agent cap before granting.
	existing, err := queries.GetExternalAskerByIdentity(ctx, store.GetExternalAskerByIdentityParams{
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		Provider:       req.Provider,
		WorkspaceID:    req.WorkspaceID,
		ExternalUserID: req.ExternalUserID,
	})
	alreadyActive := err == nil && existing.Status == "active"
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if !alreadyActive {
		count, countErr := queries.CountActiveExternalAskersForAgent(ctx, store.CountActiveExternalAskersForAgentParams{
			TenantID:     tenantID,
			AgentActorID: agentActorID,
		})
		if countErr != nil {
			return countErr
		}
		if count >= MaxExternalAskersPerAgent {
			return ErrConflict
		}
	}

	if _, err := queries.UpsertExternalAsker(ctx, store.UpsertExternalAskerParams{
		ID:               idgen.New("eask"),
		TenantID:         tenantID,
		AgentActorID:     agentActorID,
		Provider:         req.Provider,
		WorkspaceID:      req.WorkspaceID,
		ExternalUserID:   req.ExternalUserID,
		DisplayName:      displayName,
		GrantedByActorID: grantedByActorID,
	}); err != nil {
		return err
	}
	return nil
}

func providerLabel(provider string) string {
	switch provider {
	case "slack":
		return "Slack"
	case "github":
		return "GitHub"
	case "linear":
		return "Linear"
	default:
		return provider
	}
}

func sanitizeSingleLine(raw string, maxRunes int) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, raw)
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	return truncateRunes(cleaned, maxRunes)
}

func truncateRunes(raw string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(raw) <= maxRunes {
		return raw
	}
	return string([]rune(raw)[:maxRunes])
}

func sanitizeSafeExternalURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > 2000 {
		return ""
	}
	if strings.HasPrefix(trimmed, "https://") || strings.HasPrefix(trimmed, "http://") {
		if strings.ContainsAny(trimmed, "\r\n\t ") {
			return ""
		}
		return trimmed
	}
	return ""
}
