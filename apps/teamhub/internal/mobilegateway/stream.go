package mobilegateway

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
)

var (
	errStreamReset  = errors.New("stream reset by phone")
	errFlowControl  = errors.New("phone exceeded its stream window")
	windowThreshold = 32 * 1024
)

type inbound struct {
	kind frameType
	data []byte
}

// stream is one request or socket inside a session. Frames from the phone
// queue here; the consumer takes them and returns window credit as it goes.
type stream struct {
	session *session
	id      uint32
	ctx     context.Context
	cancel  context.CancelCauseFunc
	stopCtx func() bool

	mu                sync.Mutex
	cond              *sync.Cond
	queue             []inbound
	queued            int
	credit            int
	sendWindowEnabled bool
	sendWindow        int
	maxSendWindow     int
	inputDone         bool
	err               error
	inputClosed       bool
}

func newStream(s *session, id uint32) *stream {
	ctx, cancel := context.WithCancelCause(s.ctx)
	st := &stream{
		session:           s,
		id:                id,
		ctx:               ctx,
		cancel:            cancel,
		sendWindowEnabled: s.downlinkWindow > 0,
		sendWindow:        s.downlinkWindow,
		maxSendWindow:     s.downlinkWindow,
	}
	st.cond = sync.NewCond(&st.mu)
	st.stopCtx = context.AfterFunc(ctx, func() {
		st.abort(context.Cause(ctx))
	})
	return st
}

func (st *stream) deliver(kind frameType, payload []byte) error {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.err != nil || st.inputDone || st.inputClosed {
		return nil
	}
	if len(st.queue) >= maxStreamQueuedFrames || st.queued+len(payload) > streamWindow {
		return errFlowControl
	}
	st.queue = append(st.queue, inbound{kind: kind, data: append([]byte(nil), payload...)})
	st.queued += len(payload)
	st.cond.Broadcast()
	return nil
}

func (st *stream) finishInput() {
	st.mu.Lock()
	st.inputDone = true
	st.cond.Broadcast()
	st.mu.Unlock()
}

// closeInput drops buffered unread body frames and wakes blocked readers
// without canceling st.ctx so the handler can still send a response.
func (st *stream) closeInput() {
	st.mu.Lock()
	st.inputClosed = true
	clear(st.queue)
	st.queue = nil
	st.queued = 0
	st.credit = 0
	st.cond.Broadcast()
	st.mu.Unlock()
}

// stopInput wakes a blocked next() caller and stops accepting further inbound
// frames without cancelling st.ctx or purging queued outbound frames. Used when
// a socket bridge ends normally so final outbound messages and End still drain.
func (st *stream) stopInput(cause error) {
	st.mu.Lock()
	if st.err == nil {
		st.err = cause
	}
	st.cond.Broadcast()
	st.mu.Unlock()
}

func (st *stream) abort(cause error) {
	st.mu.Lock()
	if st.err == nil {
		st.err = cause
	}
	clear(st.queue)
	st.queue = nil
	st.queued = 0
	st.credit = 0
	st.cond.Broadcast()
	st.mu.Unlock()
	st.cancel(cause)
	st.session.outbound.purgeStream(st.id)
}

// reserveSendWindow claims up to want bytes of negotiated computer -> phone
// flow-control credit, waiting until the phone grants more or the stream ends.
// Sessions without negotiated downlink windows pass through unchanged.
func (st *stream) reserveSendWindow(ctx context.Context, want int) (int, error) {
	if want <= 0 {
		return 0, nil
	}
	var stop func() bool
	defer func() {
		if stop != nil {
			stop()
		}
	}()
	st.mu.Lock()
	defer st.mu.Unlock()
	if !st.sendWindowEnabled {
		return want, nil
	}
	for st.sendWindow <= 0 && st.err == nil && ctx.Err() == nil {
		if stop == nil {
			stop = context.AfterFunc(ctx, func() {
				st.mu.Lock()
				st.cond.Broadcast()
				st.mu.Unlock()
			})
		}
		st.cond.Wait()
	}
	if st.err != nil {
		return 0, st.err
	}
	if ctx.Err() != nil {
		return 0, context.Cause(ctx)
	}
	grant := min(want, st.sendWindow)
	st.sendWindow -= grant
	return grant, nil
}

