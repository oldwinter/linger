package corebridge

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/state"
)

func (r *Runtime) handleAttachmentDownload(ctx context.Context, action string, payload json.RawMessage) (any, string, error) {
	var p struct {
		DocumentVersionID string `json:"document_version_id"`
		Filename          string `json:"filename"`
		SHA256            string `json:"sha256"`
		SizeBytes         *int64 `json:"size_bytes"`
		Available         bool   `json:"available"`
	}
	if json.Unmarshal(payload, &p) != nil {
		return nil, "INVALID_PAYLOAD", errors.New("INVALID_PAYLOAD")
	}
	id, err := validateSafePathID("document_version_id", p.DocumentVersionID)
	if err != nil || id != p.DocumentVersionID {
		return nil, "INVALID_PAYLOAD", errors.New("INVALID_PAYLOAD")
	}
	snap, _ := demoSessionSnapshotFromContext(ctx)
	if snap.inDemo || r.hasDemo() {
		return nil, "NOT_CONNECTED", errors.New("NOT_CONNECTED")
	}
	var result state.AttachmentProgress
	if action == "attachments.pause" || action == "attachments.cancel" {
		result, err = r.store.StopAttachment(ctx, id, action == "attachments.pause", r.emitAttachmentProgress)
	} else {
		if p.SizeBytes == nil {
			return nil, "INVALID_PAYLOAD", errors.New("INVALID_PAYLOAD")
		}
		a := api.MessageAttachment{
			DocumentVersionID: id, Filename: p.Filename, SizeBytes: *p.SizeBytes,
			SHA256: p.SHA256, Available: p.Available,
		}
		result, err = r.store.DownloadAttachment(ctx, a, r.emitAttachmentProgress)
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		code := classifyErrorCode(err)
		return nil, code, errors.New(code)
	}
	if err != nil {
		return nil, err.Error(), err
	}
	return result, "", nil
}

func (r *Runtime) emitAttachmentProgress(p state.AttachmentProgress) {
	if r.hasDemo() {
		return
	}
	session := r.store.OutboxSession()
	expired := p.Code == "UNAUTHORIZED" && session.Scope == "" && session.Generation == p.WorkspaceGeneration+1
	locked := p.Code == "BIOMETRIC_LOCKED" && session.Scope == "" && session.Generation == p.WorkspaceGeneration+1
	if !expired && !locked && (session.Scope != p.WorkspaceScope || session.Generation != p.WorkspaceGeneration) {
		return
	}
	r.emitEvent(EventEnvelope{Type: "attachment.progress", Rev: r.coalescer.Rev(), Data: p})
}
