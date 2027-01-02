package mobilegateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type socketHead struct {
	Path string `json:"path"`
}

type socketResetPayload struct {
	Code   string `json:"code"`
	Status int    `json:"status,omitempty"`
}

// voiceBridgePath carries the authenticated Voice Bridge stream.
const voiceBridgePath = "/v1/voice-bridge"

func (s *session) authorizeVoiceBridge(ctx context.Context) (Phone, string, int) {
	phone := s.currentPhone()
	if s.recv == nil || s.send == nil || len(s.phoneKey) != 32 || phone.Pending || phone.ID == "" || len(phone.SessionDigest) == 0 {
		return Phone{}, "UNAUTHENTICATED", http.StatusUnauthorized
	}
	checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if s.gateway != nil && s.gateway.sessionValidator != nil {
		status, err := s.gateway.sessionValidator(checkCtx, phone)
		if err != nil || checkCtx.Err() != nil || !bytes.Equal(phone.SessionDigest, s.currentPhone().SessionDigest) {
			switch {
			case errors.Is(err, ErrPhoneRevoked):
				return Phone{}, "PHONE_REMOVED", http.StatusForbidden
			case errors.Is(err, ErrSessionExpired):
				return Phone{}, "SESSION_EXPIRED", http.StatusUnauthorized
			default:
				return Phone{}, "UNAUTHENTICATED", http.StatusUnauthorized
			}
		}
		if !status.ExpiresAt.IsZero() && s.updateSessionMetadata(status.AccountID, status.SessionID, status.ExpiresAt) {
			return Phone{}, "SESSION_EXPIRED", http.StatusUnauthorized
		}
		return phone, "", 0
	}
	if s.gateway != nil && s.gateway.phones != nil {
		latest, err := s.gateway.phones.Resume(checkCtx, s.phoneKey)
		if err != nil || checkCtx.Err() != nil || latest.Pending || latest.ID != phone.ID ||
			!bytes.Equal(latest.SessionDigest, phone.SessionDigest) ||
			!bytes.Equal(phone.SessionDigest, s.currentPhone().SessionDigest) {
			switch {
			case errors.Is(err, ErrPhoneRevoked), errors.Is(err, ErrUnknownPhone):
				return Phone{}, "PHONE_REMOVED", http.StatusForbidden
			case errors.Is(err, ErrSessionExpired):
				return Phone{}, "SESSION_EXPIRED", http.StatusUnauthorized
			default:
				return Phone{}, "UNAUTHENTICATED", http.StatusUnauthorized
			}
		}
		if !latest.SessionExpiresAt.IsZero() && s.updateSessionMetadata(latest.AccountID, latest.SessionID, latest.SessionExpiresAt) {
			return Phone{}, "SESSION_EXPIRED", http.StatusUnauthorized
		}
		return phone, "", 0
	}
	return Phone{}, "UNAUTHENTICATED", http.StatusUnauthorized
}

func (s *session) dispatchSocket(st *stream, raw []byte) {
	defer st.finish()
	var head socketHead
	decodeErr := json.Unmarshal(raw, &head)
	if decodeErr == nil && isTunnelPath(head.Path) {
		s.dispatchTunnel(st, raw, head.Path)
		return
	}
	if decodeErr != nil || head.Path != voiceBridgePath {
		_ = s.emitUrgentJSON(st.ctx, frameReset, st.id, resetPayload{Code: "NOT_FOUND"})
		return
	}
	phone, rejectCode, rejectStatus := s.authorizeVoiceBridge(st.ctx)
	if rejectCode != "" {
		_ = s.emitUrgentJSON(st.ctx, frameReset, st.id, socketResetPayload{Code: rejectCode, Status: rejectStatus})
		return
	}
	if s.gateway.voiceBridgeURL == "" {
		_ = s.emitUrgentJSON(st.ctx, frameReset, st.id, resetPayload{Code: "VOICE_UNAVAILABLE"})
		return
	}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+s.gateway.voiceBridgeToken)
	header.Set("X-Linger-Phone-Id", phone.ID)
	dialer := websocket.Dialer{HandshakeTimeout: handshakeTimeout}
	conn, response, err := dialer.DialContext(st.ctx, s.gateway.voiceBridgeURL, header)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		s.logger.Warn("mobile.voice_bridge_unreachable", "error", err)
		_ = s.emitUrgentJSON(st.ctx, frameReset, st.id, resetPayload{Code: "VOICE_UNAVAILABLE"})
		return
	}
	var closeOnce sync.Once
	closeConn := func() {
		closeOnce.Do(func() {
			_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), deadline(time.Second))
			_ = conn.Close()
		})
	}
	defer closeConn()
	conn.SetReadLimit(maxFramePayload)
	switched, _ := json.Marshal(responseHead{Status: http.StatusSwitchingProtocols, Headers: map[string][]string{}})
	if err := s.emitUrgent(st.ctx, frameResponse, st.id, switched); err != nil {
		return
	}

	ctx, cancel := context.WithCancel(st.ctx)
	defer cancel()

	bridgeDone := make(chan struct{})
	// Bridge to phone: forward every message until the bridge closes or the
	// stream is explicitly reset/aborted. The single exit path below emits
	// frameEnd once after this reader finishes.
	go func() {
		defer close(bridgeDone)
		defer cancel()
		for {
			kind, message, err := conn.ReadMessage()
			if err != nil {
				return
			}
			frameKind := frameData
			if kind == websocket.TextMessage {
				frameKind = frameText
			}
			if err := s.emitUrgent(st.ctx, frameKind, st.id, message); err != nil {
				return
			}
		}
	}()

	// Stop the bridge and wake st.next() on normal exit without calling
	// st.abort (which cancels st.ctx and purges queued outbound frames).
	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		<-ctx.Done()
		st.stopInput(context.Canceled)
		_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), deadline(writeTimeout))
		_ = conn.Close()
	}()

	// Phone to bridge.
	for {
		item, err := st.next()
		if err != nil {
			break
		}
		kind := websocket.BinaryMessage
		if item.kind == frameText {
			kind = websocket.TextMessage
		}
		_ = conn.SetWriteDeadline(deadline(writeTimeout))
		if err := conn.WriteMessage(kind, item.data); err != nil {
			break
		}
	}

	cancel()
	<-closeDone
	<-bridgeDone

	// Single exit path: emit exactly one frameEnd unless the stream was
	// explicitly reset or the session shut down (st.ctx cancelled). Waiting on
	// a full urgent queue observes st.ctx so a reset aborts immediately without
	// enqueuing a stale End after purgeStream.
	if st.ctx.Err() == nil {
		_ = s.emitUrgent(st.ctx, frameEnd, st.id, nil)
	}
}
