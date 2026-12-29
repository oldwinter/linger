package corebridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/state"
)

const (
	// maxAttachmentUploadBytes caps single-file uploads staged from the mobile shell
	// so memory usage stays bounded while remaining well within TeamHub's 50 MiB limit.
	maxAttachmentUploadBytes = 25 * 1024 * 1024
	maxAttachmentNameBytes   = 255
	maxAttachmentMimeBytes   = 255
	maxReactionIDBytes       = 128
)

type roomSendPayload struct {
	RoomID               string              `json:"room_id"`
	Text                 string              `json:"text"`
	ReplyToID            *string             `json:"reply_to_id,omitempty"`
	UploadIDs            []string            `json:"upload_ids,omitempty"`
	InlineQuotes         []state.InlineQuote `json:"inline_quotes,omitempty"`
	ObserveDelivery      bool                `json:"observe_delivery,omitempty"`
	PreserveDraft        bool                `json:"preserveDraft,omitempty"`
	PreserveDraftSnake   bool                `json:"preserve_draft,omitempty"`
	ClientMessageID      string              `json:"clientMessageId,omitempty"`
	ClientMessageIDSnake string              `json:"client_message_id,omitempty"`
}

func (p roomSendPayload) effectivePreserveDraft() bool {
	return p.PreserveDraft || p.PreserveDraftSnake
}

func (p roomSendPayload) effectiveClientMessageID() (string, error) {
	camel := strings.TrimSpace(p.ClientMessageID)
	snake := strings.TrimSpace(p.ClientMessageIDSnake)
	if camel != "" && snake != "" && camel != snake {
		return "", errors.New("corebridge: conflicting clientMessageId and client_message_id")
	}
	id := camel
	if id == "" {
		id = snake
	}
	if id != "" && !state.IsValidClientMessageID(id) {
		return "", errors.New("corebridge: invalid clientMessageId")
	}
	return id, nil
}

// Only a failed connection attempt proves this request never reached the host.
// A timeout while reading the reply can still follow a successful delivery.
func observedSendCode(observe bool, err error) string {
	if !observe {
		return ""
	}
	var transport *net.OpError
	if errors.As(err, &transport) && transport.Op == "dial" {
		return "SEND_NOT_CONNECTED"
	}
	var response *api.APIError
	if errors.As(err, &response) && response.StatusCode >= 400 && response.StatusCode < 500 && response.StatusCode != http.StatusRequestTimeout {
		return "SEND_REJECTED"
	}
	return ""
}

func (r *Runtime) dispatchChatAction(ctx context.Context, actionType string, payload json.RawMessage) (any, string, bool, error) {
	switch actionType {
	case "replay.project":
		var input state.ReplayCase
		decoder := json.NewDecoder(bytes.NewReader(payload))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&input); err != nil {
			return nil, "INVALID_PAYLOAD", true, err
		}
		run, err := state.ReplayRoomMessages(input, r.cfg.AppVersion)
		if err != nil {
			return nil, "INVALID_PAYLOAD", true, err
		}
		return run, "", true, nil
	case "rooms.uploadAttachment":
		data, code, err := r.handleUploadAttachment(ctx, payload)
		return data, code, true, err
	case "rooms.cancelUpload":
		data, code, err := r.handleCancelUpload(ctx, payload)
		return data, code, true, err
	case "rooms.react":
		data, code, err := r.handleMessageReaction(ctx, payload, true)
		return data, code, true, err
	case "rooms.unreact":
		data, code, err := r.handleMessageReaction(ctx, payload, false)
		return data, code, true, err
	case "rooms.pinMessage":
		data, code, err := r.handleMessagePin(ctx, payload, true)
		return data, code, true, err
	case "rooms.unpinMessage":
		data, code, err := r.handleMessagePin(ctx, payload, false)
		return data, code, true, err
	case "rooms.listPins":
		data, code, err := r.handleListMessagePins(ctx, payload)
		return data, code, true, err
	case "rooms.forwardMessage":
		data, code, err := r.handleForwardMessage(ctx, payload)
		return data, code, true, err
	case "rooms.openThread":
		data, code, err := r.handleOpenThread(ctx, payload)
		return data, code, true, err
	case "rooms.retractMessage":
		data, code, err := r.handleRetractMessage(ctx, payload)
		return data, code, true, err
	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) allowedUploadRoots() []string {
	var roots []string
	if dir := strings.TrimSpace(r.cfg.CacheDir); dir != "" {
		roots = append(roots, dir)
	}
	if dir := strings.TrimSpace(r.cfg.DataDir); dir != "" {
		roots = append(roots, dir)
		if strings.TrimSpace(r.cfg.CacheDir) == "" {
			roots = append(roots, filepath.Join(dir, "cache"))
		}
	}
	return roots
}

