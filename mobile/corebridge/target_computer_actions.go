package corebridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/state"
)

// TargetComputerOptionDTO projects one paired Local Computer with deterministic
// same-name disambiguation metadata for mobile room chat pickers.
type TargetComputerOptionDTO struct {
	ComputerID         string `json:"computer_id"`
	DisplayName        string `json:"display_name"`
	ShortID            string `json:"short_id"`
	DisambiguatedLabel string `json:"disambiguated_label"`
	HasDuplicateName   bool   `json:"has_duplicate_name"`
	Status             string `json:"status"`
	UpgradeRequired    bool   `json:"upgrade_required"`
	Available          bool   `json:"available"`
	Platform           string `json:"platform,omitempty"`
}

// TargetComputerListDTO is returned by computers.list for the active workspace.
type TargetComputerListDTO struct {
	Computers []TargetComputerOptionDTO `json:"computers"`
	Loaded    bool                      `json:"loaded"`
	Demo      bool                      `json:"demo,omitempty"`
}

// TargetComputerRevalidateOutboxDTO is returned by computers.revalidateOutbox
// after refreshing computer availability, re-arming paused outbox rows for an
// explicit user retry or replacement choice, and draining the message outbox.
type TargetComputerRevalidateOutboxDTO struct {
	RoomID           string                    `json:"room_id"`
	TargetComputerID string                    `json:"target_computer_id,omitempty"`
	RevalidatedCount int                       `json:"revalidated_count"`
	DrainedCount     int                       `json:"drained_count"`
	Computers        []TargetComputerOptionDTO `json:"computers"`
	Loaded           bool                      `json:"loaded"`
	Demo             bool                      `json:"demo,omitempty"`
}

// RoomDraftMetaDTO is returned by rooms.getDraftMeta and rooms.setDraftMeta.
type RoomDraftMetaDTO struct {
	RoomID           string              `json:"room_id"`
	Text             string              `json:"text"`
	ReplyToID        string              `json:"reply_to_id,omitempty"`
	InlineQuotes     []state.InlineQuote `json:"inline_quotes,omitempty"`
	TargetComputerID string              `json:"target_computer_id,omitempty"`
}

// optionalNonNullString rejects explicit JSON null values on target_computer_id
// so a pinned send can never silently downgrade to default delivery.
type optionalNonNullString struct {
	present bool
	value   string
}

func (o *optionalNonNullString) UnmarshalJSON(data []byte) error {
	if o.present {
		return errors.New("corebridge: duplicate target_computer_id")
	}
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return errors.New("corebridge: target_computer_id must not be null")
	}
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return errors.New("corebridge: target_computer_id must be a string")
	}
	o.present = true
	o.value = strings.TrimSpace(s)
	return nil
}

func rejectDuplicateTargetComputerField(raw json.RawMessage) error {
	return rejectDuplicateJSONFields(raw, "target_computer_id")
}

func rejectDuplicateJSONFields(raw json.RawMessage, fields ...string) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil
	}
	tracked := make(map[string]bool, len(fields))
	for _, f := range fields {
		tracked[f] = false
	}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return err
		}
		key, _ := keyTok.(string)
		if seen, ok := tracked[key]; ok {
			if seen {
				return fmt.Errorf("corebridge: duplicate %s", key)
			}
			tracked[key] = true
		}
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			return err
		}
	}
	return nil
}

func buildTargetComputerOptions(computers []api.LocalComputer) []TargetComputerOptionDTO {
	out := make([]TargetComputerOptionDTO, 0, len(computers))
	for _, c := range computers {
		platform := ""
		if c.Platform != nil {
			platform = strings.TrimSpace(*c.Platform)
		}
		out = append(out, TargetComputerOptionDTO{
			ComputerID:         c.ComputerID,
			DisplayName:        c.DisplayName,
			ShortID:            api.ShortComputerID(c.ComputerID, computers),
			DisambiguatedLabel: api.DisambiguatedComputerLabel(c, computers),
			HasDuplicateName:   api.HasDuplicateComputerDisplayName(c, computers),
			Status:             c.Status,
			UpgradeRequired:    c.UpgradeRequired,
			Available:          api.IsLocalComputerAvailable(c),
			Platform:           platform,
		})
	}
	return out
}

