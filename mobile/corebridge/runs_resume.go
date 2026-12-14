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
	if strings.TrimSpace(p.RoomID) == "" || strings.TrimSpace(p.RunID) == "" {
		return nil, "INVALID_PAYLOAD", errors.New("room_id and run_id are required")
	}
	res, err := r.store.ResumeRun(ctx, p.RoomID, p.RunID, p.RequestID)
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("core", "live", "room:"+p.RoomID, "run:"+p.RunID)
	return res, "", nil
}