// Native staging areas share the app sandbox with internal data.
// A cached path handed back by the shell must still belong to this session.
func (r *Runtime) resolveUpload(ctx context.Context, raw string) (string, string, error) {
	path, code, err := resolveConfinedFilePath(raw, r.allowedUploadRoots())
	if err != nil {
		return "", code, err
	}
	denied := func() (string, string, error) {
		return "", "INVALID_PATH", errors.New("corebridge: private cache path")
	}
	if strings.Contains(strings.ToLower(filepath.Base(path)), ".sqlite") {
		return denied()
	}
	if r.media != nil {
		base := filepath.Dir(filepath.Dir(r.media.dir))
		if _, _, err := resolveConfinedFilePath(path, []string{filepath.Join(base, "media"), filepath.Join(base, "demo-v1")}); err == nil {
			m := r.mediaFor(ctx)
			if m == nil {
				return denied()
			}
			return resolveConfinedFilePath(path, []string{m.dir})
		}
	}
	return path, "", nil
}

func resolveConfinedFilePath(rawPath string, allowedRoots []string) (string, string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", "INVALID_PAYLOAD", errors.New("corebridge: file path is required")
	}
	if len(allowedRoots) == 0 {
		return "", "INVALID_PATH", errors.New("corebridge: upload path requires configured cache_dir or data_dir")
	}
	absTarget, err := filepath.Abs(trimmed)
	if err != nil {
		return "", "INVALID_PATH", fmt.Errorf("corebridge: resolve upload path: %w", err)
	}
	resolvedTarget, err := filepath.EvalSymlinks(absTarget)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "FILE_NOT_FOUND", fmt.Errorf("corebridge: upload file not found: %w", err)
		}
		return "", "INVALID_PATH", fmt.Errorf("corebridge: inspect upload path: %w", err)
	}
	resolvedTarget = filepath.Clean(resolvedTarget)

	for _, root := range allowedRoots {
		absRoot, rErr := filepath.Abs(root)
		if rErr != nil {
			continue
		}
		resolvedRoot, sErr := filepath.EvalSymlinks(absRoot)
		if sErr != nil {
			// Root directory might not exist yet if unused.
			continue
		}
		resolvedRoot = filepath.Clean(resolvedRoot)
		rel, relErr := filepath.Rel(resolvedRoot, resolvedTarget)
		if relErr != nil {
			continue
		}
		if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			continue
		}
		if filepath.IsAbs(rel) {
			continue
		}
		return resolvedTarget, "", nil
	}
	return "", "INVALID_PATH", errors.New("corebridge: upload path must reside inside app cache_dir or data_dir")
}

func readBoundedUploadFile(resolvedPath string, maxBytes int64) ([]byte, string, error) {
	f, err := os.Open(resolvedPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "FILE_NOT_FOUND", err
		}
		return nil, "INVALID_PATH", err
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil {
		return nil, "INVALID_PATH", err
	}
	if !fi.Mode().IsRegular() {
		return nil, "INVALID_PATH", errors.New("corebridge: upload path must refer to a regular file")
	}
	if fi.Size() <= 0 {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: upload file is empty")
	}
	if fi.Size() > maxBytes {
		return nil, "PAYLOAD_TOO_LARGE", fmt.Errorf("corebridge: upload file exceeds %d bytes", maxBytes)
	}

	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, "INVALID_PATH", err
	}
	if len(data) == 0 {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: upload file is empty")
	}
	if int64(len(data)) > maxBytes {
		return nil, "PAYLOAD_TOO_LARGE", fmt.Errorf("corebridge: upload file exceeds %d bytes", maxBytes)
	}
	return data, "", nil
}

