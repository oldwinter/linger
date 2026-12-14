package corebridge

import (
	"context"
	"errors"
	"strings"
)

func (r *Runtime) handleRunsResume(ctx context.Context, payload []byte) (any, string, error) {
	var p struct {
		RoomID    string `json:"room_id"`
		RunID     string `json:"run_id"`
		RequestID string `json:"request_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	runID := strings.TrimSpace(p.RunID)
	requestID := strings.TrimSpace(p.RequestID)
	if roomID == "" || runID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("room_id and run_id are required")
	}
	res, err := r.store.ResumeRun(ctx, roomID, runID, requestID)
	if err != nil {
		return nil, "", err
	}
	dirty := []string{"core", "live", "room:" + roomID, "run:" + runID}
	if res.ResumedRunID != nil {
		if resumedID := strings.TrimSpace(*res.ResumedRunID); resumedID != "" && resumedID != runID {
			dirty = append(dirty, "run:"+resumedID)
		}
	}
	r.coalescer.MarkDirty(dirty...)
	return res, "", nil
}
