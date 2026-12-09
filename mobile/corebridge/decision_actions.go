package corebridge

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// MailCanvasResultDTO wraps a Mail Canvas state returned by mail.get / mail.send / mail.decline.
type MailCanvasResultDTO struct {
	DocumentID string              `json:"document_id"`
	Mail       api.MailCanvasState `json:"mail"`
}

type decideCardPayload struct {
	RoomID           string                             `json:"room_id"`
	DecisionID       string                             `json:"decision_id"`
	Request          api.DecisionRequest                `json:"request"`
	Payload          *api.DecisionRequest               `json:"payload,omitempty"`
	Decision         string                             `json:"decision,omitempty"`
	ExpectedVersion  int64                              `json:"expected_version,omitempty"`
	Comment          *string                            `json:"comment,omitempty"`
	Note             *string                            `json:"note,omitempty"`
	ConnectionID     *string                            `json:"connection_id,omitempty"`
	Remember         bool                               `json:"remember,omitempty"`
	ApprovalScope    string                             `json:"approval_scope,omitempty"`
	Answers          map[string]api.DecisionAnswerValue `json:"answers,omitempty"`
	Links            []string                           `json:"links,omitempty"`
	QuestionID       string                             `json:"question_id,omitempty"`
	SelectedOptionID string                             `json:"selected_option_id,omitempty"`
}

func decodeDecideCardPayload(raw json.RawMessage) (decideCardPayload, error) {
	var p decideCardPayload
	if err := decodePayload(raw, &p); err != nil {
		return decideCardPayload{}, err
	}
	if p.Payload != nil {
		if p.Request.Decision == "" {
			p.Request.Decision = p.Payload.Decision
		}
		if p.Request.ExpectedVersion == 0 {
			p.Request.ExpectedVersion = p.Payload.ExpectedVersion
		}
		if p.Request.Comment == nil {
			p.Request.Comment = p.Payload.Comment
		}
		if p.Request.ConnectionID == nil {
			p.Request.ConnectionID = p.Payload.ConnectionID
		}
		if !p.Request.Remember && p.Payload.Remember {
			p.Request.Remember = true
		}
		if p.Request.ApprovalScope == "" {
			p.Request.ApprovalScope = p.Payload.ApprovalScope
		}
		if len(p.Request.Answers) == 0 && len(p.Payload.Answers) > 0 {
			p.Request.Answers = p.Payload.Answers
		}
		if len(p.Request.AttachmentUploadIDs) == 0 && len(p.Payload.AttachmentUploadIDs) > 0 {
			p.Request.AttachmentUploadIDs = p.Payload.AttachmentUploadIDs
		}
		if len(p.Request.Links) == 0 && len(p.Payload.Links) > 0 {
			p.Request.Links = p.Payload.Links
		}
	}
	if p.Request.Decision == "" && strings.TrimSpace(p.Decision) != "" {
		p.Request.Decision = strings.TrimSpace(p.Decision)
	}
	if p.Request.ExpectedVersion == 0 && p.ExpectedVersion > 0 {
		p.Request.ExpectedVersion = p.ExpectedVersion
	}
	if p.Request.Comment == nil {
		if p.Comment != nil && strings.TrimSpace(*p.Comment) != "" {
			c := strings.TrimSpace(*p.Comment)
			p.Request.Comment = &c
		} else if p.Note != nil && strings.TrimSpace(*p.Note) != "" {
			c := strings.TrimSpace(*p.Note)
			p.Request.Comment = &c
		}
	}
	if p.Request.ConnectionID == nil && p.ConnectionID != nil && strings.TrimSpace(*p.ConnectionID) != "" {
		cid := strings.TrimSpace(*p.ConnectionID)
		p.Request.ConnectionID = &cid
	}
	if !p.Request.Remember && p.Remember {
		p.Request.Remember = true
	}
	if p.Request.ApprovalScope == "" && strings.TrimSpace(p.ApprovalScope) != "" {
		p.Request.ApprovalScope = strings.TrimSpace(p.ApprovalScope)
	}
	if len(p.Request.Links) == 0 && len(p.Links) > 0 {
		p.Request.Links = p.Links
	}
	if len(p.Request.Answers) == 0 && len(p.Answers) > 0 {
		p.Request.Answers = p.Answers
	}
	if len(p.Request.Answers) == 0 && strings.TrimSpace(p.SelectedOptionID) != "" {
		qid := strings.TrimSpace(p.QuestionID)
		if qid == "" {
			qid = "default"
		}
		p.Request.Answers = map[string]api.DecisionAnswerValue{
			qid: {Selected: []string{strings.TrimSpace(p.SelectedOptionID)}},
		}
	}
	return p, nil
}