// grantSendWindow adds computer -> phone flow-control credit sent by the phone.
func (st *stream) grantSendWindow(increment uint32) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if !st.sendWindowEnabled || st.err != nil {
		return
	}
	room := st.maxSendWindow - st.sendWindow
	if room > 0 {
		if uint64(increment) >= uint64(room) {
			st.sendWindow = st.maxSendWindow
		} else {
			st.sendWindow += int(increment)
		}
	}
	st.cond.Broadcast()
}

// next blocks until the phone sends a message, ends its input (io.EOF), or
// the stream is abandoned.
func (st *stream) next() (inbound, error) {
	return st.nextWithContext(st.ctx)
}

func (st *stream) nextWithContext(ctx context.Context) (inbound, error) {
	st.mu.Lock()
	for len(st.queue) == 0 && !st.inputDone && !st.inputClosed && st.err == nil {
		st.cond.Wait()
	}
	if st.err != nil {
		err := st.err
		st.mu.Unlock()
		return inbound{}, err
	}
	if st.inputClosed {
		st.mu.Unlock()
		return inbound{}, http.ErrBodyReadAfterClose
	}
	if len(st.queue) == 0 {
		st.mu.Unlock()
		return inbound{}, io.EOF
	}
	item := st.queue[0]
	st.queue[0] = inbound{}
	st.queue = st.queue[1:]
	if len(st.queue) == 0 {
		if cap(st.queue) > 64 {
			st.queue = nil
		} else {
			st.queue = st.queue[:0]
		}
	}
	st.queued -= len(item.data)
	var increment int
	if !st.inputDone {
		st.credit += len(item.data)
		if st.credit >= windowThreshold || (len(st.queue) == 0 && st.credit > 0) {
			increment, st.credit = st.credit, 0
		}
	}
	st.mu.Unlock()
	if increment > 0 {
		_ = st.session.emitUrgent(ctx, frameWindow, st.id, windowPayload(uint32(increment)))
	}
	return item, nil
}

// finish releases the stream from its session.
func (st *stream) finish() {
	if st.stopCtx != nil {
		st.stopCtx()
	}
	st.mu.Lock()
	if st.err == nil {
		st.err = io.EOF
	}
	clear(st.queue)
	st.queue = nil
	st.queued = 0
	st.credit = 0
	st.cond.Broadcast()
	st.mu.Unlock()
	st.cancel(io.EOF)
	st.session.outbound.finishStream(st.id)
	st.session.release(st.id)
}

// bodyReader adapts a request stream's data frames to an io.ReadCloser.
type bodyReader struct {
	stream   *stream
	leftover []byte
	closed   atomic.Bool
}

func (b *bodyReader) Read(p []byte) (int, error) {
	if b.closed.Load() {
		b.leftover = nil
		return 0, http.ErrBodyReadAfterClose
	}
	for len(b.leftover) == 0 {
		item, err := b.stream.next()
		if err != nil {
			if b.closed.Load() {
				return 0, http.ErrBodyReadAfterClose
			}
			if errors.Is(err, io.EOF) {
				return 0, io.EOF
			}
			return 0, err
		}
		if b.closed.Load() {
			return 0, http.ErrBodyReadAfterClose
		}
		if item.kind != frameData {
			return 0, errMalformedFrame
		}
		b.leftover = item.data
	}
	n := copy(p, b.leftover)
	b.leftover = b.leftover[n:]
	return n, nil
}

func (b *bodyReader) Close() error {
	b.closed.Store(true)
	b.stream.closeInput()
	return nil
}
