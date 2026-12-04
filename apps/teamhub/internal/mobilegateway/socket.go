package mobilegateway

import (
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

// voiceBridgePath is the only message stream a phone may open.
const voiceBridgePath = "/v1/voice-bridge"

func (s *session) dispatchSocket(st *stream, raw []byte) {
	defer st.finish()
	var head socketHead
	if err := json.Unmarshal(raw, &head); err != nil || head.Path != voiceBridgePath {
		_ = s.emitJSON(st.ctx, frameReset, st.id, resetPayload{Code: "NOT_FOUND"})
		return
	}
	if s.gateway.voiceBridgeURL == "" {
		_ = s.emitJSON(st.ctx, frameReset, st.id, resetPayload{Code: "VOICE_UNAVAILABLE"})
		return
	}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+s.gateway.voiceBridgeToken)
	header.Set("X-Linger-Phone-Id", s.currentPhone().ID)
	dialer := websocket.Dialer{HandshakeTimeout: handshakeTimeout}
	conn, response, err := dialer.DialContext(st.ctx, s.gateway.voiceBridgeURL, header)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		s.logger.Warn("mobile.voice_bridge_unreachable", "error", err)
		_ = s.emitJSON(st.ctx, frameReset, st.id, resetPayload{Code: "VOICE_UNAVAILABLE"})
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
	var wg sync.WaitGroup
	defer func() {
		cancel()
		closeConn()
		wg.Wait()
	}()
	// Bridge to phone.
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer cancel()
		for {
			kind, message, err := conn.ReadMessage()
			if err != nil {
				if !errors.Is(context.Cause(st.ctx), errStreamReset) {
					_ = s.emitUrgent(s.ctx, frameEnd, st.id, nil)
				}
				return
			}
			frameKind := frameData
			if kind == websocket.TextMessage {
				frameKind = frameText
			}
			if err := s.emitUrgent(ctx, frameKind, st.id, message); err != nil {
				return
			}
		}
	}()
	// Phone to bridge closer: wakes st.next and unblocks conn I/O when ctx ends.
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-ctx.Done()
		st.abort(context.Canceled)
		closeConn()
	}()
	for {
		item, err := st.next()
		if err != nil {
			return
		}
		kind := websocket.BinaryMessage
		if item.kind == frameText {
			kind = websocket.TextMessage
		}
		_ = conn.SetWriteDeadline(deadline(writeTimeout))
		if err := conn.WriteMessage(kind, item.data); err != nil {
			return
		}
	}
}