func (r *Runtime) handleListTargetComputers(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Refresh *bool `json:"refresh,omitempty"`
	}
	if len(bytes.TrimSpace(payload)) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	if d := r.demoRef(); d != nil {
		d.mu.RLock()
		computers := slices.Clone(d.computers)
		d.mu.RUnlock()
		return TargetComputerListDTO{
			Computers: buildTargetComputerOptions(computers),
			Loaded:    true,
			Demo:      true,
		}, "", nil
	}

	wantRefresh := p.Refresh == nil || *p.Refresh
	if wantRefresh {
		if live, err := r.store.RefreshLocalComputers(ctx); err == nil {
			r.coalescer.MarkDirty("live")
			return TargetComputerListDTO{
				Computers: buildTargetComputerOptions(live),
				Loaded:    true,
			}, "", nil
		} else if errors.Is(err, context.Canceled) {
			return nil, "WORKSPACE_CHANGED", err
		}
	}

	cached, loaded := r.store.Computers()
	return TargetComputerListDTO{
		Computers: buildTargetComputerOptions(cached),
		Loaded:    loaded,
	}, "", nil
}

func validateTargetComputerOnline(targetID string, computers []api.LocalComputer) (string, error) {
	cleanID := strings.TrimSpace(targetID)
	if cleanID == "" {
		return "", nil
	}
	for _, c := range computers {
		if strings.TrimSpace(c.ComputerID) != cleanID {
			continue
		}
		if !api.IsLocalComputerAvailable(c) {
			return api.ErrCodeTargetComputerOffline, &state.TargetComputerError{
				Code:       api.ErrCodeTargetComputerOffline,
				ComputerID: cleanID,
			}
		}
		return "", nil
	}
	return api.ErrCodeTargetComputerUnavailable, &state.TargetComputerError{
		Code:       api.ErrCodeTargetComputerUnavailable,
		ComputerID: cleanID,
	}
}