func (r *Runtime) dispatchDecisionAction(ctx context.Context, actionType string, payload json.RawMessage) (any, string, bool, error) {
	switch actionType {
	case "decisions.screenshot":
		var p struct {
			DecisionID   string `json:"decision_id"`
			ForceRefresh bool   `json:"force_refresh"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", true, err
		}
		decisionID := strings.TrimSpace(p.DecisionID)
		if decisionID == "" {
			return nil, "INVALID_PAYLOAD", true, errors.New("corebridge: decisions.screenshot requires decision_id")
		}
		res, code, err := r.fetchDecisionScreenshot(ctx, decisionID, p.ForceRefresh)
		return res, code, true, err

	case "mail.get":
		var p struct {
			DocumentID string `json:"document_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", true, err
		}
		docID := strings.TrimSpace(p.DocumentID)
		if docID == "" {
			return nil, "INVALID_PAYLOAD", true, errors.New("corebridge: mail.get requires document_id")
		}
		client := r.store.Client()
		if client == nil {
			return nil, "NOT_CONNECTED", true, errors.New("corebridge: not connected to a host")
		}
		st, err := client.GetMailCanvas(ctx, docID)
		if err != nil {
			return nil, "", true, err
		}
		return MailCanvasResultDTO{DocumentID: docID, Mail: st}, "", true, nil

	case "mail.send":
		var p struct {
			DocumentID   string `json:"document_id"`
			ConnectionID string `json:"connection_id,omitempty"`
			RequestID    string `json:"request_id,omitempty"`
			SourceDigest string `json:"source_digest"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", true, err
		}
		docID := strings.TrimSpace(p.DocumentID)
		digest := strings.TrimSpace(p.SourceDigest)
		if docID == "" || digest == "" {
			return nil, "INVALID_PAYLOAD", true, errors.New("corebridge: mail.send requires document_id and source_digest")
		}
		reqID := strings.TrimSpace(p.RequestID)
		if reqID == "" {
			reqID = randomPrefixedHex("mail_", 8)
		}
		client := r.store.Client()
		if client == nil {
			return nil, "NOT_CONNECTED", true, errors.New("corebridge: not connected to a host")
		}
		updated, err := client.SendMailCanvas(ctx, docID, api.SendMailCanvasRequest{
			ConnectionID: strings.TrimSpace(p.ConnectionID),
			RequestID:    reqID,
			SourceDigest: digest,
		})
		if err != nil {
			return nil, "", true, err
		}
		return MailCanvasResultDTO{DocumentID: docID, Mail: updated}, "", true, nil

	case "mail.decline":
		var p struct {
			DocumentID string `json:"document_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", true, err
		}
		docID := strings.TrimSpace(p.DocumentID)
		if docID == "" {
			return nil, "INVALID_PAYLOAD", true, errors.New("corebridge: mail.decline requires document_id")
		}
		client := r.store.Client()
		if client == nil {
			return nil, "NOT_CONNECTED", true, errors.New("corebridge: not connected to a host")
		}
		updated, err := client.DeclineMailCanvas(ctx, docID)
		if err != nil {
			return nil, "", true, err
		}
		return MailCanvasResultDTO{DocumentID: docID, Mail: updated}, "", true, nil

	case "rooms.juryGuard":
		client := r.store.Client()
		if client == nil {
			return nil, "NOT_CONNECTED", true, errors.New("corebridge: not connected to a host")
		}
		guard, err := client.GetLocalArenaGuard(ctx)
		if err != nil {
			return nil, "", true, err
		}
		return guard, "", true, nil

	case "rooms.juryDebate":
		var req api.LocalArenaDebateRequest
		if err := decodePayload(payload, &req); err != nil {
			return nil, "INVALID_PAYLOAD", true, err
		}
		req.Topic = strings.TrimSpace(req.Topic)
		if req.Topic == "" {
			return nil, "INVALID_PAYLOAD", true, errors.New("corebridge: rooms.juryDebate requires topic")
		}
		if utf8.RuneCountInString(req.Topic) > api.MaxJuryTopicRunes {
			return nil, "INVALID_PAYLOAD", true, fmt.Errorf("corebridge: topic exceeds %d characters", api.MaxJuryTopicRunes)
		}
		if len(req.Personas) < api.MinJuryJurors || len(req.Personas) > api.MaxJuryJurors {
			return nil, "INVALID_PAYLOAD", true, fmt.Errorf("corebridge: personas must contain %d to %d entries", api.MinJuryJurors, api.MaxJuryJurors)
		}
		client := r.store.Client()
		if client == nil {
			return nil, "NOT_CONNECTED", true, errors.New("corebridge: not connected to a host")
		}
		// Local multi-persona debates can exceed the default 30s action timeout;
		// honor the 120s arena ceiling while still respecting Runtime.Stop cancellation.
		debateCtx, cancel := context.WithTimeout(r.baseCtx, api.DefaultLocalArenaDebateTimeout)
		defer cancel()
		resp, err := client.RunLocalArenaDebate(debateCtx, req)
		if err != nil {
			return nil, "", true, err
		}
		return resp, "", true, nil

	case "rooms.juryVerdict":
		var p struct {
			RoomID         string                    `json:"room_id"`
			VerdictCard    api.JuryVerdictCard       `json:"verdict_card"`
			Format         api.RoomJuryVerdictFormat `json:"format,omitempty"`
			IdempotencyKey string                    `json:"idempotency_key,omitempty"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", true, err
		}
		roomID := strings.TrimSpace(p.RoomID)
		if roomID == "" {
			return nil, "INVALID_PAYLOAD", true, errors.New("corebridge: rooms.juryVerdict requires room_id")
		}
		if p.VerdictCard.SchemaVersion != 1 || len(p.VerdictCard.Jurors) == 0 || len(p.VerdictCard.Jurors) > api.MaxJuryJurors {
			return nil, "INVALID_PAYLOAD", true, errors.New("corebridge: rooms.juryVerdict requires a valid schema_version=1 verdict_card")
		}
		format := p.Format
		if format == "" {
			format = api.RoomJuryFormatHTMLCard
		}
		idemKey := strings.TrimSpace(p.IdempotencyKey)
		if idemKey == "" {
			idemKey = randomPrefixedHex("mob-jury-", 12)
		}
		client := r.store.Client()
		if client == nil {
			return nil, "NOT_CONNECTED", true, errors.New("corebridge: not connected to a host")
		}
		resp, err := client.PostRoomJuryVerdict(ctx, roomID, api.PostRoomJuryVerdictRequest{
			VerdictCard: p.VerdictCard,
			Format:      format,
		}, idemKey)
		if err != nil {
			return nil, "", true, err
		}
		_ = r.store.LoadRoomMessages(ctx, roomID, false)
		r.coalescer.MarkDirty("rooms", "room:"+roomID)
		return resp, "", true, nil

	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) fetchDecisionScreenshot(ctx context.Context, decisionID string, forceRefresh bool) (MediaFetchResult, string, error) {
	client := r.store.Client()
	if client == nil {
		return MediaFetchResult{}, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	snap := r.store.Snapshot()
	scopeKey := strings.TrimRight(strings.TrimSpace(snap.ActiveEndpoint), "/")
	if scopeKey == "" {
		scopeKey = strings.TrimRight(strings.TrimSpace(client.BaseURL()), "/")
	}
	sum := sha256.Sum256([]byte("decision-screenshot\x00" + scopeKey + "\x00" + decisionID))
	key := hex.EncodeToString(sum[:])

	m := r.media
	if m == nil {
		return MediaFetchResult{}, "ACTION_FAILED", errors.New("corebridge: media cache unavailable")
	}
	unlock := m.acquireKeyLock(key)
	defer unlock()

	metaDir := filepath.Join(m.dir, "meta")
	metaPath := filepath.Join(metaDir, key+".meta")

	m.clearMu.RLock()
	startGen := m.gen
	var prevPath string
	if existing, ok := m.findCachedLocked(key, metaPath); ok {
		if !forceRefresh {
			m.clearMu.RUnlock()
			return existing, "", nil
		}
		prevPath = existing.Path
	}
	m.clearMu.RUnlock()

	raw, contentType, err := client.GetDecisionScreenshot(ctx, decisionID)
	if err != nil {
		return MediaFetchResult{}, "", err
	}
	if len(raw) == 0 {
		return MediaFetchResult{}, "ACTION_FAILED", errors.New("corebridge: empty decision screenshot response")
	}
	if len(raw) > maxMediaFetchBytes {
		return MediaFetchResult{}, "ACTION_FAILED", fmt.Errorf("corebridge: decision screenshot exceeds %d bytes", maxMediaFetchBytes)
	}

	contentType = strings.TrimSpace(contentType)
	if mediaType, _, pErr := mime.ParseMediaType(contentType); pErr == nil && mediaType != "" {
		contentType = mediaType
	}
	if contentType == "" {
		contentType = "image/png"
	}
	ext := mediaExtension(contentType, "/v0/decisions/"+url.PathEscape(decisionID)+"/screenshot")
	dstPath := filepath.Join(m.dir, key+ext)

	m.clearMu.RLock()
	if m.gen != startGen {
		m.clearMu.RUnlock()
		return MediaFetchResult{}, "ACTION_FAILED", errors.New("corebridge: media cache cleared during fetch")
	}
	if err := os.MkdirAll(m.dir, 0o700); err != nil {
		m.clearMu.RUnlock()
		return MediaFetchResult{}, "ACTION_FAILED", fmt.Errorf("corebridge: create media cache dir: %w", err)
	}
	tmpFile, err := os.CreateTemp(m.dir, ".tmp-"+key+"-*")
	m.clearMu.RUnlock()
	if err != nil {
		return MediaFetchResult{}, "ACTION_FAILED", err
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Chmod(0o600)
	_, writeErr := tmpFile.Write(raw)
	closeErr := tmpFile.Close()
	if writeErr != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", writeErr
	}
	if closeErr != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", closeErr
	}

	m.clearMu.RLock()
	defer m.clearMu.RUnlock()
	if m.gen != startGen {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", errors.New("corebridge: media cache cleared during fetch")
	}
	if err := os.MkdirAll(metaDir, 0o700); err != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", fmt.Errorf("corebridge: create media meta dir: %w", err)
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", err
	}
	if prevPath != "" && prevPath != dstPath {
		_ = os.Remove(prevPath)
	}
	metaTmp := metaPath + ".tmp"
	if wErr := os.WriteFile(metaTmp, []byte(contentType+"\n"+ext), 0o600); wErr == nil {
		_ = os.Rename(metaTmp, metaPath)
	}
	return MediaFetchResult{
		Path:   dstPath,
		Mime:   contentType,
		Bytes:  int64(len(raw)),
		Cached: false,
	}, "", nil
}

func randomPrefixedHex(prefix string, numBytes int) string {
	b := make([]byte, numBytes)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}
