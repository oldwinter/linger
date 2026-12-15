package daemon

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

type blockingAcceptedSendStream struct {
	*fakeStream
	blockedOpID string
	entered     chan struct{}
	release     chan struct{}
	once        sync.Once
}

func (s *blockingAcceptedSendStream) Send(ctx context.Context, event protocol.Event) error {
	if event.Type == protocol.EventOperationAccepted && event.OperationID == s.blockedOpID {
		s.once.Do(func() { close(s.entered) })
		select {
		case <-s.release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return s.fakeStream.Send(ctx, event)
}

func TestHandleOperationStartReleasesAdmissionMuBeforeSlowAcceptedSend(t *testing.T) {
	providerRelease := make(chan struct{})
	var releaseOnce sync.Once
	releaseProviders := func() { releaseOnce.Do(func() { close(providerRelease) }) }
	defer releaseProviders()
	started := make(chan struct{}, 8)
	d, baseStream := acceptedStartDaemon(t, newBlockingBinder("unused", nil), started, providerRelease)

	slowStream := &blockingAcceptedSendStream{
		fakeStream:  baseStream,
		blockedOpID: "op-slow-send",
		entered:     make(chan struct{}),
		release:     make(chan struct{}),
	}

	start1 := daemonOperationStart("op-slow-send", "agent-1")
	start1.ExecutionContextKey = "ctx-1"
	start1Done := make(chan error, 1)
	go func() {
		start1Done <- d.handleOperationStart(context.Background(), slowStream, start1)
	}()

	select {
	case <-slowStream.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("op-slow-send did not reach stream.Send(accepted)")
	}

	// While op-slow-send is blocked inside stream.Send(accepted), a second Context's
	// operation.start must admit immediately without stalling on admissionMu.
	start2 := daemonOperationStart("op-fast-second-ctx", "agent-2")
	start2.ExecutionContextKey = "ctx-2"
	start2Done := make(chan error, 1)
	go func() {
		start2Done <- d.handleOperationStart(context.Background(), baseStream, start2)
	}()

	select {
	case err := <-start2Done:
		if err != nil {
			t.Fatalf("second Context start failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		close(slowStream.release)
		t.Fatal("second Context start stalled behind slow stream.Send holding admissionMu")
	}

	// Concurrent cancel for op-slow-send must also find it registered and cancel cleanly
	// without waiting for admissionMu.
	cancelCmd := start1
	cancelCmd.Type = protocol.CommandOperationCancel
	cancelCmd.CommandID = "cancel-slow"
	if err := d.handleOperationCancel(cancelCmd); err != nil {
		t.Fatalf("handleOperationCancel failed: %v", err)
	}

	close(slowStream.release)
	if err := <-start1Done; err != nil {
		t.Fatalf("op-slow-send error: %v", err)
	}
	releaseProviders()
	d.WaitForOperations()
}