func (r *Runtime) handleRevalidateTargetComputerOutbox(ctx context.Context, payload json.RawMessage) (any, string, error) {
	if err := rejectDuplicateJSONFields(payload, "target_computer_id", "replacement_computer_id"); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	var p struct {
		RoomID                string                `json:"room_id"`
		TargetComputerID      optionalNonNullString `json:"target_computer_id,omitempty"`
		ReplacementComputerID optionalNonNullString `json:"replacement_computer_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computers.revalidateOutbox requires room_id")
	}

	targetID := ""
	if p.TargetComputerID.present {
		targetID = p.TargetComputerID.value
	}
	var replacementPtr *string
	effectiveTarget := targetID
	if p.ReplacementComputerID.present {
		v := p.ReplacementComputerID.value
		replacementPtr = &v
		effectiveTarget = v
	}

	if d := r.demoRef(); d != nil {
		d.mu.RLock()
		computers := slices.Clone(d.computers)
		d.mu.RUnlock()
		if code, tcErr := validateTargetComputerOnline(effectiveTarget, computers); tcErr != nil {
			return nil, code, tcErr
		}
		return TargetComputerRevalidateOutboxDTO{
			RoomID:           roomID,
			TargetComputerID: effectiveTarget,
			RevalidatedCount: 0,
			DrainedCount:     0,
			Computers:        buildTargetComputerOptions(computers),
			Loaded:           true,
			Demo:             true,
		}, "", nil
	}

	explicitAutomaticSwitch := replacementPtr != nil && *replacementPtr == ""

	var computers []api.LocalComputer
	var freshRoster []api.LocalComputer
	loaded := false
	if live, err := r.store.RefreshLocalComputers(ctx); err == nil {
		computers = live
		freshRoster = live
		loaded = true
		r.coalescer.MarkDirty("live")
	} else if errors.Is(err, context.Canceled) {
		return nil, "WORKSPACE_CHANGED", err
	} else if !explicitAutomaticSwitch {
		return nil, api.ErrCodeTargetComputerUnavailable, &state.TargetComputerError{
			Code:       api.ErrCodeTargetComputerUnavailable,
			ComputerID: effectiveTarget,
			Err:        err,
		}
	} else {
		computers, loaded = r.store.Computers()
	}

	if effectiveTarget != "" {
		if code, tcErr := validateTargetComputerOnline(effectiveTarget, freshRoster); tcErr != nil {
			return nil, code, tcErr
		}
	}

	revalidated, drained, drainErr := r.store.RevalidateAndDrainPausedTargetOutbox(ctx, roomID, targetID, replacementPtr, freshRoster)
	r.coalescer.MarkDirty("live")
	r.coalescer.MarkDirty("room:" + roomID)
	if drainErr != nil {
		var tcErr *state.TargetComputerError
		if errors.As(drainErr, &tcErr) {
			if revalidated == 0 || (effectiveTarget != "" && strings.TrimSpace(tcErr.ComputerID) == effectiveTarget) {
				return nil, tcErr.Code, drainErr
			}
		} else {
			return nil, "OUTBOX_ERROR", drainErr
		}
	}
	return TargetComputerRevalidateOutboxDTO{
		RoomID:           roomID,
		TargetComputerID: effectiveTarget,
		RevalidatedCount: revalidated,
		DrainedCount:     drained,
		Computers:        buildTargetComputerOptions(computers),
		Loaded:           loaded,
	}, "", nil
}

func (r *Runtime) handleSetRoomDraftMeta(ctx context.Context, payload json.RawMessage) (any, string, error) {
	if err := rejectDuplicateTargetComputerField(payload); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	var p struct {
		RoomID           string                `json:"room_id"`
		Text             *string               `json:"text,omitempty"`
		ReplyToID        *string               `json:"reply_to_id,omitempty"`
		InlineQuotes     *[]state.InlineQuote  `json:"inline_quotes,omitempty"`
		TargetComputerID optionalNonNullString `json:"target_computer_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.setDraftMeta requires room_id")
	}

	var targetPtr *string
	if p.TargetComputerID.present {
		v := p.TargetComputerID.value
		targetPtr = &v
	}

	if d := r.demoRef(); d != nil {
		d.mu.RLock()
		curText := d.drafts[roomID]
		curMeta := d.draftMeta[roomID]
		d.mu.RUnlock()
		nextText := curText
		if p.Text != nil {
			nextText = *p.Text
		}
		nextReply := curMeta.ReplyToID
		if p.ReplyToID != nil {
			nextReply = *p.ReplyToID
		}
		nextQuotes := curMeta.InlineQuotes
		if p.InlineQuotes != nil {
			nextQuotes = *p.InlineQuotes
		}
		d.setDraftWithFullMeta(roomID, nextText, nextReply, nextQuotes, targetPtr)
		d.mu.RLock()
		savedText := d.drafts[roomID]
		savedMeta := d.draftMeta[roomID]
		d.mu.RUnlock()
		r.coalescer.MarkDirty("room:" + roomID)
		return RoomDraftMetaDTO{
			RoomID:           roomID,
			Text:             savedText,
			ReplyToID:        savedMeta.ReplyToID,
			InlineQuotes:     savedMeta.InlineQuotes,
			TargetComputerID: savedMeta.TargetComputerID,
		}, "", nil
	}

	curText := r.store.GetDraft(roomID)
	curMeta := r.store.GetDraftMeta(roomID)
	nextText := curText
	if p.Text != nil {
		nextText = *p.Text
	}
	nextReply := curMeta.ReplyToID
	if p.ReplyToID != nil {
		nextReply = *p.ReplyToID
	}
	nextQuotes := curMeta.InlineQuotes
	if p.InlineQuotes != nil {
		nextQuotes = *p.InlineQuotes
	}
	r.store.SetDraftWithFullMetaFor(ctx, roomID, nextText, nextReply, nextQuotes, targetPtr)
	savedMeta := r.store.GetDraftMeta(roomID)
	r.coalescer.MarkDirty("room:" + roomID)
	return RoomDraftMetaDTO{
		RoomID:           roomID,
		Text:             r.store.GetDraft(roomID),
		ReplyToID:        savedMeta.ReplyToID,
		InlineQuotes:     savedMeta.InlineQuotes,
		TargetComputerID: savedMeta.TargetComputerID,
	}, "", nil
}

