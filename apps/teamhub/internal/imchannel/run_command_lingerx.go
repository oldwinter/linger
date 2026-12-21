package imchannel

import (
	"context"
	"crypto/subtle"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type channelRunReader interface {
	RoomRunStatuses(context.Context, string, string) ([]httpapi.RoomRunStatus, error)
	RoomRunForControl(context.Context, string, string, string) (store.GetRoomRunForControlRow, error)
}

type commandTarget struct {
	account, room, agent string
}

func (s *Service) commandTarget(ctx context.Context, bindingID, sender string) (commandTarget, error) {
	b, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return commandTarget{}, err
	}
	owner := expectedRemoteUserID(b)
	if owner == "" || subtle.ConstantTimeCompare([]byte(owner), []byte(sender)) != 1 {
		return commandTarget{}, ErrForbidden
	}
	room, agent, err := s.resolveChannelRoom(ctx, b, false)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return commandTarget{}, err
	}
	return commandTarget{account: b.AccountID, room: room, agent: agent}, nil
}

// ExecuteRunCommand derives authority from the current pairing. A caller can
// constrain the Room but cannot choose an account, Agent or Run to control.
func (s *Service) ExecuteRunCommand(ctx context.Context, bindingID string, req internalapi.InternalIMChannelRunCommandRequest, gateway roomagent.RunManagement) ([]internalapi.InternalIMChannelRunSummary, error) {
	sender := strings.TrimSpace(req.SenderExternalId)
	if !req.Command.Valid() || sender == "" || hasInvalidIMString(sender) ||
		strings.TrimSpace(bindingID) == "" || hasInvalidIMString(bindingID) {
		return nil, ErrInvalid
	}
	target, err := s.commandTarget(ctx, bindingID, sender)
	if err != nil {
		return nil, err
	}
	summaries := []internalapi.InternalIMChannelRunSummary{}
	if target.room == "" {
		return summaries, nil
	}
	if req.ExpectedRoomId != nil && *req.ExpectedRoomId != target.room {
		return nil, ErrConflict
	}
	reader, ok := s.collab.(channelRunReader)
	if !ok {
		return nil, ErrUnavailable
	}
	runs, err := reader.RoomRunStatuses(ctx, target.account, target.room)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrConflict
	}
	if err != nil {
		return nil, err
	}
	var selected *httpapi.RoomRunStatus
	for i := range runs {
		r := &runs[i]
		if r.RoomId != target.room || r.Agent.Id != target.agent || r.Status != httpapi.RoomRunStatusStateActive || r.Replied || r.RunId == "" {
			continue
		}
		if req.Command == internalapi.IMRunStatus {
			summaries = append(summaries, channelRunSummary(r))
			continue
		}
		// A delayed provider event must never stop newer work. Telegram dates
		// have one-second precision, so compare at that precision.
		if req.SentAt != nil && r.CreatedAt.Unix() > req.SentAt.Unix() {
			continue
		}
		if selected == nil || preferCommandRun(r, selected) {
			selected = r
		}
	}
	var row store.GetRoomRunForControlRow
	if selected != nil {
		row, err = reader.RoomRunForControl(ctx, target.account, target.room, selected.RunId)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrConflict
		}
		if err != nil {
			return nil, err
		}
		if row.RunID != selected.RunId || !row.ContextRoomID.Valid || row.ContextRoomID.String != target.room ||
			row.AgentActorID != target.agent || row.AgentManagementID == "" {
			return nil, ErrForbidden
		}
	}
	// Room access or pairing can change while the account-scoped reads run.
	current, err := s.commandTarget(ctx, bindingID, sender)
	if err != nil {
		return nil, err
	}
	if current != target {
		return nil, ErrConflict
	}
	if selected != nil {
		summary := channelRunSummary(selected)
		outcome := stopChannelRun(ctx, gateway, row)
		summary.StopStatus = &outcome
		summaries = append(summaries, summary)
	}
	return summaries, nil
}

func channelRunPhase(r *httpapi.RoomRunStatus) internalapi.InternalIMChannelRunSummaryPhase {
	switch {
	case r.Queued != nil && *r.Queued:
		return internalapi.IMRunQueued
	case r.VisibilityKind != nil && *r.VisibilityKind == httpapi.Starting:
		return internalapi.IMRunStarting
	case r.VisibilityKind != nil && strings.HasPrefix(string(*r.VisibilityKind), "background_"):
		return internalapi.IMRunBackground
	default:
		return internalapi.IMRunRunning
	}
}

func preferCommandRun(a, b *httpapi.RoomRunStatus) bool {
	priority := func(r *httpapi.RoomRunStatus) int {
		switch channelRunPhase(r) {
		case internalapi.IMRunRunning:
			return 0
		case internalapi.IMRunStarting:
			return 1
		case internalapi.IMRunQueued:
			return 2
		default:
			return 3
		}
	}
	if priority(a) != priority(b) {
		return priority(a) < priority(b)
	}
	if !a.CreatedAt.Equal(b.CreatedAt) {
		return a.CreatedAt.After(b.CreatedAt)
	}
	return a.RunId < b.RunId
}

func channelRunSummary(r *httpapi.RoomRunStatus) internalapi.InternalIMChannelRunSummary {
	summary := internalapi.InternalIMChannelRunSummary{
		AgentName:    r.Agent.DisplayName,
		Phase:        channelRunPhase(r),
		CreatedAt:    r.CreatedAt,
		EventOrdinal: r.EventOrdinal,
	}
	if r.Usage != nil {
		summary.TotalTokens = &r.Usage.TotalTokens
	}
	return summary
}

func stopChannelRun(ctx context.Context, gateway roomagent.RunManagement, row store.GetRoomRunForControlRow) internalapi.InternalIMChannelRunSummaryStopStatus {
	if row.Status != "running" && row.Status != "queued" {
		return internalapi.IMStopTerminal
	}
	if gateway == nil {
		return internalapi.IMStopUnavailable
	}
	// The gateway uses the same request ID for repeated stops of this Run.
	result, err := gateway.CancelRun(ctx, roomagent.RunCancelCommand{
		RequestID: buildScopedInboundIdempotencyKey("im-stop", "", row.RunID),
		RunID:     row.RunID,
		RoomID:    row.ContextRoomID.String,
		AgentID:   row.AgentManagementID,
	})
	if err != nil || result.RunID != row.RunID {
		return internalapi.IMStopUnconfirmed
	}
	switch status := internalapi.InternalIMChannelRunSummaryStopStatus(result.Status); status {
	case internalapi.IMStopRequested, internalapi.IMStopCanceled, internalapi.IMStopTerminal:
		return status
	default:
		return internalapi.IMStopUnconfirmed
	}
}
