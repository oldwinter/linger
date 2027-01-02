package app

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

const (
	defaultSSEWriteTimeout    = 10 * time.Second
	sseShutdownFlushTimeout   = 500 * time.Millisecond
	sseChunkTrailerFlushGrace = 250 * time.Millisecond
)

// sseWriter bounds every Server-Sent Events write and flush with a per-write
// deadline and surfaces underlying net/http FlushError failures even through
// gin and compression ResponseWriter wrappers.
type sseWriter struct {
	c                 *gin.Context
	controller        *http.ResponseController
	streamsDone       context.Context
	writeTimeout      time.Duration
	mu                sync.Mutex
	failed            bool
	wroteBody         bool
	socketDeadlineSet bool
	activeDeadline    time.Time
	hasActiveDeadline bool
	lastHardDeadline  time.Time
	stopWatch         func() bool
	watchDone         chan struct{}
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
			w.mu.Lock()
			defer w.mu.Unlock()
			if w.failed {
				return
			}
			shutdownDeadline := time.Now().Add(w.shutdownFlushTimeout())
			if w.hasActiveDeadline && !w.activeDeadline.After(shutdownDeadline) {
				// Never extend an in-flight write whose deadline (for example a
				// caller's hard streamDeadline) is already tighter than shutdown.
				return
			}
			if !w.lastHardDeadline.IsZero() && !w.lastHardDeadline.After(shutdownDeadline) {
				// Never extend past a caller's hard streamDeadline between writes.
				return
			}
			_ = w.controller.SetWriteDeadline(shutdownDeadline)
			w.activeDeadline = shutdownDeadline
			w.hasActiveDeadline = true
		})
	}
	return w, true
}

func (w *sseWriter) shutdownFlushTimeout() time.Duration {
	return min(w.writeTimeout, sseShutdownFlushTimeout)
}

// detach stops the shutdown deadline watcher without modifying the underlying
// socket deadline, allowing callers that abort before committing HTTP 200
// streaming headers to return a normal HTTP error response cleanly.
func (w *sseWriter) detach() {
	if w == nil {
		return
	}
	if w.stopWatch != nil && !w.stopWatch() {
		<-w.watchDone
	}
}

// detachForError stops the shutdown deadline watcher and restores a bounded
// write deadline when prepareWriteUntil already tightened the underlying socket
// deadline, so pre-commit HTTP 503 responses flush cleanly over real sockets
// even if wall clock crossed streamDeadline during pre-commit preparation.
func (w *sseWriter) detachForError() {
	if w == nil {
		return
	}
	w.detach()
	w.mu.Lock()
	hadSocketDeadline := w.socketDeadlineSet
	w.hasActiveDeadline = false
	w.activeDeadline = time.Time{}
	w.socketDeadlineSet = false
	w.mu.Unlock()
	if !hadSocketDeadline {
		return
	}
	if w.c != nil && w.c.Request != nil && w.c.Request.Context().Err() != nil {
		return
	}
	_ = w.controller.SetWriteDeadline(time.Now().Add(w.shutdownFlushTimeout()))
}

// Close detaches the shutdown deadline watcher and sets a bounded write
// deadline for net/http's final chunked trailer flush without unblocking a
// timed-out or canceled socket. When chunked body bytes were already committed
// on a healthy socket and scheduler/GC jitter delayed teardown past
// lastHardDeadline, Close keeps a short bounded grace floor so net/http can
// flush the 5-byte "0\r\n\r\n" terminator cleanly instead of truncating the
// response with io.ErrUnexpectedEOF.
func (w *sseWriter) Close() {
	if w == nil {
		return
	}
	w.detach()
	w.mu.Lock()
	defer w.mu.Unlock()
	w.hasActiveDeadline = false
	w.activeDeadline = time.Time{}
	now := time.Now()
	clientCanceled := w.c != nil && w.c.Request != nil && w.c.Request.Context().Err() != nil
	if w.failed || clientCanceled {
		deadline := now
		if !w.lastHardDeadline.IsZero() && w.lastHardDeadline.Before(deadline) {
			deadline = w.lastHardDeadline
		}
		_ = w.controller.SetWriteDeadline(deadline)
		return
	}
	trailerDeadline := now.Add(w.shutdownFlushTimeout())
	if !w.lastHardDeadline.IsZero() && w.lastHardDeadline.Before(trailerDeadline) {
		trailerDeadline = w.lastHardDeadline
	}
	if w.wroteBody {
		minTrailerDeadline := now.Add(min(w.shutdownFlushTimeout(), sseChunkTrailerFlushGrace))
		if trailerDeadline.Before(minTrailerDeadline) {
			trailerDeadline = minTrailerDeadline
		}
	}
	_ = w.controller.SetWriteDeadline(trailerDeadline)
}

func (w *sseWriter) markWrote() {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.wroteBody = true
	w.mu.Unlock()
}