func normalizeUploadFilename(raw, fallbackPath string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		name = filepath.Base(fallbackPath)
	}
	name = filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == "/" || name == ".." {
		return "", errors.New("corebridge: attachment filename is required")
	}
	if containsControlChar(name) {
		return "", errors.New("corebridge: attachment filename contains invalid characters")
	}
	if len(name) > maxAttachmentNameBytes {
		return "", fmt.Errorf("corebridge: attachment filename exceeds %d bytes", maxAttachmentNameBytes)
	}
	return name, nil
}

func resolveUploadMediaType(raw, filename string, data []byte) (string, error) {
	mt := strings.TrimSpace(raw)
	if mt != "" {
		if parsed, _, err := mime.ParseMediaType(mt); err == nil && parsed != "" {
			mt = parsed
		}
	}
	if mt == "" {
		if ext := strings.ToLower(filepath.Ext(filename)); ext != "" {
			if byExt := mime.TypeByExtension(ext); byExt != "" {
				if parsed, _, err := mime.ParseMediaType(byExt); err == nil && parsed != "" {
					mt = parsed
				}
			}
		}
	}
	if mt == "" && len(data) > 0 {
		detected := http.DetectContentType(data)
		if parsed, _, err := mime.ParseMediaType(detected); err == nil && parsed != "" {
			mt = parsed
		}
	}
	if mt == "" {
		mt = "application/octet-stream"
	}
	if containsControlChar(mt) || len(mt) > maxAttachmentMimeBytes {
		return "", errors.New("corebridge: attachment media_type is invalid")
	}
	return mt, nil
}

func (r *Runtime) handleUploadAttachment(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID         string `json:"room_id"`
		Path           string `json:"path"`
		Filename       string `json:"filename,omitempty"`
		MediaType      string `json:"media_type,omitempty"`
		IdempotencyKey string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.uploadAttachment requires room_id")
	}

	resolvedPath, code, err := r.resolveUpload(ctx, p.Path)
	if err != nil {
		return nil, code, err
	}
	data, code, err := readBoundedUploadFile(resolvedPath, maxAttachmentUploadBytes)
	if err != nil {
		return nil, code, err
	}
	filename, err := normalizeUploadFilename(p.Filename, resolvedPath)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	mediaType, err := resolveUploadMediaType(p.MediaType, filename, data)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	idemKey := strings.TrimSpace(p.IdempotencyKey)
	if idemKey == "" {
		idemKey = fmt.Sprintf("up_%d", time.Now().UnixNano())
	}

	if d := r.demoRef(); d != nil {
		now := time.Now().UTC()
		d.mu.Lock()
		d.nextSeq++
		upID := fmt.Sprintf("up_demo_%d", d.nextSeq)
		d.mu.Unlock()
		up := api.MessageAttachmentUpload{
			ID:        upID,
			RoomID:    roomID,
			Filename:  filename,
			MediaType: mediaType,
			SizeBytes: int64(len(data)),
			Status:    "ready",
			CreatedAt: now,
			ExpiresAt: now.Add(time.Hour),
		}
		return map[string]any{"upload": up, "demo": true}, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: connect to a host before uploading attachments")
	}
	up, err := client.UploadMessageAttachment(ctx, roomID, filename, mediaType, data, idemKey)
	if err != nil {
		return nil, "", err
	}
	return map[string]any{"upload": up}, "", nil
}

func (r *Runtime) handleCancelUpload(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID   string `json:"room_id"`
		UploadID string `json:"upload_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	uploadID := strings.TrimSpace(p.UploadID)
	if roomID == "" || uploadID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.cancelUpload requires room_id and upload_id")
	}
	if r.hasDemo() {
		return map[string]any{"canceled": true, "upload_id": uploadID, "demo": true}, "", nil
	}
	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	if err := client.CancelMessageAttachmentUpload(ctx, roomID, uploadID); err != nil {
		return nil, "", err
	}
	return map[string]any{"canceled": true, "upload_id": uploadID}, "", nil
}

func (r *Runtime) handleMessageReaction(ctx context.Context, payload json.RawMessage, put bool) (any, string, error) {
	var p struct {
		RoomID     string `json:"room_id"`
		MessageID  string `json:"message_id"`
		ReactionID string `json:"reaction_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	msgID := strings.TrimSpace(p.MessageID)
	reactionID := strings.TrimSpace(p.ReactionID)
	if roomID == "" || msgID == "" || reactionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: room_id, message_id, and reaction_id are required")
	}
	if len(reactionID) > maxReactionIDBytes || containsControlChar(reactionID) || strings.Contains(reactionID, "/") {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: invalid reaction_id")
	}

	if d := r.demoRef(); d != nil {
		d.applyDemoReaction(roomID, msgID, reactionID, "act_alex", put)
		r.coalescer.MarkDirty("room:" + roomID)
		return map[string]any{
			"reacted":     put,
			"room_id":     roomID,
			"message_id":  msgID,
			"reaction_id": reactionID,
			"demo":        true,
		}, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	var err error
	if put {
		err = client.PutMessageReaction(ctx, roomID, msgID, reactionID)
	} else {
		err = client.DeleteMessageReaction(ctx, roomID, msgID, reactionID)
	}
	if err != nil {
		return nil, "", err
	}
	// Refresh cached room messages so the room:<id> snapshot reflects updated reactions immediately.
	_ = r.store.LoadRoomMessages(ctx, roomID, false)
	r.coalescer.MarkDirty("room:" + roomID)
	return map[string]any{
		"reacted":     put,
		"room_id":     roomID,
		"message_id":  msgID,
		"reaction_id": reactionID,
	}, "", nil
}

