package app

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

const (
	defaultSSEWriteTimeout  = 10 * time.Second
	sseShutdownFlushTimeout = 500 * time.Millisecond
)

// sseWriter bounds every Server-Sent Events write and flush with a per-write
// deadline and surfaces underlying net/http FlushError failures even through
// gin and compression ResponseWriter wrappers.
type sseWriter struct {
	c            *gin.Context
	controller   *http.ResponseController
	streamsDone  context.Context
	writeTimeout time.Duration
	failed       bool
	stopWatch    func() bool
	watchDone    chan struct{}
}

func (a *App) sseWriteTimeout() time.Duration {
	if a != nil && a.sseWriteTimeoutOverride > 0 {
		return a.sseWriteTimeoutOverride
	}
	return defaultSSEWriteTimeout
}

func (a *App) newSSEWriter(c *gin.Context) (*sseWriter, bool) {
	if _, ok := c.Writer.(http.Flusher); !ok {
		return nil, false
	}
	var streamsDone context.Context
	if a != nil {
		streamsDone = a.streamsDone
	}
	timeout := a.sseWriteTimeout()
	w := &sseWriter{
		c:            c,
		controller:   http.NewResponseController(c.Writer),
		streamsDone:  streamsDone,
		writeTimeout: timeout,
	}
	if streamsDone != nil {
		watchDone := make(chan struct{})
		w.watchDone = watchDone
		w.stopWatch = context.AfterFunc(streamsDone, func() {
			defer close(watchDone)
			_ = w.controller.SetWriteDeadline(time.Now().Add(w.shutdownFlushTimeout()))
		})
	}
	return w, true
}

func (w *sseWriter) shutdownFlushTimeout() time.Duration {
	return min(w.writeTimeout, sseShutdownFlushTimeout)
}

// Close detaches the shutdown deadline watcher and sets a bounded write
// deadline for net/http's final chunked trailer flush without unblocking a
// timed-out socket.
func (w *sseWriter) Close() {
	if w == nil {
		return
	}
	if w.stopWatch != nil && !w.stopWatch() {
		<-w.watchDone
	}
	if w.failed {
		_ = w.controller.SetWriteDeadline(time.Now())
		return
	}
	_ = w.controller.SetWriteDeadline(time.Now().Add(w.shutdownFlushTimeout()))
}

func (w *sseWriter) prepareWrite() bool {
	return w.prepareWriteUntil(time.Time{})
}

func (w *sseWriter) prepareWriteUntil(hardDeadline time.Time) bool {
	if w == nil || w.failed {
		return false
	}
	if w.c.Request.Context().Err() != nil {
		w.failed = true
		return false
	}
	if w.streamsDone != nil && w.streamsDone.Err() != nil {
		w.failed = true
		return false
	}
	now := time.Now()
	deadline := now.Add(w.writeTimeout)
	if !hardDeadline.IsZero() {
		if !hardDeadline.After(now) {
			// Normal stream timeout elapsed before writing the next line: stop
			// emitting without marking the socket failed so Close() preserves
			// shutdownFlushTimeout for net/http's chunked EOF terminator.
			return false
		}
		// Keep a minimum socket write budget of shutdownFlushTimeout on any
		// committed line so scheduler jitter right before hardDeadline cannot
		// trip os.ErrDeadlineExceeded mid-chunk and poison net/http's conn.werr.
		effectiveHard := hardDeadline
		if minDeadline := now.Add(w.shutdownFlushTimeout()); effectiveHard.Before(minDeadline) {
			effectiveHard = minDeadline
		}
		if effectiveHard.Before(deadline) {
			deadline = effectiveHard
		}
	}
	if err := w.controller.SetWriteDeadline(deadline); err != nil && !errors.Is(err, http.ErrNotSupported) {
		w.failed = true
		return false
	}
	return true
}

func (w *sseWriter) writeLineUntil(line []byte, hardDeadline time.Time) bool {
	if !w.prepareWriteUntil(hardDeadline) {
		return false
	}
	if _, err := w.c.Writer.Write(line); err != nil {
		w.failed = true
		return false
	}
	return w.flushAfterWrite()
}

func (w *sseWriter) writeRaw(text string) bool {
	if !w.prepareWrite() {
		return false
	}
	if _, err := io.WriteString(w.c.Writer, text); err != nil {
		w.failed = true
		return false
	}
	return w.flushAfterWrite()
}

