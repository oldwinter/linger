//go:build (ios || android) && !corebridge

package qrscan

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

const (
	pluginID            = "linger_qr_scanner"
	maxPendingSessionID = 64
	maxDisposedIDs      = 256
)

type nativeReadyEvent struct {
	ID       int  `json:"id"`
	HasTorch bool `json:"hasTorch"`
}

type nativeQREvent struct {
	ID   int    `json:"id"`
	Text string `json:"text"`
}

type nativeErrorEvent struct {
	ID      int    `json:"id"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type nativePermissionEvent struct {
	ID      int    `json:"id"`
	Message string `json:"message"`
}

type queuedNativeEvent struct {
	kind string
	data []byte
}

type nativeEventRouter struct {
	wireOnce sync.Once
	mu       sync.Mutex
	handlers map[int]SessionCallbacks
	pending  map[int][]queuedNativeEvent
	disposed map[int]struct{}
}

var defaultRouter = &nativeEventRouter{
	handlers: map[int]SessionCallbacks{},
	pending:  map[int][]queuedNativeEvent{},
	disposed: map[int]struct{}{},
}

func (r *nativeEventRouter) ensureWired() {
	r.wireOnce.Do(func() {
		p := mygo.Native(pluginID)
		p.On("ready", func(data []byte) { r.dispatch("ready", data) })
		p.On("qr", func(data []byte) { r.dispatch("qr", data) })
		p.On("permission_denied", func(data []byte) { r.dispatch("permission_denied", data) })
		p.On("error", func(data []byte) { r.dispatch("error", data) })
	})
}

func (r *nativeEventRouter) dispatch(kind string, data []byte) {
	var envelope struct {
		ID int `json:"id"`
	}
	if json.Unmarshal(data, &envelope) != nil || envelope.ID == 0 {
		return
	}
	r.mu.Lock()
	cb, ok := r.handlers[envelope.ID]
	if !ok {
		if _, wasDisposed := r.disposed[envelope.ID]; wasDisposed {
			r.mu.Unlock()
			return
		}
		// Buffer early native events emitted before NewPluginView returns pv.ID,
		// bounded to prevent unbounded map growth from stray view IDs.
		if _, exists := r.pending[envelope.ID]; exists || len(r.pending) < maxPendingSessionID {
			q := r.pending[envelope.ID]
			if len(q) < 16 {
				cp := append([]byte(nil), data...)
				r.pending[envelope.ID] = append(q, queuedNativeEvent{kind: kind, data: cp})
			}
		}
		r.mu.Unlock()
		return
	}
	r.mu.Unlock()
	deliverNativeEvent(cb, kind, data)
}

func (r *nativeEventRouter) register(id int, cb SessionCallbacks) {
	r.mu.Lock()
	delete(r.disposed, id)
	r.handlers[id] = cb
	queued := r.pending[id]
	delete(r.pending, id)
	r.mu.Unlock()

	for _, ev := range queued {
		deliverNativeEvent(cb, ev.kind, ev.data)
	}
}

func (r *nativeEventRouter) unregister(id int) {
	r.mu.Lock()
	delete(r.handlers, id)
	delete(r.pending, id)
	if len(r.disposed) >= maxDisposedIDs {
		clear(r.disposed)
	}
	r.disposed[id] = struct{}{}
	r.mu.Unlock()
}

func deliverNativeEvent(cb SessionCallbacks, kind string, data []byte) {
	switch kind {
	case "ready":
		var ev nativeReadyEvent
		if json.Unmarshal(data, &ev) == nil && cb.OnReady != nil {
			cb.OnReady(ev.HasTorch)
		}
	case "qr":
		var ev nativeQREvent
		if json.Unmarshal(data, &ev) == nil && ev.Text != "" && cb.OnQRText != nil {
			cb.OnQRText(ev.Text)
		}
	case "permission_denied":
		var ev nativePermissionEvent
		if json.Unmarshal(data, &ev) == nil && cb.OnPermissionDenied != nil {
			cb.OnPermissionDenied(ev.Message)
		}
	case "error":
		var ev nativeErrorEvent
		if json.Unmarshal(data, &ev) == nil && cb.OnError != nil {
			cb.OnError(ev.Code, ev.Message)
		}
	}
}

type nativeBackend struct{}

// NewDefaultBackend returns the mobile native CameraX / AVFoundation QR scanner backend.
func NewDefaultBackend() CameraBackend {
	return nativeBackend{}
}

func (nativeBackend) Supported(win *mygo.Window) bool {
	return win != nil
}

func (nativeBackend) Open(ctx context.Context, win *mygo.Window, opts OpenOptions, cb SessionCallbacks) (PreviewSession, error) {
	if win == nil {
		return nil, errors.ErrUnsupported
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	defaultRouter.ensureWired()
	pv, err := mygo.NewPluginView(win, pluginID, map[string]any{"front": opts.Front})
	if err != nil {
		return nil, err
	}
	defaultRouter.register(pv.ID, cb)
	return &nativeSession{view: pv}, nil
}

type nativeSession struct {
	view        *mygo.PluginView
	destroyOnce sync.Once
}

func (s *nativeSession) View() ui.NativeWebView {
	if s == nil || s.view == nil {
		return nil
	}
	return s.view
}

func (s *nativeSession) SetTorch(ctx context.Context, on bool) error {
	if s == nil || s.view == nil {
		return errors.ErrUnsupported
	}
	return mygo.Native(pluginID).Call(ctx, "setTorch", map[string]any{
		"id": s.view.ID,
		"on": on,
	}, nil)
}

func (s *nativeSession) SetPaused(ctx context.Context, paused bool) error {
	if s == nil || s.view == nil {
		return nil
	}
	return mygo.Native(pluginID).Call(ctx, "setPaused", map[string]any{
		"id":     s.view.ID,
		"paused": paused,
	}, nil)
}

func (s *nativeSession) Destroy() {
	if s == nil {
		return
	}
	s.destroyOnce.Do(func() {
		if s.view == nil {
			return
		}
		id := s.view.ID
		defaultRouter.unregister(id)
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = mygo.Native(pluginID).Call(ctx, "dispose", map[string]any{"id": id}, nil)
		}()
		s.view.Destroy()
	})
}