func (w *sseWriter) isFailed() bool {
	if w == nil {
		return true
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.failed
}

func (w *sseWriter) finishWrite() {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.hasActiveDeadline = false
	w.activeDeadline = time.Time{}
	w.mu.Unlock()
}

func (w *sseWriter) markFailed() {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.failed = true
	w.hasActiveDeadline = false
	w.activeDeadline = time.Time{}
	w.mu.Unlock()
}

func (w *sseWriter) prepareWrite() bool {
	return w.prepareWriteUntil(time.Time{})
}

func (w *sseWriter) prepareWriteUntil(hardDeadline time.Time) bool {
	if w == nil {
		return false
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.failed {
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
		w.lastHardDeadline = hardDeadline
		if !hardDeadline.After(now) {
			// Leave w.failed false when declining to start a write past the
			// stream's normal deadline.
			return false
		}
		if hardDeadline.Before(deadline) {
			deadline = hardDeadline
		}
	}
	err := w.controller.SetWriteDeadline(deadline)
	if err != nil && !errors.Is(err, http.ErrNotSupported) {
		w.failed = true
		return false
	}
	if err == nil {
		w.socketDeadlineSet = true
	}
	if w.c.Request.Context().Err() != nil || (w.streamsDone != nil && w.streamsDone.Err() != nil) {
		w.failed = true
		return false
	}
	if !hardDeadline.IsZero() && !hardDeadline.After(time.Now()) {
		// Leave w.failed false when the hard deadline expired during
		// SetWriteDeadline so Close() can still flush a clean chunked EOF.
		return false
	}
	w.activeDeadline = deadline
	w.hasActiveDeadline = true
	return true
}

func (w *sseWriter) writePreparedLine(line []byte) bool {
	defer w.finishWrite()
	if _, err := w.c.Writer.Write(line); err != nil {
		w.markFailed()
		return false
	}
	w.markWrote()
	return w.flushAfterWrite()
}

func (w *sseWriter) writeLineUntil(line []byte, hardDeadline time.Time) bool {
	if !w.prepareWriteUntil(hardDeadline) {
		return false
	}
	return w.writePreparedLine(line)
}

func (w *sseWriter) writeBytesBuffered(p []byte) bool {
	if !w.prepareWrite() {
		return false
	}
	defer w.finishWrite()
	if _, err := w.c.Writer.Write(p); err != nil {
		w.markFailed()
		return false
	}
	w.markWrote()
	return true
}

func (w *sseWriter) writeRaw(text string) bool {
	if !w.prepareWrite() {
		return false
	}
	defer w.finishWrite()
	if _, err := io.WriteString(w.c.Writer, text); err != nil {
		w.markFailed()
		return false
	}
	w.markWrote()
	return w.flushAfterWrite()
}

func (w *sseWriter) writeEvent(event, id string, payload any) bool {
	encoded, err := json.Marshal(payload)
	if err != nil {
		w.markFailed()
		return false
	}
	if !w.prepareWrite() {
		return false
	}
	defer w.finishWrite()
	if id != "" {
		if _, err := fmt.Fprintf(w.c.Writer, "id: %s\nevent: %s\ndata: %s\n\n", id, event, encoded); err != nil {
			w.markFailed()
			return false
		}
	} else if _, err := fmt.Fprintf(w.c.Writer, "event: %s\ndata: %s\n\n", event, encoded); err != nil {
		w.markFailed()
		return false
	}
	w.markWrote()
	return w.flushAfterWrite()
}

func (w *sseWriter) writeEventBuffered(event string, encoded []byte) bool {
	if !w.prepareWrite() {
		return false
	}
	defer w.finishWrite()
	if _, err := fmt.Fprintf(w.c.Writer, "event: %s\ndata: %s\n\n", event, encoded); err != nil {
		w.markFailed()
		return false
	}
	w.markWrote()
	return true
}

func (w *sseWriter) flush() bool {
	if !w.prepareWrite() {
		return false
	}
	defer w.finishWrite()
	return w.flushAfterWrite()
}

func (w *sseWriter) flushAfterWrite() bool {
	if err := flushResponseWriter(w.c.Writer); err != nil {
		w.markFailed()
		return false
	}
	if w.c.Request.Context().Err() != nil {
		w.markFailed()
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
	if a == nil || len(digest) == 0 {
		return
	}
	if a.broker != nil {
		topic := realtime.SessionTokenRevokedTopic(hex.EncodeToString(digest))
		a.broker.Publish(realtime.Event{Topic: topic, Kind: realtime.SessionRevokedKind})
	}
	if a.mobileGateway != nil {
		a.mobileGateway.RevalidateSessionToken(context.Background(), digest)
	}
}

func (a *App) notifyAccountSessionsRevoked(accountID string) {
	if a == nil || accountID == "" {
		return
	}
	if a.broker != nil {
		topic := realtime.SessionAccountRevokedTopic(accountID)
		a.broker.Publish(realtime.Event{Topic: topic, Kind: realtime.SessionRevokedKind})
	}
	if a.mobileGateway != nil {
		a.mobileGateway.RevalidateAccountSessions(context.Background(), accountID)
	}
}