func (w *sseWriter) writeEvent(event, id string, payload any) bool {
	encoded, err := json.Marshal(payload)
	if err != nil {
		w.failed = true
		return false
	}
	if !w.prepareWrite() {
		return false
	}
	if id != "" {
		if _, err := fmt.Fprintf(w.c.Writer, "id: %s\nevent: %s\ndata: %s\n\n", id, event, encoded); err != nil {
			w.failed = true
			return false
		}
	} else if _, err := fmt.Fprintf(w.c.Writer, "event: %s\ndata: %s\n\n", event, encoded); err != nil {
		w.failed = true
		return false
	}
	return w.flushAfterWrite()
}

func (w *sseWriter) writeEventBuffered(event string, encoded []byte) bool {
	if !w.prepareWrite() {
		return false
	}
	if _, err := fmt.Fprintf(w.c.Writer, "event: %s\ndata: %s\n\n", event, encoded); err != nil {
		w.failed = true
		return false
	}
	return true
}

func (w *sseWriter) flush() bool {
	if !w.prepareWrite() {
		return false
	}
	return w.flushAfterWrite()
}

func (w *sseWriter) flushAfterWrite() bool {
	if err := flushResponseWriter(w.c.Writer); err != nil {
		w.failed = true
		return false
	}
	if w.c.Request.Context().Err() != nil {
		w.failed = true
		return false
	}
	return true
}

// flushResponseWriter flushes outer ResponseWriter wrappers (gin, gzhttp, and
// test recorders) and then invokes FlushError on the underlying net/http
// ResponseWriter so write-deadline timeouts and broken pipes are never hidden.
func flushResponseWriter(w http.ResponseWriter) error {
	if fe, ok := w.(interface{ FlushError() error }); ok {
		return fe.FlushError()
	}
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	for rw := w; rw != nil; {
		if fe, ok := rw.(interface{ FlushError() error }); ok {
			return fe.FlushError()
		}
		unwrapper, ok := rw.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			break
		}
		rw = unwrapper.Unwrap()
	}
	return nil
}

// streamContext derives a context that cancels when either the HTTP request
// ends or App.StopStreams is called, without spawning an idle goroutine.
func (a *App) streamContext(reqCtx context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(reqCtx)
	if a == nil || a.streamsDone == nil {
		return ctx, cancel
	}
	stop := context.AfterFunc(a.streamsDone, cancel)
	return ctx, func() {
		stop()
		cancel()
	}
}

type sessionRevocationWatch struct {
	tokenSub   *realtime.Subscription
	accountSub *realtime.Subscription
}

func (a *App) watchSessionRevocation(tokenDigest []byte, accountID string) *sessionRevocationWatch {
	if a == nil || a.broker == nil {
		return &sessionRevocationWatch{}
	}
	watch := &sessionRevocationWatch{}
	if len(tokenDigest) > 0 {
		watch.tokenSub = a.broker.Subscribe(realtime.SessionTokenRevokedTopic(hex.EncodeToString(tokenDigest)))
	}
	if accountID != "" {
		watch.accountSub = a.broker.Subscribe(realtime.SessionAccountRevokedTopic(accountID))
	}
	return watch
}

func (w *sessionRevocationWatch) Channels() (tokenCh, accountCh <-chan realtime.Event) {
	if w == nil {
		return nil, nil
	}
	if w.tokenSub != nil {
		tokenCh = w.tokenSub.Events()
	}
	if w.accountSub != nil {
		accountCh = w.accountSub.Events()
	}
	return tokenCh, accountCh
}

func (w *sessionRevocationWatch) Close() {
	if w == nil {
		return
	}
	if w.tokenSub != nil {
		w.tokenSub.Close()
	}
	if w.accountSub != nil {
		w.accountSub.Close()
	}
}

func (a *App) notifySessionTokenRevoked(digest []byte) {
	if a == nil || a.broker == nil || len(digest) == 0 {
		return
	}
	topic := realtime.SessionTokenRevokedTopic(hex.EncodeToString(digest))
	a.broker.Publish(realtime.Event{Topic: topic, Kind: realtime.SessionRevokedKind})
}

func (a *App) notifyAccountSessionsRevoked(accountID string) {
	if a == nil || a.broker == nil || accountID == "" {
		return
	}
	topic := realtime.SessionAccountRevokedTopic(accountID)
	a.broker.Publish(realtime.Event{Topic: topic, Kind: realtime.SessionRevokedKind})
}
