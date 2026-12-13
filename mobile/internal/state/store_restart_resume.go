package state

import (
	"context"
	"errors"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

// ResumeRun manually resumes an interrupted Agent run via POST /v1/rooms/:r/runs/:run/resume.
func (s *AppStore) ResumeRun(ctx context.Context, roomID, runID, requestID string) (api.RoomRunResumeResult, error) {
	client := s.Client()
	if client == nil {
		return api.RoomRunResumeResult{}, errors.New(i18n.T("state.err.not_connected"))
	}
	res, err := client.ResumeRoomRun(ctx, roomID, runID, requestID)
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return api.RoomRunResumeResult{}, err
	}
	if runs, rsErr := client.ListRoomRunStatuses(ctx, roomID); rsErr == nil {
		s.mu.Lock()
		s.mergeRoomRunsLocked(roomID, runs)
		s.transientError = ""
		s.mu.Unlock()
		s.notify()
	}
	s.SetStatusMessage(i18n.T("state.toast.run_resumed"))
	return res, nil
}
