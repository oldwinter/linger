package state

import (
	"context"
	"errors"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

// ResumeRun manually resumes an interrupted Agent run via POST /v1/rooms/:r/runs/:run/resume.
func (s *AppStore) ResumeRun(ctx context.Context, roomID, runID, requestID string) (api.RoomRunResumeResult, error) {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		return api.RoomRunResumeResult{}, errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	roomID = strings.TrimSpace(roomID)
	runID = strings.TrimSpace(runID)
	requestID = strings.TrimSpace(requestID)
	res, err := client.ResumeRoomRun(ctx, roomID, runID, requestID)
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.RoomRunResumeResult{}, context.Canceled
		}
		return api.RoomRunResumeResult{}, err
	}
	status := strings.TrimSpace(res.Status)
	isNonResumable := status != "resumed" && status != "already_resumed" && status != "already_active"
	runs, rsErr := client.ListRoomRunStatuses(ctx, roomID)
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.RoomRunResumeResult{}, context.Canceled
	}
	if rsErr == nil {
		s.mergeRoomRunsLocked(roomID, runs)
		if !isNonResumable {
			s.transientError = ""
		}
	}
	switch status {
	case "resumed":
		s.statusMessage = i18n.T("state.toast.run_resumed")
	case "already_resumed":
		s.statusMessage = i18n.T("state.toast.run_already_resumed")
	case "already_active":
		s.statusMessage = i18n.T("state.toast.run_already_active")
	default:
		s.transientError = i18n.T("state.toast.run_not_resumable")
	}
	s.mu.Unlock()
	s.notify()
	return res, nil
}

func (s *AppStore) refreshRoomRunStatusesAsync(ctx context.Context, gen uint64, targetRoomID string) {
	s.mu.RLock()
	session := s.outboxSessionLocked()
	if s.connGen != gen || session.Client == nil {
		s.mu.RUnlock()
		return
	}
	client := s.client
	currentRoomID := s.roomBodies.current
	s.mu.RUnlock()

	roomIDs := make([]string, 0, 2)
	if id := strings.TrimSpace(targetRoomID); id != "" {
		roomIDs = append(roomIDs, id)
	}
	if cur := strings.TrimSpace(currentRoomID); cur != "" && (len(roomIDs) == 0 || roomIDs[0] != cur) {
		roomIDs = append(roomIDs, cur)
	}
	if len(roomIDs) == 0 {
		return
	}
	s.bgWG.Go(func() {
		changed := false
		for _, rid := range roomIDs {
			if ctx.Err() != nil {
				return
			}
			runs, err := client.ListRoomRunStatuses(ctx, rid)
			if err != nil {
				continue
			}
			s.mu.Lock()
			if s.connGen != gen || s.client != client || s.workspaceGen != session.Generation {
				s.mu.Unlock()
				return
			}
			s.mergeRoomRunsLocked(rid, runs)
			s.mu.Unlock()
			changed = true
		}
		if changed {
			s.notify()
		}
	})
}