func (r *Runtime) handleMessagePin(ctx context.Context, payload json.RawMessage, pin bool) (any, string, error) {
	var p struct {
		RoomID    string `json:"room_id"`
		MessageID string `json:"message_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	msgID := strings.TrimSpace(p.MessageID)
	if roomID == "" || msgID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: room_id and message_id are required")
	}
	if r.hasDemo() {
		r.coalescer.MarkDirty("room:" + roomID)
		return map[string]any{
			"pinned":     pin,
			"room_id":    roomID,
			"message_id": msgID,
			"demo":       true,
		}, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	var err error
	if pin {
		err = client.PutMessagePin(ctx, roomID, msgID)
	} else {
		err = client.DeleteMessagePin(ctx, roomID, msgID)
	}
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("room:" + roomID)
	return map[string]any{
		"pinned":     pin,
		"room_id":    roomID,
		"message_id": msgID,
	}, "", nil
}

func (r *Runtime) handleListMessagePins(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID string `json:"room_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.listPins requires room_id")
	}
	if d := r.demoRef(); d != nil {
		d.mu.RLock()
		msgs := d.messages[roomID]
		var out []api.Message
		if len(msgs) > 0 {
			out = []api.Message{msgs[0]}
		} else {
			out = []api.Message{}
		}
		d.mu.RUnlock()
		return map[string]any{"room_id": roomID, "messages": out, "demo": true}, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	msgs, err := client.ListMessagePins(ctx, roomID)
	if err != nil {
		return nil, "", err
	}
	filtered := r.store.FilterAndCacheRoomPins(ctx, roomID, msgs)
	return map[string]any{"room_id": roomID, "messages": nonNilSlice(filtered)}, "", nil
}