func (r *Runtime) handleGetRoomDraftMeta(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID string `json:"room_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.getDraftMeta requires room_id")
	}
	if d := r.demoRef(); d != nil {
		d.mu.RLock()
		text := d.drafts[roomID]
		meta := d.draftMeta[roomID]
		d.mu.RUnlock()
		return RoomDraftMetaDTO{
			RoomID:           roomID,
			Text:             text,
			ReplyToID:        meta.ReplyToID,
			InlineQuotes:     meta.InlineQuotes,
			TargetComputerID: meta.TargetComputerID,
		}, "", nil
	}
	meta := r.store.GetDraftMeta(roomID)
	return RoomDraftMetaDTO{
		RoomID:           roomID,
		Text:             r.store.GetDraft(roomID),
		ReplyToID:        meta.ReplyToID,
		InlineQuotes:     meta.InlineQuotes,
		TargetComputerID: meta.TargetComputerID,
	}, "", nil
}

func (r *Runtime) demoSendMessageWithTarget(p roomSendPayload) (api.Message, string, bool, error) {
	d := r.demoRef()
	if d == nil {
		return api.Message{}, "", false, nil
	}
	roomID := strings.TrimSpace(p.RoomID)
	trimmed := strings.TrimSpace(p.Text)
	if roomID == "" || (trimmed == "" && len(p.UploadIDs) == 0) {
		return api.Message{}, "INVALID_PAYLOAD", true, errors.New("corebridge: room_id and text or upload_ids are required")
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	targetID := p.TargetComputerID.value
	if !p.TargetComputerID.present && !p.effectivePreserveDraft() {
		targetID = strings.TrimSpace(d.draftMeta[roomID].TargetComputerID)
	}
	if targetID != "" {
		var found *api.LocalComputer
		for i := range d.computers {
			if d.computers[i].ComputerID == targetID {
				cp := d.computers[i]
				found = &cp
				break
			}
		}
		if found == nil {
			return api.Message{}, api.ErrCodeTargetComputerUnavailable, true, &state.TargetComputerError{
				Code:       api.ErrCodeTargetComputerUnavailable,
				ComputerID: targetID,
			}
		}
		if !api.IsLocalComputerAvailable(*found) {
			return api.Message{}, api.ErrCodeTargetComputerOffline, true, &state.TargetComputerError{
				Code:       api.ErrCodeTargetComputerOffline,
				ComputerID: targetID,
			}
		}
	}

	d.nextSeq++
	seq := d.nextSeq
	now := time.Now().UTC()
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	attachments := make([]api.MessageAttachment, 0, len(p.UploadIDs))
	for i, id := range p.UploadIDs {
		attachments = append(attachments, api.MessageAttachment{
			DocumentID:        "doc_" + id,
			DocumentVersionID: "dv_" + id,
			Filename:          fmt.Sprintf("attachment_%d", i+1),
			MediaType:         "application/octet-stream",
			SizeBytes:         1024,
		})
	}
	segments := []api.MessageSegment{}
	if trimmed != "" {
		segments = append(segments, api.MessageSegment{Type: "text", Content: trimmed})
	}
	msg := api.Message{
		ID:               fmt.Sprintf("msg_demo_%d", seq),
		TenantID:         demoTenantID,
		RoomID:           roomID,
		RoomSeq:          &seq,
		Author:           human,
		MessageKind:      "conversation",
		RawMessage:       trimmed,
		Segments:         segments,
		Attachments:      attachments,
		TargetComputerID: targetID,
		CreatedAt:        now,
	}
	d.messages[roomID] = append(d.messages[roomID], msg)
	if !p.effectivePreserveDraft() {
		delete(d.drafts, roomID)
		delete(d.draftMeta, roomID)
	}
	summaryText := trimmed
	if summaryText == "" {
		summaryText = fmt.Sprintf("[%d attachment(s)]", len(attachments))
	}
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			d.rooms[i].LatestMessage = &api.LatestMessageSummary{
				ID:          msg.ID,
				RoomSeq:     seq,
				RawMessage:  summaryText,
				MessageKind: msg.MessageKind,
				Author:      human,
				CreatedAt:   now,
			}
			d.rooms[i].LatestRoomSeq = seq
			d.rooms[i].ReadThroughRoomSeq = seq
			d.rooms[i].UnreadMessageCount = 0
			d.rooms[i].UpdatedAt = now
			break
		}
	}
	return msg, "", true, nil
}