func (r *Runtime) handleRetractMessage(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID     string   `json:"room_id"`
		MessageID  string   `json:"message_id,omitempty"`
		MessageIDs []string `json:"message_ids,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	var ids []string
	if id := strings.TrimSpace(p.MessageID); id != "" {
		ids = append(ids, id)
	}
	for _, raw := range p.MessageIDs {
		if id := strings.TrimSpace(raw); id != "" {
			ids = append(ids, id)
		}
	}
	if roomID == "" || len(ids) == 0 {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.retractMessage requires room_id and message_id")
	}
	if d := r.demoRef(); d != nil {
		ev := d.retractDemoMessages(roomID, ids)
		dirty := []string{"core", "rooms", "live", "room:" + roomID}
		r.coalescer.MarkDirty(dirty...)
		dto := toRetractedMessageEventDTO(ev)
		r.emitEvent(EventEnvelope{
			Type:  "message.retracted",
			Rev:   r.coalescer.Rev(),
			Dirty: dirty,
			Data:  dto,
		})
		return dto, "", nil
	}
	ev := r.store.RetractRoomMessages(ctx, roomID, ids)
	return toRetractedMessageEventDTO(ev), "", nil
}

func (r *Runtime) handleForwardMessage(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID         string `json:"room_id"`
		MessageID      string `json:"message_id"`
		TargetRoomID   string `json:"target_room_id"`
		IdempotencyKey string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	msgID := strings.TrimSpace(p.MessageID)
	targetRoomID := strings.TrimSpace(p.TargetRoomID)
	if roomID == "" || msgID == "" || targetRoomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.forwardMessage requires room_id, message_id, and target_room_id")
	}
	idemKey := strings.TrimSpace(p.IdempotencyKey)
	if idemKey == "" {
		idemKey = fmt.Sprintf("fwd_%d", time.Now().UnixNano())
	}

	if d := r.demoRef(); d != nil {
		fwd, err := d.forwardDemoMessage(roomID, msgID, targetRoomID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("rooms", "room:"+targetRoomID)
		return map[string]any{
			"message":        fwd,
			"target_room_id": targetRoomID,
			"demo":           true,
		}, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	fwd, err := client.ForwardRoomMessage(ctx, roomID, msgID, targetRoomID, idemKey)
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("rooms", "room:"+targetRoomID)
	return map[string]any{
		"message":        fwd,
		"target_room_id": targetRoomID,
	}, "", nil
}

func (r *Runtime) handleOpenThread(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID    string `json:"room_id"`
		MessageID string `json:"message_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	msgID := strings.TrimSpace(p.MessageID)
	if roomID == "" || msgID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.openThread requires room_id and message_id")
	}

	if d := r.demoRef(); d != nil {
		th := d.openDemoThread(roomID, msgID)
		r.coalescer.MarkDirty("rooms", "room:"+roomID, "room:"+th.ID)
		return map[string]any{
			"thread_room_id": th.ID,
			"room":           th,
			"demo":           true,
		}, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	th, err := client.CreateOrGetMessageThread(ctx, roomID, msgID)
	if err != nil {
		return nil, "", err
	}
	_ = r.store.LoadRoomMessages(ctx, th.ID, false)
	r.coalescer.MarkDirty("rooms", "room:"+roomID, "room:"+th.ID)
	return map[string]any{
		"thread_room_id": th.ID,
		"room":           th,
	}, "", nil
}

func (r *Runtime) demoSendMessageWithUploads(roomID, text string, uploadIDs []string) (api.Message, bool, error) {
	d := r.demoRef()
	if d == nil {
		return api.Message{}, false, nil
	}
	trimmed := strings.TrimSpace(text)
	if strings.TrimSpace(roomID) == "" || (trimmed == "" && len(uploadIDs) == 0) {
		return api.Message{}, true, errors.New("corebridge: room_id and text or upload_ids are required")
	}
	if trimmed != "" && len(uploadIDs) == 0 {
		msg, err := d.sendMessage(roomID, trimmed)
		return msg, true, err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.nextSeq++
	seq := d.nextSeq
	now := time.Now().UTC()
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	attachments := make([]api.MessageAttachment, 0, len(uploadIDs))
	for i, id := range uploadIDs {
		attachments = append(attachments, api.MessageAttachment{
			DocumentID:        "doc_" + id,
			DocumentVersionID: "dv_" + id,
			Filename:          fmt.Sprintf("attachment_%d", i+1),
			MediaType:         "application/octet-stream",
			SizeBytes:         1024,
		})
	}
	msg := api.Message{
		ID:          fmt.Sprintf("msg_demo_%d", seq),
		TenantID:    demoTenantID,
		RoomID:      roomID,
		RoomSeq:     &seq,
		Author:      human,
		MessageKind: "conversation",
		RawMessage:  trimmed,
		Attachments: attachments,
		CreatedAt:   now,
	}
	d.messages[roomID] = append(d.messages[roomID], msg)
	delete(d.drafts, roomID)
	summaryText := trimmed
	if summaryText == "" {
		summaryText = fmt.Sprintf("[%d attachment(s)]", len(attachments))
	}
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			d.rooms[i].LatestRoomSeq = seq
			d.rooms[i].ReadThroughRoomSeq = seq
			d.rooms[i].UnreadMessageCount = 0
			d.rooms[i].UpdatedAt = now
			d.rooms[i].LatestMessage = &api.LatestMessageSummary{
				ID:          msg.ID,
				RoomSeq:     seq,
				RawMessage:  summaryText,
				MessageKind: "conversation",
				Author:      human,
				CreatedAt:   now,
			}
			break
		}
	}
	return msg, true, nil
}

func (d *demoState) applyDemoReaction(roomID, msgID, reactionID, actorID string, add bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	msgs := d.messages[roomID]
	for i := range msgs {
		if msgs[i].ID != msgID {
			continue
		}
		reactions := append([]api.MessageReaction(nil), msgs[i].Reactions...)
		idx := -1
		for j := range reactions {
			if reactions[j].ReactionID == reactionID {
				idx = j
				break
			}
		}
		if add {
			if idx == -1 {
				reactions = append(reactions, api.MessageReaction{
					ReactionID: reactionID,
					ActorIDs:   []string{actorID},
				})
			} else if !reactions[idx].ReactedBy(actorID) {
				actors := append([]string(nil), reactions[idx].ActorIDs...)
				actors = append(actors, actorID)
				reactions[idx].ActorIDs = actors
			}
		} else if idx >= 0 {
			filtered := make([]string, 0, len(reactions[idx].ActorIDs))
			for _, id := range reactions[idx].ActorIDs {
				if id != actorID {
					filtered = append(filtered, id)
				}
			}
			if len(filtered) == 0 {
				reactions = append(reactions[:idx], reactions[idx+1:]...)
			} else {
				reactions[idx].ActorIDs = filtered
			}
		}
		msgs[i].Reactions = reactions
		d.messages[roomID] = msgs
		return
	}
}

func (d *demoState) forwardDemoMessage(fromRoomID, msgID, targetRoomID string) (api.Message, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	var source *api.Message
	for i := range d.messages[fromRoomID] {
		if d.messages[fromRoomID][i].ID == msgID {
			cp := d.messages[fromRoomID][i]
			source = &cp
			break
		}
	}
	if source == nil {
		return api.Message{}, fmt.Errorf("corebridge: demo message %q not found", msgID)
	}
	d.nextSeq++
	seq := d.nextSeq
	now := time.Now().UTC()
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	fwd := api.Message{
		ID:          fmt.Sprintf("msg_demo_fwd_%d", seq),
		TenantID:    demoTenantID,
		RoomID:      targetRoomID,
		RoomSeq:     &seq,
		Author:      human,
		MessageKind: "conversation",
		RawMessage:  source.RawMessage,
		Attachments: append([]api.MessageAttachment(nil), source.Attachments...),
		CreatedAt:   now,
	}
	d.messages[targetRoomID] = append(d.messages[targetRoomID], fwd)
	for i := range d.rooms {
		if d.rooms[i].ID == targetRoomID {
			d.rooms[i].LatestRoomSeq = seq
			d.rooms[i].UpdatedAt = now
			d.rooms[i].LatestMessage = &api.LatestMessageSummary{
				ID:          fwd.ID,
				RoomSeq:     seq,
				RawMessage:  fwd.RawMessage,
				MessageKind: "conversation",
				Author:      human,
				CreatedAt:   now,
			}
			break
		}
	}
	return fwd, nil
}

func (d *demoState) openDemoThread(roomID, msgID string) api.Room {
	d.mu.Lock()
	defer d.mu.Unlock()
	threadID := "thread_" + msgID
	now := time.Now().UTC()
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	parentCopy := roomID
	rootCopy := msgID
	th := api.Room{
		ID:            threadID,
		TenantID:      demoTenantID,
		Kind:          "thread",
		Name:          "Thread",
		CreatedBy:     human,
		ParentRoomID:  &parentCopy,
		RootMessageID: &rootCopy,
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	if _, exists := d.messages[threadID]; !exists {
		var seeded []api.Message
		for i := range d.messages[roomID] {
			if d.messages[roomID][i].ID == msgID {
				root := d.messages[roomID][i]
				root.RoomID = threadID
				seeded = append(seeded, root)
				if d.messages[roomID][i].Thread == nil {
					d.messages[roomID][i].Thread = &api.MessageThreadSummary{
						ThreadRoomID: threadID,
						ReplyCount:   0,
					}
				}
				break
			}
		}
		d.messages[threadID] = seeded
	}
	return th
}

// History navigation needs to distinguish a revoked room from an absent message.
// Keep the generic action classifier unchanged for unrelated commands.
func roomHistoryErrorCode(err error) string {
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		if apiErr.IsUnauthenticated() || apiErr.StatusCode == http.StatusForbidden {
			return "FORBIDDEN"
		}
		if apiErr.StatusCode == http.StatusNotFound {
			return "NOT_FOUND"
		}
	}
	if api.IsHostUnreachableError(err) {
		return "HOST_OFFLINE"
	}
	return classifyErrorCode(err)
}
