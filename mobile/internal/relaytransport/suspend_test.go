package relaytransport

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
)

func dialInMemorySessionWithKeepalive(
	t *testing.T,
	interval, timeout time.Duration,
	replyPongs *atomic.Bool,
	pingCount *atomic.Int32,
	pingCh chan struct{},
) (*Session, func()) {
	t.Helper()
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	clientWire, srvWire := newInMemoryWirePair()

	type serverResult struct {
		recv *noise.CipherState
		send *noise.CipherState
		err  error
	}
	resCh := make(chan serverResult, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite: CipherSuite,
			Pattern:     noise.HandshakeXK,
			Initiator:   false,
			Prologue:    Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{
				Private: hostKey.Private,
				Public:  hostKey.Public,
			},
		})
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		first, err := srvWire.Read(ctx)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
			resCh <- serverResult{err: err}
			return
		}
		second, _, _, err := hs.WriteMessage(nil, nil)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		if err := srvWire.Write(ctx, second); err != nil {
			resCh <- serverResult{err: err}
			return
		}
		third, err := srvWire.Read(ctx)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		_, rCipher, sCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_suspend"})
		welcomeCT, err := sCipher.Encrypt(nil, nil, welcomeRaw)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		if err := srvWire.Write(ctx, welcomeCT); err != nil {
			resCh <- serverResult{err: err}
			return
		}
		resCh <- serverResult{recv: rCipher, send: sCipher}
	}()

	sess, err := Dial(context.Background(), DialConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		Wire:              clientWire,
		KeepaliveInterval: interval,
		KeepaliveTimeout:  timeout,
	})
	if err != nil {
		srvWire.Close(CloseNormal, "")
		t.Fatalf("Dial in-memory: %v", err)
	}
	res := <-resCh
	if res.err != nil {
		_ = sess.Close()
		srvWire.Close(CloseNormal, "")
		t.Fatalf("server handshake: %v", res.err)
	}

	srvDone := make(chan struct{})
	var sendMu sync.Mutex
	go func() {
		defer close(srvDone)
		for {
			ct, readErr := srvWire.Read(context.Background())
			if readErr != nil {
				return
			}
			pt, decErr := res.recv.Decrypt(nil, nil, ct)
			if decErr != nil {
				return
			}
			f, frameErr := DecodeFrame(pt)
			if frameErr != nil {
				return
			}
			if f.Stream == ControlStream && f.Kind == FrameControl {
				var ctrl ControlMessage
				if json.Unmarshal(f.Payload, &ctrl) == nil && ctrl.Type == "ping" {
					if pingCount != nil {
						pingCount.Add(1)
					}
					if pingCh != nil {
						select {
						case pingCh <- struct{}{}:
						default:
						}
					}
					if replyPongs == nil || replyPongs.Load() {
						pongBytes, _ := json.Marshal(ControlMessage{Type: "pong"})
						encoded, _ := EncodeFrame(FrameControl, ControlStream, pongBytes)
						sendMu.Lock()
						outCT, encErr := res.send.Encrypt(nil, nil, encoded)
						if encErr == nil {
							_ = srvWire.Write(context.Background(), outCT)
						}
						sendMu.Unlock()
					}
				}
			}
		}
	}()

	cleanup := func() {
		srvWire.Close(CloseNormal, "")
		_ = sess.Close()
		<-srvDone
	}
	return sess, cleanup
}

func TestSessionSetSuspendedPausesAndResumesKeepalives(t *testing.T) {
	var replyPongs atomic.Bool
	replyPongs.Store(true)
	var pings atomic.Int32
	pingCh := make(chan struct{}, 32)

	sess, cleanup := dialInMemorySessionWithKeepalive(
		t,
		20*time.Millisecond,
		60*time.Millisecond,
		&replyPongs,
		&pings,
		pingCh,
	)
	defer cleanup()

	// Wait for at least one active keepalive ping before suspending.
	select {
	case <-pingCh:
	case <-time.After(1 * time.Second):
		t.Fatal("timed out waiting for initial keepalive ping")
	}

	// Suspend immediately after receiving the initial ping and snapshot baseline
	// with ZERO grace sleep: SetSuspended(true) must not allow any stale keepalive
	// ping to arm pendingPingAt or emit after returning.
	sess.SetSuspended(true)
	if !sess.Suspended() {
		t.Fatal("expected sess.Suspended() == true")
	}
	baseline := pings.Load()

	// Sleep across 6 keepalive intervals (and > 2x keepalive timeout):
	// 0 keepalive frames must be emitted and the session must stay open.
	time.Sleep(130 * time.Millisecond)
	if got := pings.Load(); got != baseline {
		t.Fatalf("keepalive emitted %d frames while suspended (baseline=%d, got=%d)", got-baseline, baseline, got)
	}
	sess.mu.Lock()
	pendingAfterSuspend := sess.pendingPingAt
	sess.mu.Unlock()
	if !pendingAfterSuspend.IsZero() {
		t.Fatalf("expected pendingPingAt to stay zero while suspended, got %v", pendingAfterSuspend)
	}
	if err := sess.Err(); err != nil {
		t.Fatalf("session closed unexpectedly while suspended: %v", err)
	}

	// Drain channel, resume, and verify prompt liveness keepalive + healthy session.
	for len(pingCh) > 0 {
		<-pingCh
	}
	sess.SetSuspended(false)
	if sess.Suspended() {
		t.Fatal("expected sess.Suspended() == false after resume")
	}
	select {
	case <-pingCh:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for resumed liveness keepalive ping")
	}
	// Let subsequent ticks run to ensure no false timeout fires after resume.
	time.Sleep(80 * time.Millisecond)
	if err := sess.Err(); err != nil {
		t.Fatalf("session closed unexpectedly after resume: %v", err)
	}
}

func TestSessionSetSuspendedNoFalseTimeoutAfterSilentSleep(t *testing.T) {
	var replyPongs atomic.Bool
	replyPongs.Store(false) // Initially withhold pong to simulate a ping sent right before OS Doze.
	var pings atomic.Int32
	pingCh := make(chan struct{}, 32)

	sess, cleanup := dialInMemorySessionWithKeepalive(
		t,
		25*time.Millisecond,
		70*time.Millisecond,
		&replyPongs,
		&pings,
		pingCh,
	)
	defer cleanup()

	// Wait for one unanswered ping, then suspend immediately before timeout expires.
	select {
	case <-pingCh:
	case <-time.After(1 * time.Second):
		t.Fatal("timed out waiting for pre-suspend ping")
	}
	sess.SetSuspended(true)

	// Stay suspended far longer than KeepaliveTimeout.
	time.Sleep(150 * time.Millisecond)
	if err := sess.Err(); err != nil {
		t.Fatalf("session falsely timed out while suspended: %v", err)
	}

	// Peer becomes responsive again on resume: stale pendingPingAt must be reset so
	// the resumed session does not falsely time out before the new pong arrives.
	replyPongs.Store(true)
	sess.SetSuspended(false)
	time.Sleep(110 * time.Millisecond)
	if err := sess.Err(); err != nil {
		t.Fatalf("session falsely timed out after resuming from sleep: %v", err)
	}
}

func TestSessionCloseWhileSuspendedExitsCleanlyWithoutDeadlock(t *testing.T) {
	var replyPongs atomic.Bool
	replyPongs.Store(true)

	for i := range 6 {
		sess, cleanup := dialInMemorySessionWithKeepalive(
			t,
			15*time.Millisecond,
			45*time.Millisecond,
			&replyPongs,
			nil,
			nil,
		)
		sess.SetSuspended(true)
		time.Sleep(10 * time.Millisecond)

		closed := make(chan struct{})
		go func() {
			cleanup()
			close(closed)
		}()
		select {
		case <-closed:
		case <-time.After(2 * time.Second):
			t.Fatalf("round %d: Close() deadlocked while session was suspended", i)
		}
		select {
		case <-sess.Closed():
		default:
			t.Fatalf("round %d: session.Closed() not closed after Close()", i)
		}
	}
}

func TestTransportSetSuspendedPropagatesToActiveAndNewSessions(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	gw := &mockGatewayServer{key: hostKey, handler: http.NotFoundHandler()}
	srv := gw.start(t)

	tr, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{srv.URL},
		KeepaliveInterval: 20 * time.Millisecond,
		KeepaliveTimeout:  80 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tr.Close() }()

	// Suspend before first dial -> newly installed session inherits suspended state.
	tr.SetSuspended(true)
	if !tr.Suspended() {
		t.Fatal("expected tr.Suspended() == true")
	}
	sess, err := tr.EnsureConnected(t.Context())
	if err != nil {
		t.Fatalf("EnsureConnected: %v", err)
	}
	if !sess.Suspended() {
		t.Fatal("expected newly installed session to inherit Transport suspended state")
	}

	// Resume propagates to live session.
	tr.SetSuspended(false)
	if tr.Suspended() || sess.Suspended() {
		t.Fatalf("expected resumed transport and session, got tr=%v sess=%v", tr.Suspended(), sess.Suspended())
	}

	// Re-suspending propagates again.
	tr.SetSuspended(true)
	if !sess.Suspended() {
		t.Fatal("expected active session to become suspended when Transport.SetSuspended(true) is called")
	}
}

func TestTransportInstallSessionConcurrentSetSuspendedNeverDiverges(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	tr, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		LANEndpoints:      []string{"ws://127.0.0.1:1"},
		KeepaliveInterval: -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tr.Close() }()

	// Pre-create in-memory sessions and race installSessionWithReason against rapid
	// SetSuspended(true/false) flips across 200 iterations under -race.
	var replyPongs atomic.Bool
	replyPongs.Store(true)
	const rounds = 200
	sessions := make([]*Session, 0, rounds)
	cleanups := make([]func(), 0, rounds)
	for i := range rounds {
		sess, cleanup := dialInMemorySessionWithKeepalive(t, -1, 0, &replyPongs, nil, nil)
		sessions = append(sessions, sess)
		cleanups = append(cleanups, cleanup)
		_ = i
	}
	defer func() {
		for _, c := range cleanups {
			c()
		}
	}()

	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		<-start
		for i, sess := range sessions {
			tr.installSessionWithReason(sess, RouteLAN, "ws://127.0.0.1:1", "race_test", false)
			if i%7 == 0 {
				time.Sleep(time.Microsecond)
			}
		}
	}()

	go func() {
		defer wg.Done()
		<-start
		for i := range rounds * 3 {
			tr.SetSuspended(i%2 == 0)
		}
		// End with an explicit foreground resume and verify convergence.
		tr.SetSuspended(false)
	}()

	close(start)
	wg.Wait()

	active := tr.Session()
	if active == nil {
		t.Fatal("expected active session after concurrent installs")
	}
	if tr.Suspended() != active.Suspended() {
		t.Fatalf("suspend state diverged after quiescence: tr.Suspended()=%v sess.Suspended()=%v", tr.Suspended(), active.Suspended())
	}

	// Repeat ending with suspended=true to verify both polarities converge.
	tr.SetSuspended(true)
	if !tr.Suspended() || !active.Suspended() {
		t.Fatalf("expected both suspended after SetSuspended(true), got tr=%v sess=%v", tr.Suspended(), active.Suspended())
	}
}

func TestSessionSetSuspendedConcurrentPingIfGenerationNeverEmitsAfterSuspend(t *testing.T) {
	var replyPongs atomic.Bool
	replyPongs.Store(true)
	var pings atomic.Int32
	pingCh := make(chan struct{}, 256)

	sess, cleanup := dialInMemorySessionWithKeepalive(
		t,
		8*time.Millisecond,
		25*time.Millisecond,
		&replyPongs,
		&pings,
		pingCh,
	)
	defer cleanup()

	// 1. Deterministic race repro: capture pre-suspend generation, suspend, then invoke
	// pingIfGeneration(staleGen) simulating keepaliveLoop waking up after SetSuspended(true).
	_, preSuspendGen := sess.keepaliveSnapshot()
	sess.SetSuspended(true)
	time.Sleep(10 * time.Millisecond)
	baseline := pings.Load()

	for range 20 {
		_ = sess.pingIfGeneration(preSuspendGen)
	}
	time.Sleep(50 * time.Millisecond)
	if got := pings.Load(); got != baseline {
		t.Fatalf("stale-generation pingIfGeneration emitted %d frames while suspended", got-baseline)
	}
	sess.mu.Lock()
	stalePending := sess.pendingPingAt
	sess.mu.Unlock()
	if !stalePending.IsZero() {
		t.Fatalf("stale-generation pingIfGeneration re-armed pendingPingAt while suspended: %v", stalePending)
	}

	// 2. Concurrent storm: rapid SetSuspended(true/false) racing fast 8ms keepalive ticks.
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := range 60 {
			sess.SetSuspended(i%2 == 0)
			time.Sleep(2 * time.Millisecond)
		}
		sess.SetSuspended(true)
	}()
	wg.Wait()

	if !sess.Suspended() {
		t.Fatal("expected session suspended after storm")
	}
	sess.mu.Lock()
	pendingAtRest := sess.pendingPingAt
	sess.mu.Unlock()
	if !pendingAtRest.IsZero() {
		t.Fatalf("expected pendingPingAt zero after suspend storm, got %v", pendingAtRest)
	}
	time.Sleep(10 * time.Millisecond)
	afterStormBase := pings.Load()
	time.Sleep(55 * time.Millisecond)
	if got := pings.Load(); got != afterStormBase {
		t.Fatalf("keepalive emitted %d frames while suspended after storm", got-afterStormBase)
	}
	if err := sess.Err(); err != nil {
		t.Fatalf("session closed unexpectedly after suspend storm: %v", err)
	}
}

type blockingPingWire struct {
	Wire
	armBlocking     atomic.Bool
	suspendReturned atomic.Bool
	postSuspendCnt  atomic.Int32
	writeEntered    chan struct{}
	releaseWrite    chan struct{}
	enterOnce       sync.Once
}

func (w *blockingPingWire) Write(ctx context.Context, msg []byte) error {
	if w.suspendReturned.Load() {
		w.postSuspendCnt.Add(1)
	}
	if w.armBlocking.Load() {
		var blocked bool
		w.enterOnce.Do(func() {
			blocked = true
			close(w.writeEntered)
		})
		if blocked {
			select {
			case <-w.releaseWrite:
			case <-ctx.Done():
				return context.Cause(ctx)
			}
		}
	}
	return w.Wire.Write(ctx, msg)
}

func TestSessionSetSuspendedFencesInFlightPingWireWrite(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	rawClientWire, srvWire := newInMemoryWirePair()
	bw := &blockingPingWire{
		Wire:         rawClientWire,
		writeEntered: make(chan struct{}),
		releaseWrite: make(chan struct{}),
	}

	type serverResult struct {
		recv *noise.CipherState
		send *noise.CipherState
		err  error
	}
	resCh := make(chan serverResult, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		hs, hErr := noise.NewHandshakeState(noise.Config{
			CipherSuite:   CipherSuite,
			Pattern:       noise.HandshakeXK,
			Initiator:     false,
			Prologue:      Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{Private: hostKey.Private, Public: hostKey.Public},
		})
		if hErr != nil {
			resCh <- serverResult{err: hErr}
			return
		}
		first, rErr := srvWire.Read(ctx)
		if rErr != nil {
			resCh <- serverResult{err: rErr}
			return
		}
		if _, _, _, rErr = hs.ReadMessage(nil, first); rErr != nil {
			resCh <- serverResult{err: rErr}
			return
		}
		second, _, _, wErr := hs.WriteMessage(nil, nil)
		if wErr != nil {
			resCh <- serverResult{err: wErr}
			return
		}
		if wErr = srvWire.Write(ctx, second); wErr != nil {
			resCh <- serverResult{err: wErr}
			return
		}
		third, rErr := srvWire.Read(ctx)
		if rErr != nil {
			resCh <- serverResult{err: rErr}
			return
		}
		_, rCipher, sCipher, rErr := hs.ReadMessage(nil, third)
		if rErr != nil {
			resCh <- serverResult{err: rErr}
			return
		}
		welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_fence"})
		welcomeCT, _ := sCipher.Encrypt(nil, nil, welcomeRaw)
		_ = srvWire.Write(ctx, welcomeCT)
		resCh <- serverResult{recv: rCipher, send: sCipher}
	}()

	sess, err := Dial(context.Background(), DialConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		Wire:              bw,
		KeepaliveInterval: 15 * time.Millisecond,
		KeepaliveTimeout:  500 * time.Millisecond,
	})
	if err != nil {
		srvWire.Close(CloseNormal, "")
		t.Fatalf("Dial: %v", err)
	}
	res := <-resCh
	if res.err != nil {
		_ = sess.Close()
		srvWire.Close(CloseNormal, "")
		t.Fatalf("server handshake: %v", res.err)
	}
	srvDone := make(chan struct{})
	go func() {
		defer close(srvDone)
		for {
			ct, rErr := srvWire.Read(context.Background())
			if rErr != nil {
				return
			}
			if _, dErr := res.recv.Decrypt(nil, nil, ct); dErr != nil {
				return
			}
		}
	}()
	defer func() {
		srvWire.Close(CloseNormal, "")
		_ = sess.Close()
		<-srvDone
	}()

	// Arm blocking on the next keepalive ping write and wait until writeLoop is mid-wire.Write.
	bw.armBlocking.Store(true)
	select {
	case <-bw.writeEntered:
	case <-time.After(1 * time.Second):
		close(bw.releaseWrite)
		t.Fatal("timed out waiting for keepalive ping wire.Write to enter")
	}

	// Call SetSuspended(true) concurrently: it MUST fence and wait until the in-flight
	// bounded ping write finishes before returning!
	suspendDone := make(chan struct{})
	go func() {
		sess.SetSuspended(true)
		bw.suspendReturned.Store(true)
		close(suspendDone)
	}()

	select {
	case <-suspendDone:
		close(bw.releaseWrite)
		t.Fatal("SetSuspended(true) returned before in-flight keepalive ping wire.Write completed")
	case <-time.After(40 * time.Millisecond):
		// Expected: SetSuspended(true) is properly fenced on pingWriteMu.
	}

	// Release the in-flight ping write -> SetSuspended(true) must now return promptly.
	close(bw.releaseWrite)
	select {
	case <-suspendDone:
	case <-time.After(1 * time.Second):
		t.Fatal("SetSuspended(true) did not return after in-flight ping write completed")
	}

	// After SetSuspended(true) returns, ZERO wire writes may occur across multiple keepalive intervals.
	time.Sleep(80 * time.Millisecond)
	if got := bw.postSuspendCnt.Load(); got != 0 {
		t.Fatalf("expected 0 post-suspend ping wire writes, got %d", got)
	}
}

func TestSessionCloseUnblocksBlockedKeepalivePingWriteWithoutDeadlock(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	rawClientWire, srvWire := newInMemoryWirePair()
	bw := &blockingPingWire{
		Wire:         rawClientWire,
		writeEntered: make(chan struct{}),
		releaseWrite: make(chan struct{}),
	}

	resCh := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		hs, hErr := noise.NewHandshakeState(noise.Config{
			CipherSuite:   CipherSuite,
			Pattern:       noise.HandshakeXK,
			Initiator:     false,
			Prologue:      Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{Private: hostKey.Private, Public: hostKey.Public},
		})
		if hErr != nil {
			resCh <- hErr
			return
		}
		first, rErr := srvWire.Read(ctx)
		if rErr != nil {
			resCh <- rErr
			return
		}
		if _, _, _, rErr = hs.ReadMessage(nil, first); rErr != nil {
			resCh <- rErr
			return
		}
		second, _, _, wErr := hs.WriteMessage(nil, nil)
		if wErr != nil {
			resCh <- wErr
			return
		}
		if wErr = srvWire.Write(ctx, second); wErr != nil {
			resCh <- wErr
			return
		}
		third, rErr := srvWire.Read(ctx)
		if rErr != nil {
			resCh <- rErr
			return
		}
		_, _, sCipher, rErr := hs.ReadMessage(nil, third)
		if rErr != nil {
			resCh <- rErr
			return
		}
		welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_close_fence"})
		welcomeCT, _ := sCipher.Encrypt(nil, nil, welcomeRaw)
		_ = srvWire.Write(ctx, welcomeCT)
		resCh <- nil
	}()

	sess, err := Dial(context.Background(), DialConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		Wire:              bw,
		KeepaliveInterval: 15 * time.Millisecond,
		KeepaliveTimeout:  500 * time.Millisecond,
	})
	if err != nil {
		srvWire.Close(CloseNormal, "")
		t.Fatalf("Dial: %v", err)
	}
	if hErr := <-resCh; hErr != nil {
		_ = sess.Close()
		srvWire.Close(CloseNormal, "")
		t.Fatalf("server handshake: %v", hErr)
	}

	bw.armBlocking.Store(true)
	select {
	case <-bw.writeEntered:
	case <-time.After(1 * time.Second):
		t.Fatal("timed out waiting for blocked ping write")
	}

	// Start SetSuspended(true) (waiting on pingWriteMu) AND concurrently Close():
	// Close cancels s.ctx, unblocking wire.Write so both Close and SetSuspended finish promptly!
	suspendDone := make(chan struct{})
	go func() {
		sess.SetSuspended(true)
		close(suspendDone)
	}()
	closeDone := make(chan struct{})
	go func() {
		srvWire.Close(CloseNormal, "")
		_ = sess.Close()
		close(closeDone)
	}()

	select {
	case <-closeDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Close() deadlocked while keepalive ping write was blocked")
	}
	select {
	case <-suspendDone:
	case <-time.After(2 * time.Second):
		t.Fatal("SetSuspended(true) deadlocked while Close() unblocked ping write")
	}
}

func TestTransportTryLANUpgradeIfFencedAgainstSuspendAndEpochChange(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	relayGW := &mockGatewayServer{key: hostKey, handler: okHandler}
	relaySrv := relayGW.start(t)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

	lanGW := &mockGatewayServer{key: hostKey, handler: okHandler}
	rawLANSrv := lanGW.start(t)

	var (
		blockLAN atomic.Bool
		lanHit   = make(chan struct{}, 2)
		release  = make(chan struct{})
	)
	lanProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if blockLAN.Load() {
			select {
			case lanHit <- struct{}{}:
			default:
			}
			<-release
		}
		rawLANSrv.Config.Handler.ServeHTTP(w, r)
	}))
	defer lanProxy.Close()
	lanWS := "ws" + strings.TrimPrefix(lanProxy.URL, "http")

	tr, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{relayWS},
		PreferredRoute:    RouteAuto,
		KeepaliveInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	if _, err := tr.EnsureConnected(context.Background()); err != nil {
		t.Fatalf("EnsureConnected relay: %v", err)
	}
	relaySessBefore := tr.Session()
	tr.UpdateEndpoints([]string{lanWS}, nil, nil)

	var epoch atomic.Uint64
	epoch.Store(1)
	blockLAN.Store(true)

	type upgradeRes struct {
		upgraded bool
		err      error
	}
	done := make(chan upgradeRes, 1)
	go func() {
		u, _, uErr := tr.TryLANUpgradeIf(context.Background(), func() bool {
			return epoch.Load() == 1
		})
		done <- upgradeRes{upgraded: u, err: uErr}
	}()

	select {
	case <-lanHit:
	case <-time.After(2 * time.Second):
		close(release)
		t.Fatal("timed out waiting for LAN Noise dial")
	}

	// Simulate suspend -> resume (epoch advances 1 -> 2, Transport ends unsuspended).
	tr.SetSuspended(true)
	epoch.Store(2)
	tr.SetSuspended(false)
	close(release)

	got := <-done
	if got.upgraded {
		t.Fatalf("expected superseded Noise_XK TryLANUpgradeIf to abort installation, got upgraded=true err=%v", got.err)
	}
	if tier, _ := tr.ActiveRoute(); tier != RouteRelay {
		t.Fatalf("expected Transport to remain on Relay after aborted LAN upgrade, got %q", tier)
	}
	if tr.Session() != relaySessBefore {
		t.Fatalf("expected original Relay session to remain installed after aborted LAN upgrade")
	}
}

func TestR7CallbacksRunOutsideDialMuAndMu(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	relaySrv := (&mockGatewayServer{key: hostKey, handler: okHandler}).start(t)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")
	lanSrv := (&mockGatewayServer{key: hostKey, handler: okHandler}).start(t)
	lanWS := "ws" + strings.TrimPrefix(lanSrv.URL, "http")

	var tr *Transport
	var (
		routeCalls   atomic.Int32
		eventCalls   atomic.Int32
		welcomeCalls atomic.Int32
		dialMuHeld   atomic.Bool
		muHeld       atomic.Bool
	)
	checkUnlocked := func() {
		// Verify via a helper goroutine so a lock held by the callback goroutine
		// itself (Lock or RLock) blocks until timeout, while 1µs contention from
		// background old.Close() -> onSessionClosed does not cause a false positive.
		dialDone := make(chan struct{})
		go func() {
			tr.dialMu.Lock()
			tr.dialMu.Unlock()
			close(dialDone)
		}()
		select {
		case <-dialDone:
		case <-time.After(2 * time.Second):
			dialMuHeld.Store(true)
		}

		muDone := make(chan struct{})
		go func() {
			tr.mu.Lock()
			tr.mu.Unlock()
			close(muDone)
		}()
		select {
		case <-muDone:
		case <-time.After(2 * time.Second):
			muHeld.Store(true)
		}
	}

	tr, err = NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{relayWS},
		PreferredRoute:    RouteAuto,
		KeepaliveInterval: -1,
		OnRouteChanged: func(tier, endpoint string) {
			routeCalls.Add(1)
			checkUnlocked()
		},
		OnRouteEvent: func(ev RouteEvent) {
			eventCalls.Add(1)
			checkUnlocked()
		},
		OnWelcome: func(w WelcomePayload) {
			welcomeCalls.Add(1)
			checkUnlocked()
		},
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	// 1. Initial dialCandidates path (EnsureConnected -> relay)
	if _, err := tr.EnsureConnected(context.Background()); err != nil {
		t.Fatalf("EnsureConnected: %v", err)
	}
	if routeCalls.Load() < 1 || eventCalls.Load() < 1 || welcomeCalls.Load() < 1 {
		t.Fatalf("expected all callbacks on initial dial: route=%d event=%d welcome=%d",
			routeCalls.Load(), eventCalls.Load(), welcomeCalls.Load())
	}

	// 2. TryLANUpgrade path (LAN upgrade)
	tr.UpdateEndpoints([]string{lanWS}, nil, nil)
	upgraded, _, err := tr.TryLANUpgrade(context.Background())
	if err != nil || !upgraded {
		t.Fatalf("TryLANUpgrade failed: upgraded=%v err=%v", upgraded, err)
	}
	if routeCalls.Load() < 2 || eventCalls.Load() < 2 || welcomeCalls.Load() < 2 {
		t.Fatalf("expected all callbacks on LAN upgrade: route=%d event=%d welcome=%d",
			routeCalls.Load(), eventCalls.Load(), welcomeCalls.Load())
	}
	if dialMuHeld.Load() || muHeld.Load() {
		t.Fatalf("callbacks observed locked mutexes: dialMuHeld=%v muHeld=%v", dialMuHeld.Load(), muHeld.Load())
	}
}

func TestR9OnSessionClosedAndDiagnosticsMutatorsAdvanceRouteSeq(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	relayKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const relayURL = "wss://relay.example.invalid/ws"
	tr, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{relayURL},
		PreferredRoute:    RouteAuto,
		KeepaliveInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	oldSess := &Session{}
	newSess := &Session{}
	tr.mu.Lock()
	tr.session = newSess
	tr.activeTier = RouteRelay
	tr.activeEndpoint = relayURL
	tr.routeSeq = tr.routeSeqClock.Add(1)
	tr.mu.Unlock()

	diag0, seq0 := tr.DiagnosticsWithSeq()
	if !diag0.EndToEndEncrypted {
		t.Fatalf("expected EndToEndEncrypted=true with active newSess, got %+v", diag0)
	}

	// 1. Late onSessionClosed(oldSess) MUST NOT clear newSess, clear EndToEndEncrypted,
	// or advance routeSeq.
	tr.onSessionClosed(oldSess)
	if got := tr.Session(); got != newSess {
		t.Fatalf("onSessionClosed(oldSess) cleared active session: want %p, got %p", newSess, got)
	}
	diag1, seq1 := tr.DiagnosticsWithSeq()
	if seq1 != seq0 || !diag1.EndToEndEncrypted {
		t.Fatalf("onSessionClosed(oldSess) mutated seq/e2ee: seq %d->%d diag=%+v", seq0, seq1, diag1)
	}

	// 2. Every remaining RouteDiagnostics mutator MUST strictly advance routeSeq.
	tr.SetPreferredRoute(RouteLAN)
	diag2, seq2 := tr.DiagnosticsWithSeq()
	if seq2 <= seq1 || diag2.PreferredRoute != RouteLAN {
		t.Fatalf("SetPreferredRoute did not advance seq/diag: seq %d->%d pref=%q", seq1, seq2, diag2.PreferredRoute)
	}

	pin := EncodeKey(hostKey.Public) // valid 32-byte base64url digest
	if err := tr.SetRelaySPKIPins(relayURL, []string{pin}); err != nil {
		t.Fatalf("SetRelaySPKIPins: %v", err)
	}
	diag3, seq3 := tr.DiagnosticsWithSeq()
	if seq3 <= seq2 || !diag3.SPKIPinned || diag3.SPKIPinCount != 1 {
		t.Fatalf("SetRelaySPKIPins did not advance seq/diag: seq %d->%d diag=%+v", seq2, seq3, diag3)
	}

	if err := tr.SetRelayStaticPublicKey(relayURL, EncodeKey(relayKey.Public)); err != nil {
		t.Fatalf("SetRelayStaticPublicKey: %v", err)
	}
	diag4, seq4 := tr.DiagnosticsWithSeq()
	if seq4 <= seq3 || !diag4.StaticPublicKeyPinned {
		t.Fatalf("SetRelayStaticPublicKey did not advance seq/diag: seq %d->%d diag=%+v", seq3, seq4, diag4)
	}

	tr.handleSessionRTT(newSess, 42*time.Millisecond)
	diag5, seq5 := tr.DiagnosticsWithSeq()
	if seq5 <= seq4 || diag5.RTTMs != 42 {
		t.Fatalf("handleSessionRTT did not advance seq/diag: seq %d->%d rtt=%d", seq4, seq5, diag5.RTTMs)
	}

	// 3. onSessionClosed(newSess) clears t.session, clears EndToEndEncrypted, and advances routeSeq.
	tr.onSessionClosed(newSess)
	if got := tr.Session(); got != nil {
		t.Fatalf("expected nil Session after onSessionClosed(newSess), got %p", got)
	}
	diag6, seq6 := tr.DiagnosticsWithSeq()
	if seq6 <= seq5 || diag6.EndToEndEncrypted {
		t.Fatalf("onSessionClosed(newSess) did not advance seq / clear E2EE: seq %d->%d diag=%+v", seq5, seq6, diag6)
	}

	// 4. DiagnosticsWithSeq is strictly read-only: when t.session has already closed
	// before onSessionClosed runs, it reports disconnected diagnostics without
	// clearing t.session, claiming revocation, or bumping routeSeq.
	closedSess := &Session{closing: true, closeErr: ErrSessionClosed}
	tr.mu.Lock()
	tr.session = closedSess
	tr.lastRTT = 33 * time.Millisecond
	tr.mu.Unlock()
	diag7, seq7 := tr.DiagnosticsWithSeq()
	if seq7 != seq6 || diag7.EndToEndEncrypted || diag7.RTTMs != 0 {
		t.Fatalf("DiagnosticsWithSeq must be strictly read-only on closed session: seq %d->%d diag=%+v", seq6, seq7, diag7)
	}
	tr.mu.RLock()
	stillStored := tr.session == closedSess
	tr.mu.RUnlock()
	if !stillStored {
		t.Fatal("DiagnosticsWithSeq unexpectedly mutated t.session")
	}
	tr.onSessionClosed(closedSess)
	diag8, seq8 := tr.DiagnosticsWithSeq()
	if seq8 <= seq7 || diag8.EndToEndEncrypted || tr.Session() != nil {
		t.Fatalf("onSessionClosed did not clear closed session and advance seq: seq %d->%d diag=%+v", seq7, seq8, diag8)
	}
}

func TestR10ClosedCandidateRejectedPreservesHealthyRelaySession(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const relayURL = "wss://relay.example.invalid/ws"
	var routeEvents atomic.Int32
	tr, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{relayURL},
		PreferredRoute:    RouteAuto,
		KeepaliveInterval: -1,
		OnRouteEvent: func(RouteEvent) {
			routeEvents.Add(1)
		},
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	var replyPongs atomic.Bool
	replyPongs.Store(true)
	relaySess, cleanupRelay := dialInMemorySessionWithKeepalive(t, -1, 0, &replyPongs, nil, nil)
	defer cleanupRelay()

	if !tr.installSessionWithReason(relaySess, RouteRelay, relayURL, "connect", false) {
		t.Fatal("failed to install healthy Relay session")
	}
	diagBefore, seqBefore := tr.DiagnosticsWithSeq()
	eventsBefore := routeEvents.Load()
	if diagBefore.ActiveTier != RouteRelay || !diagBefore.EndToEndEncrypted || tr.Session() != relaySess {
		t.Fatalf("unexpected initial Relay state: diag=%+v sess=%p", diagBefore, tr.Session())
	}

	// Build an already-closed LAN candidate session.
	closedSess, cleanupLAN := dialInMemorySessionWithKeepalive(t, -1, 0, &replyPongs, nil, nil)
	defer cleanupLAN()
	_ = closedSess.Close()
	if closedSess.Err() == nil {
		t.Fatal("expected closedSess.Err() != nil")
	}

	installed, ev, _, cbs, oldRevErr := tr.installSessionForCtx(
		context.Background(),
		closedSess,
		RouteLAN,
		"ws://192.168.1.99:7787",
		"try_lan_upgrade",
		false,
		true,
		false,
		nil,
	)
	if installed || ev != nil || cbs != nil || oldRevErr != nil {
		t.Fatalf("expected closed LAN candidate to be rejected cleanly, got installed=%v ev=%+v cbs=%+v oldRevErr=%v", installed, ev, cbs, oldRevErr)
	}
	if tr.Session() != relaySess || relaySess.Err() != nil {
		t.Fatalf("closed LAN candidate disturbed healthy Relay session: cur=%p relayErr=%v", tr.Session(), relaySess.Err())
	}
	diagAfter, seqAfter := tr.DiagnosticsWithSeq()
	if seqAfter != seqBefore || diagAfter.ActiveTier != RouteRelay || diagAfter.ActiveEndpoint != relayURL || !diagAfter.EndToEndEncrypted {
		t.Fatalf("closed LAN candidate mutated Transport state: seq %d->%d diag=%+v", seqBefore, seqAfter, diagAfter)
	}
	if routeEvents.Load() != eventsBefore {
		t.Fatalf("closed LAN candidate emitted route events: before=%d after=%d", eventsBefore, routeEvents.Load())
	}
}

func TestR10DiagnosticsWithSeqPublishesRTTAndSeqAtomically(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const relayURL = "wss://relay.example.invalid/ws"
	tr, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{relayURL},
		PreferredRoute:    RouteAuto,
		KeepaliveInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	var replyPongs atomic.Bool
	replyPongs.Store(true)
	sess, cleanup := dialInMemorySessionWithKeepalive(t, -1, 0, &replyPongs, nil, nil)
	defer cleanup()

	sess.mu.Lock()
	sess.lastRTT = 1 * time.Millisecond
	sess.mu.Unlock()
	if !tr.installSessionWithReason(sess, RouteRelay, relayURL, "connect", false) {
		t.Fatal("failed to install session")
	}

	diag0, seq0 := tr.DiagnosticsWithSeq()
	if diag0.RTTMs != 1 {
		t.Fatalf("expected initial RTTMs=1, got %d", diag0.RTTMs)
	}

	// Mutate Session.lastRTT out-of-band (simulating recordPong before async OnRTTUpdated runs).
	// DiagnosticsWithSeq and RTT() MUST NOT observe 50ms paired with old seq0!
	sess.mu.Lock()
	sess.lastRTT = 50 * time.Millisecond
	sess.mu.Unlock()

	diagTornCheck, seqTornCheck := tr.DiagnosticsWithSeq()
	if diagTornCheck.RTTMs != 1 || seqTornCheck != seq0 || tr.RTT() != 1*time.Millisecond {
		t.Fatalf("observed out-of-band Session RTT with old seq: rtt=%d trRTT=%v seq=%d (want rtt=1 seq=%d)",
			diagTornCheck.RTTMs, tr.RTT(), seqTornCheck, seq0)
	}

	// Publishing RTT via handleSessionRTT updates RTTMs and Seq atomically under t.mu.
	stop := make(chan struct{})
	var torn atomic.Bool
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		prevDiag, prevSeq := tr.DiagnosticsWithSeq()
		for {
			select {
			case <-stop:
				return
			default:
			}
			d, s := tr.DiagnosticsWithSeq()
			if d.RTTMs != prevDiag.RTTMs && s <= prevSeq {
				torn.Store(true)
			}
			if s >= prevSeq {
				prevDiag, prevSeq = d, s
			}
		}
	}()

	for i := 2; i <= 250; i++ {
		tr.handleSessionRTT(sess, time.Duration(i)*time.Millisecond)
	}
	close(stop)
	wg.Wait()

	if torn.Load() {
		t.Fatal("observed RTTMs change without strictly newer routeSeq")
	}
	diagEnd, seqEnd := tr.DiagnosticsWithSeq()
	if diagEnd.RTTMs != 250 || seqEnd <= seq0 {
		t.Fatalf("expected final RTTMs=250 and seq>%d, got rtt=%d seq=%d", seq0, diagEnd.RTTMs, seqEnd)
	}
}

func TestR10RevocationIdentityPreservedOnceAndDisconnectedWithdraw(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const relayURL = "wss://relay.example.invalid/ws"
	var revokedCount atomic.Int32
	tr, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{relayURL},
		PreferredRoute:    RouteAuto,
		KeepaliveInterval: -1,
		OnRevoked: func(error) {
			revokedCount.Add(1)
		},
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	oldSess := &Session{closing: true, closeErr: &RefusedError{Code: "PHONE_REMOVED"}}
	activeSess := &Session{closing: true, closeErr: &RefusedError{Code: "PHONE_REMOVED"}}
	tr.mu.Lock()
	tr.session = activeSess
	tr.activeTier = RouteRelay
	tr.activeEndpoint = relayURL
	tr.lastRTT = 25 * time.Millisecond
	tr.routeSeq = tr.routeSeqClock.Add(1)
	tr.mu.Unlock()

	// Superseded older session closing + revoking MUST NOT fire OnRevoked.
	tr.onSessionClosed(oldSess)
	tr.handleSessionRevoked(oldSess, &RefusedError{Code: "PHONE_REMOVED"})
	if got := revokedCount.Load(); got != 0 {
		t.Fatalf("superseded session triggered OnRevoked %d times", got)
	}

	// Active session closing with 4403 claims revocation atomically inside onSessionClosed
	// and fires OnRevoked strictly once even if SetRelayRoutes and handleSessionRevoked follow.
	tr.onSessionClosed(activeSess)
	if tr.Session() != nil || tr.RTT() != 0 {
		t.Fatalf("expected session=nil and rtt=0 after onSessionClosed, got sess=%p rtt=%v", tr.Session(), tr.RTT())
	}
	tr.handleSessionRevoked(activeSess, &RefusedError{Code: "PHONE_REMOVED"})
	tr.handleSessionRevoked(activeSess, &RefusedError{Code: "PHONE_REMOVED"})
	if got := revokedCount.Load(); got != 1 {
		t.Fatalf("expected OnRevoked to fire exactly once for active closed session, got %d", got)
	}

	// SetRelayRoutes withdrawing the now-disconnected Relay route (t.session == nil)
	// MUST return true and clear activeTier/activeEndpoint while advancing routeSeq.
	_, seqBeforeWithdraw := tr.DiagnosticsWithSeq()
	if withdrew := tr.SetRelayRoutes("wss://replacement.example.invalid/ws", []string{"wss://replacement.example.invalid/ws"}); !withdrew {
		t.Fatal("expected SetRelayRoutes to return true when withdrawing a disconnected Relay route")
	}
	diagAfterWithdraw, seqAfterWithdraw := tr.DiagnosticsWithSeq()
	if seqAfterWithdraw <= seqBeforeWithdraw || diagAfterWithdraw.ActiveTier != "" || diagAfterWithdraw.ActiveEndpoint != "" {
		t.Fatalf("expected cleared route and advanced seq after disconnected withdraw: seq %d->%d diag=%+v",
			seqBeforeWithdraw, seqAfterWithdraw, diagAfterWithdraw)
	}
}

func TestR11RevocationNotStolenBySetRelayRoutesAndNoCloseDeadlock(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code+"_set_relay_routes_before_onSessionClosed", func(t *testing.T) {
			hostKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			const relayURL = "wss://relay.example.invalid/ws"
			var revokedCount atomic.Int32
			var tr *Transport
			tr, err = NewTransport(TransportConfig{
				HostPublicKey:     hostKey.Public,
				PhoneKey:          phoneKey,
				RelayEndpoints:    []string{relayURL},
				PreferredRoute:    RouteAuto,
				KeepaliveInterval: -1,
				OnRevoked: func(error) {
					revokedCount.Add(1)
					// Verify synchronous Transport.Close() inside OnRevoked cannot self-deadlock.
					_ = tr.Close()
				},
			})
			if err != nil {
				t.Fatalf("NewTransport: %v", err)
			}

			closedCh := make(chan struct{})
			close(closedCh)
			revErr := &CloseError{Code: CloseRefused, Reason: code}
			activeSess := &Session{
				wire:     noopTestWire{},
				closing:  true,
				closeErr: revErr,
				closed:   closedCh,
				cancel:   func(error) {},
			}
			tr.mu.Lock()
			tr.session = activeSess
			tr.activeTier = RouteRelay
			tr.activeEndpoint = relayURL
			tr.routeSeq = tr.routeSeqClock.Add(1)
			tr.mu.Unlock()

			// Even if SetRelayRoutes wins t.mu before onSessionClosed / handleSessionRevoked,
			// revocation on activeSess MUST still be claimed and delivered strictly once.
			if withdrew := tr.SetRelayRoutes("", nil); !withdrew {
				t.Fatal("expected SetRelayRoutes to withdraw active Relay route")
			}
			tr.onSessionClosed(activeSess)
			tr.handleSessionRevoked(activeSess, revErr)
			if got := revokedCount.Load(); got != 1 {
				t.Fatalf("%s: expected OnRevoked count=1 when SetRelayRoutes interleaved, got %d", code, got)
			}
		})

		t.Run(code+"_onSessionClosed_claims_before_SetRelayRoutes", func(t *testing.T) {
			hostKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			const relayURL = "wss://relay.example.invalid/ws"
			var revokedCount atomic.Int32
			var tr *Transport
			tr, err = NewTransport(TransportConfig{
				HostPublicKey:     hostKey.Public,
				PhoneKey:          phoneKey,
				RelayEndpoints:    []string{relayURL},
				PreferredRoute:    RouteAuto,
				KeepaliveInterval: -1,
				OnRevoked: func(error) {
					revokedCount.Add(1)
					_ = tr.Close()
				},
			})
			if err != nil {
				t.Fatalf("NewTransport: %v", err)
			}

			closedCh := make(chan struct{})
			close(closedCh)
			revErr := &CloseError{Code: CloseRefused, Reason: code}
			activeSess := &Session{
				wire:     noopTestWire{},
				closing:  true,
				closeErr: revErr,
				closed:   closedCh,
				cancel:   func(error) {},
			}
			tr.mu.Lock()
			tr.session = activeSess
			tr.activeTier = RouteRelay
			tr.activeEndpoint = relayURL
			tr.routeSeq = tr.routeSeqClock.Add(1)
			tr.mu.Unlock()

			tr.onSessionClosed(activeSess)
			_ = tr.SetRelayRoutes("", nil)
			tr.handleSessionRevoked(activeSess, revErr)
			if got := revokedCount.Load(); got != 1 {
				t.Fatalf("%s: expected OnRevoked count=1 after onSessionClosed + SetRelayRoutes, got %d", code, got)
			}
		})
	}
}

func TestR12DiagnosticsWithSeqReadOnlyDoesNotStealRevocationAndStaleEmitDropped(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code+"_diagnostics_first_never_steals_revocation", func(t *testing.T) {
			hostKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			const relayA = "wss://relay-a.example.invalid/ws"
			const relayB = "wss://relay-b.example.invalid/ws"
			var revokedCount atomic.Int32
			var observedMu sync.Mutex
			var observed []string
			tr, err := NewTransport(TransportConfig{
				HostPublicKey:     hostKey.Public,
				PhoneKey:          phoneKey,
				RelayEndpoints:    []string{relayA, relayB},
				PreferredRoute:    RouteAuto,
				KeepaliveInterval: -1,
				OnRouteChanged: func(_, endpoint string) {
					observedMu.Lock()
					observed = append(observed, endpoint)
					observedMu.Unlock()
				},
				OnRevoked: func(error) {
					revokedCount.Add(1)
				},
			})
			if err != nil {
				t.Fatalf("NewTransport: %v", err)
			}
			defer func() { _ = tr.Close() }()

			closedCh := make(chan struct{})
			close(closedCh)
			revErr := &CloseError{Code: CloseRefused, Reason: code}
			revSess := &Session{
				wire:     noopTestWire{},
				closing:  true,
				closeErr: revErr,
				closed:   closedCh,
				cancel:   func(error) {},
			}
			tr.mu.Lock()
			tr.session = revSess
			tr.activeTier = RouteRelay
			tr.activeEndpoint = relayA
			tr.lastRTT = 20 * time.Millisecond
			tr.routeSeq = tr.routeSeqClock.Add(1)
			tr.routeInstallSeq = tr.routeSeq
			tr.mu.Unlock()

			// Step 1: Call DiagnosticsWithSeq BEFORE onSessionClosed/SetRelayRoutes.
			// It MUST report disconnected state WITHOUT clearing t.session or claiming revocation!
			diag, _ := tr.DiagnosticsWithSeq()
			if diag.EndToEndEncrypted || diag.RTTMs != 0 {
				t.Fatalf("%s: expected EndToEndEncrypted=false and RTTMs=0, got %+v", code, diag)
			}
			if revokedCount.Load() != 0 || revSess.revocationNotified.Load() {
				t.Fatalf("%s: DiagnosticsWithSeq stole revocation claim/delivery", code)
			}

			// Step 2: SetRelayRoutes withdraws relayA -> synchronously claims and delivers OnRevoked ONCE.
			if !tr.SetRelayRoutes(relayB, []string{relayB}) {
				t.Fatalf("%s: expected SetRelayRoutes to withdraw relayA", code)
			}
			if got := revokedCount.Load(); got != 1 {
				t.Fatalf("%s: expected synchronous OnRevoked count=1 from SetRelayRoutes after DiagnosticsWithSeq, got %d", code, got)
			}
			// Step 3: Late onSessionClosed + handleSessionRevoked must not double-deliver.
			tr.onSessionClosed(revSess)
			tr.handleSessionRevoked(revSess, revErr)
			if got := revokedCount.Load(); got != 1 {
				t.Fatalf("%s: expected OnRevoked count=1 after late close hooks, got %d", code, got)
			}

			// Step 4: Verify stale sessionInstallCallbacks for A are dropped once B is installed.
			var replyPongs atomic.Bool
			replyPongs.Store(true)
			sessA, cleanupA := dialInMemorySessionWithKeepalive(t, -1, 0, &replyPongs, nil, nil)
			defer cleanupA()
			sessB, cleanupB := dialInMemorySessionWithKeepalive(t, -1, 0, &replyPongs, nil, nil)
			defer cleanupB()

			tr.SetRelayRoutes(relayA, []string{relayA, relayB})
			installedA, _, _, cbsA, _ := tr.installSessionForCtx(nil, sessA, RouteRelay, relayA, "connect", false, false, false, nil)
			if !installedA || cbsA == nil {
				t.Fatal("failed to install sessA")
			}
			// Hold cbsA.emit(); withdraw A and install B!
			tr.SetRelayRoutes(relayB, []string{relayB})
			installedB, _, _, cbsB, _ := tr.installSessionForCtx(nil, sessB, RouteRelay, relayB, "connect", false, false, false, nil)
			if !installedB || cbsB == nil {
				t.Fatal("failed to install sessB")
			}
			cbsB.emit()
			// Now release stale cbsA.emit() — MUST be dropped!
			cbsA.emit()

			observedMu.Lock()
			gotObs := append([]string(nil), observed...)
			observedMu.Unlock()
			if len(gotObs) != 1 || gotObs[0] != relayB {
				t.Fatalf("expected only [%s] delivered, got %v", relayB, gotObs)
			}
		})
	}
}

type r13CloseErrWire struct {
	*inMemoryWire
	peerErrMu sync.Mutex
	peerErr   error
	peerDone  chan struct{}
	peerOnce  sync.Once
}

func (w *r13CloseErrWire) Read(ctx context.Context) ([]byte, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	select {
	case msg := <-w.in:
		return msg, nil
	case <-w.peerDone:
		w.peerErrMu.Lock()
		err := w.peerErr
		w.peerErrMu.Unlock()
		return nil, err
	case <-w.closed:
		return nil, ErrSessionClosed
	case <-ctx.Done():
		return nil, context.Cause(ctx)
	}
}

func (w *r13CloseErrWire) injectPeerClose(err error) {
	w.peerOnce.Do(func() {
		w.peerErrMu.Lock()
		w.peerErr = err
		w.peerErrMu.Unlock()
		close(w.peerDone)
	})
}

func TestR13TransportCloseClaimsPending4403BeforeOnClosed(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code, func(t *testing.T) {
			hostKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			const relayURL = "wss://relay.example.invalid/ws"
			var revokedCount atomic.Int32
			revokedCh := make(chan struct{}, 1)
			tr, err := NewTransport(TransportConfig{
				HostPublicKey:     hostKey.Public,
				PhoneKey:          phoneKey,
				RelayEndpoints:    []string{relayURL},
				PreferredRoute:    RouteAuto,
				KeepaliveInterval: -1,
				OnRevoked: func(error) {
					revokedCount.Add(1)
					select {
					case revokedCh <- struct{}{}:
					default:
					}
				},
			})
			if err != nil {
				t.Fatalf("NewTransport: %v", err)
			}

			// Build a real in-memory session whose OnClosed pauses AFTER Session.shutdown
			// records 4403 and BEFORE tr.onSessionClosed runs.
			rawClientWire, srvWire := newInMemoryWirePair()
			clientWire := &r13CloseErrWire{
				inMemoryWire: rawClientWire,
				peerDone:     make(chan struct{}),
			}
			beforeOnClosed := make(chan struct{})
			releaseOnClosed := make(chan struct{})
			var pauseOnce sync.Once

			srvDone := make(chan struct{})
			go func() {
				defer close(srvDone)
				hs, err := noise.NewHandshakeState(noise.Config{
					CipherSuite: CipherSuite,
					Pattern:     noise.HandshakeXK,
					Initiator:   false,
					Prologue:    Prologue(hostKey.Public),
					StaticKeypair: noise.DHKey{
						Private: hostKey.Private,
						Public:  hostKey.Public,
					},
				})
				if err != nil {
					return
				}
				m1, err := srvWire.Read(context.Background())
				if err != nil {
					return
				}
				if _, _, _, err := hs.ReadMessage(nil, m1); err != nil {
					return
				}
				m2, _, _, err := hs.WriteMessage(nil, nil)
				if err != nil {
					return
				}
				if err := srvWire.Write(context.Background(), m2); err != nil {
					return
				}
				m3, err := srvWire.Read(context.Background())
				if err != nil {
					return
				}
				_, _, sCipher, err := hs.ReadMessage(nil, m3)
				if err != nil {
					return
				}
				welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_r13"})
				welcomeCT, err := sCipher.Encrypt(nil, nil, welcomeRaw)
				if err != nil {
					return
				}
				_ = srvWire.Write(context.Background(), welcomeCT)
			}()

			var (
				sessMu  sync.Mutex
				sessRef *Session
			)
			sess, err := Dial(context.Background(), DialConfig{
				Wire:              clientWire,
				HostPublicKey:     hostKey.Public,
				PhoneKey:          phoneKey,
				RouteLabel:        RouteRelay,
				EndpointURL:       relayURL,
				KeepaliveInterval: -1,
				OnClosed: func(s *Session) {
					sessMu.Lock()
					if sessRef == nil {
						sessRef = s
					}
					sessMu.Unlock()
					pauseOnce.Do(func() {
						close(beforeOnClosed)
						<-releaseOnClosed
					})
					tr.onSessionClosed(s)
				},
				OnRevoked: func(err error) {
					sessMu.Lock()
					s := sessRef
					sessMu.Unlock()
					tr.handleSessionRevoked(s, err)
				},
			})
			if err != nil {
				t.Fatalf("Dial: %v", err)
			}
			sessMu.Lock()
			sessRef = sess
			sessMu.Unlock()
			<-srvDone
			if !tr.installSessionWithReason(sess, RouteRelay, relayURL, "connect", false) {
				t.Fatal("installSessionWithReason failed")
			}

			// Close wire with 4403 PHONE_REMOVED / PHONE_UNKNOWN so Session.shutdown
			// records closeErr and pauses right before tr.onSessionClosed.
			clientWire.injectPeerClose(&CloseError{Code: CloseRefused, Reason: code})
			select {
			case <-beforeOnClosed:
			case <-time.After(5 * time.Second):
				close(releaseOnClosed)
				t.Fatalf("%s: timed out waiting for shutdown to pause before onClosed", code)
			}

			// Step 1: Read DiagnosticsWithSeq — must be strictly read-only.
			diag, _ := tr.DiagnosticsWithSeq()
			if diag.EndToEndEncrypted || diag.RTTMs != 0 {
				close(releaseOnClosed)
				t.Fatalf("%s: expected disconnected read-only diagnostics, got %+v", code, diag)
			}
			if revokedCount.Load() != 0 {
				close(releaseOnClosed)
				t.Fatalf("%s: DiagnosticsWithSeq prematurely delivered OnRevoked", code)
			}

			// Step 2: Transport.Close() MUST claim pending 4403 and deliver OnRevoked synchronously
			// BEFORE waiting on sess.Close()!
			closeDone := make(chan error, 1)
			go func() {
				closeDone <- tr.Close()
			}()
			select {
			case <-revokedCh:
			case <-time.After(5 * time.Second):
				close(releaseOnClosed)
				t.Fatalf("%s: Transport.Close() did not claim and deliver pending 4403 revocation", code)
			}

			// Step 3: Release onClosed and verify zero duplicate revocation.
			close(releaseOnClosed)
			if err := <-closeDone; err != nil {
				t.Fatalf("%s: tr.Close(): %v", code, err)
			}
			<-sess.Closed()
			if got := revokedCount.Load(); got != 1 {
				t.Fatalf("%s: expected OnRevoked count=1, got %d", code, got)
			}
		})
	}
}

func TestR14SlowCloseHandler100msAndConcurrentPingStillDelivers4403(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		for _, mode := range []string{"WSWire_SetCloseHandler", "raw_conn_SetCloseHandler"} {
			t.Run(code+"_"+mode, func(t *testing.T) {
				hostKey, err := GenerateKeyPair()
				if err != nil {
					t.Fatal(err)
				}
				phoneKey, err := GenerateKeyPair()
				if err != nil {
					t.Fatal(err)
				}

				rejectCh := make(chan struct{})
				upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					conn, err := upgrader.Upgrade(w, r, nil)
					if err != nil {
						return
					}
					defer conn.Close()
					wire := NewWSWire(conn)
					hs, err := noise.NewHandshakeState(noise.Config{
						CipherSuite: CipherSuite,
						Pattern:     noise.HandshakeXK,
						Initiator:   false,
						Prologue:    Prologue(hostKey.Public),
						StaticKeypair: noise.DHKey{
							Private: hostKey.Private,
							Public:  hostKey.Public,
						},
					})
					if err != nil {
						return
					}
					m1, err := wire.Read(r.Context())
					if err != nil {
						return
					}
					if _, _, _, err := hs.ReadMessage(nil, m1); err != nil {
						return
					}
					m2, _, _, err := hs.WriteMessage(nil, nil)
					if err != nil {
						return
					}
					if err := wire.Write(r.Context(), m2); err != nil {
						return
					}
					m3, err := wire.Read(r.Context())
					if err != nil {
						return
					}
					_, _, sendCipher, err := hs.ReadMessage(nil, m3)
					if err != nil {
						return
					}
					welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_r14_slow_close"})
					welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeRaw)
					if err != nil {
						return
					}
					if err := wire.Write(r.Context(), welcomeCT); err != nil {
						return
					}
					<-rejectCh
					_ = conn.WriteControl(
						websocket.CloseMessage,
						websocket.FormatCloseMessage(CloseRefused, code),
						time.Now().Add(time.Second),
					)
					time.Sleep(300 * time.Millisecond)
				}))
				defer srv.Close()

				wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
				var revokedCount atomic.Int32
				var lastRevokedCode atomic.Value
				tr, err := NewTransport(TransportConfig{
					HostPublicKey:     hostKey.Public,
					PhoneKey:          phoneKey,
					RelayEndpoints:    []string{wsURL},
					PreferredRoute:    RouteAuto,
					KeepaliveInterval: -1,
					OnRevoked: func(err error) {
						revokedCount.Add(1)
						lastRevokedCode.Store(PhoneRevokedCode(err))
					},
				})
				if err != nil {
					t.Fatalf("NewTransport: %v", err)
				}
				defer func() { _ = tr.Close() }()

				conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
				if resp != nil && resp.Body != nil {
					_ = resp.Body.Close()
				}
				if err != nil {
					t.Fatalf("Dial ws: %v", err)
				}
				wire := NewWSWire(conn)
				closeHandlerEntered := make(chan struct{})
				var enteredOnce sync.Once
				origHandler := conn.CloseHandler()
				slowHandler := func(c int, text string) error {
					// Send close-ack first so concurrent writeLoop ping immediately fails
					// with websocket: close sent while this handler sleeps 100ms (>50ms).
					_ = conn.WriteControl(
						websocket.CloseMessage,
						websocket.FormatCloseMessage(c, ""),
						time.Now().Add(time.Second),
					)
					enteredOnce.Do(func() { close(closeHandlerEntered) })
					time.Sleep(100 * time.Millisecond)
					if origHandler != nil {
						return nil
					}
					return nil
				}
				if mode == "WSWire_SetCloseHandler" {
					wire.SetCloseHandler(slowHandler)
				} else {
					conn.SetCloseHandler(slowHandler)
				}

				var (
					sessMu  sync.Mutex
					sessRef *Session
				)
				sess, err := Dial(context.Background(), DialConfig{
					Wire:              wire,
					HostPublicKey:     hostKey.Public,
					PhoneKey:          phoneKey,
					RouteLabel:        RouteRelay,
					EndpointURL:       wsURL,
					KeepaliveInterval: -1,
					OnClosed: func(s *Session) {
						sessMu.Lock()
						if sessRef == nil {
							sessRef = s
						}
						sessMu.Unlock()
						tr.onSessionClosed(s)
					},
					OnRevoked: func(err error) {
						sessMu.Lock()
						s := sessRef
						sessMu.Unlock()
						tr.handleSessionRevoked(s, err)
					},
				})
				if err != nil {
					t.Fatalf("Dial Noise_XK: %v", err)
				}
				sessMu.Lock()
				sessRef = sess
				sessMu.Unlock()
				if !tr.installSessionWithReason(sess, RouteRelay, wsURL, "connect", false) {
					t.Fatal("installSessionWithReason failed")
				}

				// Trigger peer 4403 Close frame; the instant the 100ms close handler
				// starts, fire a concurrent Ping so writeLoop fails with ErrCloseSent.
				close(rejectCh)
				select {
				case <-closeHandlerEntered:
				case <-time.After(5 * time.Second):
					t.Fatalf("%s/%s: timed out waiting for close handler entry", code, mode)
				}
				_ = sess.Ping(context.Background())

				select {
				case <-sess.Closed():
				case <-time.After(5 * time.Second):
					t.Fatalf("%s/%s: timed out waiting for session close", code, mode)
				}

				if !IsPhoneRevokedError(sess.Err()) || PhoneRevokedCode(sess.Err()) != code {
					t.Fatalf("%s/%s: expected sess.Err() revoked %q, got %v", code, mode, code, sess.Err())
				}
				if got := revokedCount.Load(); got != 1 {
					t.Fatalf("%s/%s: expected revocations == 1, got %d", code, mode, got)
				}
				if gotCode, _ := lastRevokedCode.Load().(string); gotCode != code {
					t.Fatalf("%s/%s: expected delivered code %q, got %q", code, mode, code, gotCode)
				}
			})
		}
	}
}

func TestR15CloseAndWithdrawDuringSlowRawCloseHandlerStillDeliver4403(t *testing.T) {
	for _, action := range []string{"Close", "Withdraw"} {
		for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
			for _, mode := range []string{"WSWire_SetCloseHandler", "raw_conn_SetCloseHandler"} {
				t.Run(action+"_"+code+"_"+mode, func(t *testing.T) {
					hostKey, err := GenerateKeyPair()
					if err != nil {
						t.Fatal(err)
					}
					phoneKey, err := GenerateKeyPair()
					if err != nil {
						t.Fatal(err)
					}

					rejectCh := make(chan struct{})
					upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
					srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						conn, err := upgrader.Upgrade(w, r, nil)
						if err != nil {
							return
						}
						defer conn.Close()
						wire := NewWSWire(conn)
						hs, err := noise.NewHandshakeState(noise.Config{
							CipherSuite: CipherSuite,
							Pattern:     noise.HandshakeXK,
							Initiator:   false,
							Prologue:    Prologue(hostKey.Public),
							StaticKeypair: noise.DHKey{
								Private: hostKey.Private,
								Public:  hostKey.Public,
							},
						})
						if err != nil {
							return
						}
						m1, err := wire.Read(r.Context())
						if err != nil {
							return
						}
						if _, _, _, err := hs.ReadMessage(nil, m1); err != nil {
							return
						}
						m2, _, _, err := hs.WriteMessage(nil, nil)
						if err != nil {
							return
						}
						if err := wire.Write(r.Context(), m2); err != nil {
							return
						}
						m3, err := wire.Read(r.Context())
						if err != nil {
							return
						}
						_, _, sendCipher, err := hs.ReadMessage(nil, m3)
						if err != nil {
							return
						}
						welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_r15_slow_close"})
						welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeRaw)
						if err != nil {
							return
						}
						if err := wire.Write(r.Context(), welcomeCT); err != nil {
							return
						}
						<-rejectCh
						_ = conn.WriteControl(
							websocket.CloseMessage,
							websocket.FormatCloseMessage(CloseRefused, code),
							time.Now().Add(time.Second),
						)
						time.Sleep(300 * time.Millisecond)
					}))
					defer srv.Close()

					wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
					var revokedCount atomic.Int32
					var lastRevokedCode atomic.Value
					tr, err := NewTransport(TransportConfig{
						HostPublicKey:     hostKey.Public,
						PhoneKey:          phoneKey,
						RelayEndpoints:    []string{wsURL},
						PreferredRoute:    RouteAuto,
						KeepaliveInterval: -1,
						OnRevoked: func(err error) {
							revokedCount.Add(1)
							lastRevokedCode.Store(PhoneRevokedCode(err))
						},
					})
					if err != nil {
						t.Fatalf("NewTransport: %v", err)
					}
					defer func() { _ = tr.Close() }()

					conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
					if resp != nil && resp.Body != nil {
						_ = resp.Body.Close()
					}
					if err != nil {
						t.Fatalf("Dial ws: %v", err)
					}
					wire := NewWSWire(conn)
					closeHandlerEntered := make(chan struct{})
					var enteredOnce sync.Once
					slowHandler := func(c int, text string) error {
						_ = conn.WriteControl(
							websocket.CloseMessage,
							websocket.FormatCloseMessage(c, ""),
							time.Now().Add(time.Second),
						)
						enteredOnce.Do(func() { close(closeHandlerEntered) })
						time.Sleep(100 * time.Millisecond)
						return nil
					}
					if mode == "WSWire_SetCloseHandler" {
						wire.SetCloseHandler(slowHandler)
					} else {
						conn.SetCloseHandler(slowHandler)
					}

					var (
						sessMu  sync.Mutex
						sessRef *Session
					)
					sess, err := Dial(context.Background(), DialConfig{
						Wire:              wire,
						HostPublicKey:     hostKey.Public,
						PhoneKey:          phoneKey,
						RouteLabel:        RouteRelay,
						EndpointURL:       wsURL,
						KeepaliveInterval: -1,
						OnClosed: func(s *Session) {
							sessMu.Lock()
							if sessRef == nil {
								sessRef = s
							}
							sessMu.Unlock()
							tr.onSessionClosed(s)
						},
						OnRevoked: func(err error) {
							sessMu.Lock()
							s := sessRef
							sessMu.Unlock()
							tr.handleSessionRevoked(s, err)
						},
					})
					if err != nil {
						t.Fatalf("Dial Noise_XK: %v", err)
					}
					sessMu.Lock()
					sessRef = sess
					sessMu.Unlock()
					if !tr.installSessionWithReason(sess, RouteRelay, wsURL, "connect", false) {
						t.Fatal("installSessionWithReason failed")
					}

					// Trigger 4403 Close frame -> fire concurrent Ping once inside 100ms
					// close handler -> wait for writeLoop shutdown (sess.ctx.Done) BEFORE
					// readLoop finishes decoding 4403 -> invoke Close() or SetRelayRoutes("", nil).
					close(rejectCh)
					select {
					case <-closeHandlerEntered:
					case <-time.After(5 * time.Second):
						t.Fatalf("%s/%s/%s: timed out waiting for close handler entry", action, code, mode)
					}
					_ = sess.Ping(context.Background())

					select {
					case <-sess.ctx.Done():
					case <-time.After(5 * time.Second):
						t.Fatalf("%s/%s/%s: timed out waiting for sess.ctx.Done()", action, code, mode)
					}

					if action == "Close" {
						_ = tr.Close()
					} else {
						_ = tr.SetRelayRoutes("", nil)
					}

					select {
					case <-sess.Closed():
					case <-time.After(5 * time.Second):
						t.Fatalf("%s/%s/%s: timed out waiting for session close", action, code, mode)
					}

					if !IsPhoneRevokedError(sess.Err()) || PhoneRevokedCode(sess.Err()) != code {
						t.Fatalf("%s/%s/%s: expected sess.Err() revoked %q, got %v", action, code, mode, code, sess.Err())
					}
					if got := revokedCount.Load(); got != 1 {
						t.Fatalf("%s/%s/%s: expected revocations == 1, got %d", action, code, mode, got)
					}
					if gotCode, _ := lastRevokedCode.Load().(string); gotCode != code {
						t.Fatalf("%s/%s/%s: expected delivered code %q, got %q", action, code, mode, code, gotCode)
					}
				})
			}
		}
	}

	// Verify no-peer-close write error still terminates cleanly in bounded ~50ms window with 0 revocations.
	t.Run("no_peer_close_write_error_terminates_cleanly", func(t *testing.T) {
		hostKey, err := GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		rawClient, srvWire := newInMemoryWirePair()
		failWire := &r15WriteFailWire{inMemoryWire: rawClient}
		srvDone := make(chan struct{})
		go func() {
			defer close(srvDone)
			hs, err := noise.NewHandshakeState(noise.Config{
				CipherSuite: CipherSuite,
				Pattern:     noise.HandshakeXK,
				Initiator:   false,
				Prologue:    Prologue(hostKey.Public),
				StaticKeypair: noise.DHKey{
					Private: hostKey.Private,
					Public:  hostKey.Public,
				},
			})
			if err != nil {
				return
			}
			m1, err := srvWire.Read(context.Background())
			if err != nil {
				return
			}
			if _, _, _, err := hs.ReadMessage(nil, m1); err != nil {
				return
			}
			m2, _, _, err := hs.WriteMessage(nil, nil)
			if err != nil {
				return
			}
			if err := srvWire.Write(context.Background(), m2); err != nil {
				return
			}
			m3, err := srvWire.Read(context.Background())
			if err != nil {
				return
			}
			_, _, sCipher, err := hs.ReadMessage(nil, m3)
			if err != nil {
				return
			}
			welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_r15_nowc"})
			welcomeCT, err := sCipher.Encrypt(nil, nil, welcomeRaw)
			if err != nil {
				return
			}
			_ = srvWire.Write(context.Background(), welcomeCT)
		}()

		var revokedCount atomic.Int32
		sess, err := Dial(context.Background(), DialConfig{
			Wire:              failWire,
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			RouteLabel:        RouteRelay,
			EndpointURL:       "wss://relay.example.invalid/ws",
			KeepaliveInterval: -1,
			OnRevoked:         func(error) { revokedCount.Add(1) },
		})
		if err != nil {
			t.Fatalf("Dial: %v", err)
		}
		<-srvDone
		failWire.failWrites.Store(true)
		start := time.Now()
		_ = sess.Ping(context.Background())
		select {
		case <-sess.Closed():
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for no-peer-close write error session shutdown")
		}
		if elapsed := time.Since(start); elapsed > 1*time.Second {
			t.Fatalf("no-peer-close shutdown took too long: %v", elapsed)
		}
		if IsPhoneRevokedError(sess.Err()) || revokedCount.Load() != 0 {
			t.Fatalf("unexpected revocation on non-4403 write error: err=%v count=%d", sess.Err(), revokedCount.Load())
		}
	})
}

type r15WriteFailWire struct {
	*inMemoryWire
	failWrites atomic.Bool
}

func (w *r15WriteFailWire) Write(ctx context.Context, msg []byte) error {
	if w.failWrites.Load() {
		return errors.New("synthetic half-open write failure")
	}
	return w.inMemoryWire.Write(ctx, msg)
}

type r15TrackingConn struct {
	net.Conn
	onClose func()
	once    sync.Once
}

func (c *r15TrackingConn) Close() error {
	c.once.Do(func() {
		if c.onClose != nil {
			c.onClose()
		}
	})
	return c.Conn.Close()
}

func TestR15RejectedLANCandidateClosesOutsideDialMuAndMu(t *testing.T) {
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	relayGW := &mockGatewayServer{key: hostKey, handler: http.NotFoundHandler()}
	relaySrv := relayGW.start(t)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

	lanGW := &mockGatewayServer{key: hostKey, handler: http.NotFoundHandler()}
	lanSrv := lanGW.start(t)
	lanWS := "ws" + strings.TrimPrefix(lanSrv.URL, "http")
	lanAddr := strings.TrimPrefix(lanSrv.URL, "http://")

	var (
		tr                      *Transport
		lanCandidateClosed      atomic.Bool
		closeObservedDialMuHeld atomic.Bool
		closeObservedMuHeld     atomic.Bool
		revCbObservedDialMuHeld atomic.Bool
		revCbObservedMuHeld     atomic.Bool
		revokedCount            atomic.Int32
	)

	baseDialer := &net.Dialer{Timeout: 5 * time.Second}
	customDialer := &websocket.Dialer{
		NetDialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := baseDialer.DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			if addr != lanAddr {
				return c, nil
			}
			return &r15TrackingConn{
				Conn: c,
				onClose: func() {
					lanCandidateClosed.Store(true)
					if tr != nil {
						if !tr.dialMu.TryLock() {
							closeObservedDialMuHeld.Store(true)
						} else {
							tr.dialMu.Unlock()
						}
						if !tr.mu.TryLock() {
							closeObservedMuHeld.Store(true)
						} else {
							tr.mu.Unlock()
						}
					}
				},
			}, nil
		},
	}

	tr, err = NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{relayWS},
		PreferredRoute:    RouteAuto,
		KeepaliveInterval: -1,
		Dialer:            customDialer,
		OnRevoked: func(error) {
			revokedCount.Add(1)
			if !tr.dialMu.TryLock() {
				revCbObservedDialMuHeld.Store(true)
			} else {
				tr.dialMu.Unlock()
			}
			if !tr.mu.TryLock() {
				revCbObservedMuHeld.Store(true)
			} else {
				tr.mu.Unlock()
			}
		},
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	relaySess, err := tr.EnsureConnected(context.Background())
	if err != nil {
		t.Fatalf("EnsureConnected: %v", err)
	}
	tr.UpdateEndpoints([]string{lanWS}, nil, nil)

	var predCalls atomic.Int32
	installPaused := make(chan struct{})
	resumeInstall := make(chan struct{})
	canInstall := func() bool {
		// Call 1: tryLANUpgrade pre-loop, Call 2: pre-dial, Call 3: installSessionForCtx under t.mu.Lock().
		if predCalls.Add(1) == 3 {
			close(installPaused)
			<-resumeInstall
		}
		return true
	}

	type upRes struct {
		upgraded bool
		err      error
	}
	upCh := make(chan upRes, 1)
	go func() {
		up, _, uErr := tr.TryLANUpgradeIf(context.Background(), canInstall)
		upCh <- upRes{upgraded: up, err: uErr}
	}()

	select {
	case <-installPaused:
	case <-time.After(5 * time.Second):
		close(resumeInstall)
		t.Fatal("timed out waiting for LAN upgrade to pause inside installSessionForCtx")
	}

	// Mark active Relay session revoked with 4403 while LAN candidate is paused at install.
	relaySess.mu.Lock()
	relaySess.closeErr = &CloseError{Code: CloseRefused, Reason: "PHONE_REMOVED"}
	relaySess.closing = true
	relaySess.mu.Unlock()

	close(resumeInstall)
	res := <-upCh

	if res.upgraded {
		t.Fatal("expected upgraded == false when active Relay session has pending 4403")
	}
	if !IsPhoneRevokedError(res.err) {
		t.Fatalf("expected revocation error, got %v", res.err)
	}
	if got := revokedCount.Load(); got != 1 {
		t.Fatalf("expected revocations == 1, got %d", got)
	}
	if !lanCandidateClosed.Load() {
		t.Fatal("expected rejected LAN candidate net.Conn.Close() to be invoked")
	}
	if closeObservedDialMuHeld.Load() || closeObservedMuHeld.Load() {
		t.Fatalf("rejected LAN candidate Close() observed held locks: dialMuHeld=%v muHeld=%v",
			closeObservedDialMuHeld.Load(), closeObservedMuHeld.Load())
	}
	if revCbObservedDialMuHeld.Load() || revCbObservedMuHeld.Load() {
		t.Fatalf("OnRevoked observed held locks: dialMuHeld=%v muHeld=%v",
			revCbObservedDialMuHeld.Load(), revCbObservedMuHeld.Load())
	}
}

func TestR16DetachedSessionLate4403IgnoredAfterNewerInstall(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code, func(t *testing.T) {
			hostKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}

			rejectCh := make(chan struct{})
			serverDone := make(chan struct{})
			upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
			relaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				wire := NewWSWire(conn)
				hs, err := noise.NewHandshakeState(noise.Config{
					CipherSuite: CipherSuite,
					Pattern:     noise.HandshakeXK,
					Initiator:   false,
					Prologue:    Prologue(hostKey.Public),
					StaticKeypair: noise.DHKey{
						Private: hostKey.Private,
						Public:  hostKey.Public,
					},
				})
				if err != nil {
					return
				}
				m1, err := wire.Read(r.Context())
				if err != nil {
					return
				}
				if _, _, _, err := hs.ReadMessage(nil, m1); err != nil {
					return
				}
				m2, _, _, err := hs.WriteMessage(nil, nil)
				if err != nil {
					return
				}
				if err := wire.Write(r.Context(), m2); err != nil {
					return
				}
				m3, err := wire.Read(r.Context())
				if err != nil {
					return
				}
				_, _, sendCipher, err := hs.ReadMessage(nil, m3)
				if err != nil {
					return
				}
				welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_r16_seq"})
				welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeRaw)
				if err != nil {
					return
				}
				if err := wire.Write(r.Context(), welcomeCT); err != nil {
					return
				}
				<-rejectCh
				_ = conn.WriteControl(
					websocket.CloseMessage,
					websocket.FormatCloseMessage(CloseRefused, code),
					time.Now().Add(time.Second),
				)
				select {
				case <-serverDone:
				case <-r.Context().Done():
				case <-time.After(5 * time.Second):
				}
			}))
			defer relaySrv.Close()
			defer close(serverDone)

			lanGW := &mockGatewayServer{key: hostKey, handler: http.NotFoundHandler()}
			lanSrv := lanGW.start(t)
			lanWS := "ws" + strings.TrimPrefix(lanSrv.URL, "http")
			relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

			var revokedCount atomic.Int32
			tr, err := NewTransport(TransportConfig{
				HostPublicKey:     hostKey.Public,
				PhoneKey:          phoneKey,
				RelayEndpoints:    []string{relayWS},
				PreferredRoute:    RouteAuto,
				KeepaliveInterval: -1,
				OnRevoked: func(error) {
					revokedCount.Add(1)
				},
			})
			if err != nil {
				t.Fatalf("NewTransport: %v", err)
			}
			defer func() { _ = tr.Close() }()

			conn, resp, err := websocket.DefaultDialer.Dial(relayWS, nil)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if err != nil {
				t.Fatalf("Dial ws: %v", err)
			}
			wire := NewWSWire(conn)
			closeHandlerEntered := make(chan struct{})
			bInstalled := make(chan struct{})
			var (
				enteredOnce    sync.Once
				bInstalledOnce sync.Once
			)
			defer bInstalledOnce.Do(func() { close(bInstalled) })
			// Raw conn.SetCloseHandler bypassing WSWire.SetCloseHandler gates
			// deterministically on bInstalled before letting A return 4403.
			conn.SetCloseHandler(func(c int, text string) error {
				_ = conn.WriteControl(
					websocket.CloseMessage,
					websocket.FormatCloseMessage(c, ""),
					time.Now().Add(time.Second),
				)
				enteredOnce.Do(func() { close(closeHandlerEntered) })
				select {
				case <-bInstalled:
				case <-time.After(5 * time.Second):
				}
				return nil
			})

			var (
				sessMu  sync.Mutex
				sessRef *Session
			)
			sessA, err := Dial(context.Background(), DialConfig{
				Wire:              wire,
				HostPublicKey:     hostKey.Public,
				PhoneKey:          phoneKey,
				RouteLabel:        RouteRelay,
				EndpointURL:       relayWS,
				KeepaliveInterval: -1,
				OnClosed: func(s *Session) {
					sessMu.Lock()
					if sessRef == nil {
						sessRef = s
					}
					sessMu.Unlock()
					tr.onSessionClosed(s)
				},
				OnRevoked: func(err error) {
					sessMu.Lock()
					s := sessRef
					sessMu.Unlock()
					tr.handleSessionRevoked(s, err)
				},
			})
			if err != nil {
				t.Fatalf("Dial Noise_XK A: %v", err)
			}
			sessMu.Lock()
			sessRef = sessA
			sessMu.Unlock()
			if !tr.installSessionWithReason(sessA, RouteRelay, relayWS, "connect", false) {
				t.Fatal("installSessionWithReason(A) failed")
			}

			// Trigger 4403 on A -> concurrent Ping detaches A at 50ms while A is
			// gated in the raw close handler waiting for B to install.
			close(rejectCh)
			select {
			case <-closeHandlerEntered:
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for A close handler entry", code)
			}
			_ = sessA.Ping(context.Background())

			select {
			case <-sessA.ctx.Done():
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for A write-error detach (ctx.Done)", code)
			}

			// Before A finishes decoding 4403, install healthy LAN session B on the
			// same Transport (same host key & phone identity) via EnsureConnected.
			tr.UpdateEndpoints([]string{lanWS}, nil, nil)
			sessB, err := tr.EnsureConnected(context.Background())
			if err != nil {
				t.Fatalf("%s: EnsureConnected(B) failed: %v", code, err)
			}
			if sessB == sessA || sessB.RouteLabel() != RouteLAN {
				t.Fatalf("%s: expected new healthy LAN session B, got %p tier=%q", code, sessB, sessB.RouteLabel())
			}

			// Release A's raw close handler deterministically after B is installed
			// so A finishes decoding its late 4403.
			bInstalledOnce.Do(func() { close(bInstalled) })
			select {
			case <-sessA.Closed():
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for A to finish closing", code)
			}

			// Late 4403 from detached A MUST be ignored because B superseded it (seq 1 != 2)!
			if got := revokedCount.Load(); got != 0 {
				t.Fatalf("%s: late 4403 from detached A fired OnRevoked after healthy B installed: count=%d", code, got)
			}
			if tr.Session() != sessB || sessB.Err() != nil {
				t.Fatalf("%s: healthy LAN session B disturbed by detached A: cur=%p errB=%v", code, tr.Session(), sessB.Err())
			}
		})
	}
}

func TestR18RevocationClearsPendingEventWithoutReplayingOnNewerInstall(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code, func(t *testing.T) {
			hostKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}

			lanGW := &mockGatewayServer{key: hostKey, handler: http.NotFoundHandler()}
			lanSrv := lanGW.start(t)
			lanWS := "ws" + strings.TrimPrefix(lanSrv.URL, "http")

			deadSrv := httptest.NewServer(http.NotFoundHandler())
			deadWS := "ws" + strings.TrimPrefix(deadSrv.URL, "http")
			deadSrv.Close()

			rejectFirst := make(chan struct{})
			serverDone := make(chan struct{})
			var connNum atomic.Int32
			upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
			relaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				n := connNum.Add(1)
				wire := NewWSWire(conn)
				hs, err := noise.NewHandshakeState(noise.Config{
					CipherSuite: CipherSuite,
					Pattern:     noise.HandshakeXK,
					Initiator:   false,
					Prologue:    Prologue(hostKey.Public),
					StaticKeypair: noise.DHKey{
						Private: hostKey.Private,
						Public:  hostKey.Public,
					},
				})
				if err != nil {
					return
				}
				m1, err := wire.Read(r.Context())
				if err != nil {
					return
				}
				if _, _, _, err := hs.ReadMessage(nil, m1); err != nil {
					return
				}
				m2, _, _, err := hs.WriteMessage(nil, nil)
				if err != nil {
					return
				}
				if err := wire.Write(r.Context(), m2); err != nil {
					return
				}
				m3, err := wire.Read(r.Context())
				if err != nil {
					return
				}
				_, _, sendCipher, err := hs.ReadMessage(nil, m3)
				if err != nil {
					return
				}
				welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_r18_rev"})
				welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeRaw)
				if err != nil {
					return
				}
				if err := wire.Write(r.Context(), welcomeCT); err != nil {
					return
				}
				if n == 1 {
					<-rejectFirst
					_ = conn.WriteControl(
						websocket.CloseMessage,
						websocket.FormatCloseMessage(CloseRefused, code),
						time.Now().Add(time.Second),
					)
				}
				select {
				case <-serverDone:
				case <-r.Context().Done():
				case <-time.After(5 * time.Second):
				}
			}))
			defer relaySrv.Close()
			defer close(serverDone)
			relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

			var (
				evMu          sync.Mutex
				relayEvents   []RouteEvent
				revokedCount  atomic.Int32
				pauseRelayA   atomic.Bool
				pausedOnce    sync.Once
				releaseOnce   sync.Once
				revokedSignal = make(chan struct{}, 4)
			)
			pausedA := make(chan struct{})
			releaseA := make(chan struct{})
			defer releaseOnce.Do(func() { close(releaseA) })

			tr, err := NewTransport(TransportConfig{
				HostPublicKey:     hostKey.Public,
				PhoneKey:          phoneKey,
				LANEndpoints:      []string{lanWS},
				RelayEndpoints:    []string{relayWS},
				PreferredRoute:    RouteAuto,
				KeepaliveInterval: -1,
				OnRouteChanged: func(tier, endpoint string) {
					if tier == RouteRelay && endpoint == relayWS && pauseRelayA.Load() {
						pausedOnce.Do(func() {
							close(pausedA)
							<-releaseA
						})
					}
				},
				OnRouteEvent: func(ev RouteEvent) {
					if ev.ToTier == RouteRelay {
						evMu.Lock()
						relayEvents = append(relayEvents, ev)
						evMu.Unlock()
					}
				},
				OnRevoked: func(error) {
					revokedCount.Add(1)
					select {
					case revokedSignal <- struct{}{}:
					default:
					}
				},
			})
			if err != nil {
				t.Fatalf("NewTransport: %v", err)
			}
			defer func() { _ = tr.Close() }()

			// Step 1: Connect initially on LAN.
			if _, err := tr.EnsureConnected(context.Background()); err != nil {
				t.Fatalf("%s: initial LAN connect: %v", code, err)
			}
			if tier, _ := tr.ActiveRoute(); tier != RouteLAN {
				t.Fatalf("%s: expected initial LAN tier, got %q", code, tier)
			}

			// Step 2: Fail LAN -> Relay A installs and pauses inside OnRouteChanged before OnRouteEvent.
			tr.UpdateEndpoints([]string{deadWS}, nil, nil)
			pauseRelayA.Store(true)
			probeADone := make(chan error, 1)
			go func() {
				_, _, pErr := tr.ProbeAndSelect(context.Background())
				probeADone <- pErr
			}()
			select {
			case <-pausedA:
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for Relay A to pause in OnRouteChanged", code)
			}

			// Step 3: Send real WS 4403 on active A; wait for OnRevoked == 1 and Session() == nil.
			close(rejectFirst)
			select {
			case <-revokedSignal:
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for OnRevoked", code)
			}
			deadline := time.Now().Add(5 * time.Second)
			for tr.Session() != nil {
				if time.Now().After(deadline) {
					t.Fatalf("%s: timed out waiting for Session() == nil after 4403", code)
				}
				time.Sleep(5 * time.Millisecond)
			}

			// Step 4: Install same-endpoint Relay B -> MUST NOT inherit/replay pre-revocation event!
			pauseRelayA.Store(false)
			sessB, err := tr.EnsureConnected(context.Background())
			if err != nil {
				t.Fatalf("%s: EnsureConnected(B) after 4403 failed: %v", code, err)
			}
			if sessB == nil || sessB.RouteLabel() != RouteRelay {
				t.Fatalf("%s: expected Relay session B, got %v", code, sessB)
			}

			// Step 5: Release paused A -> 0 pre-revocation events emitted!
			releaseOnce.Do(func() { close(releaseA) })
			<-probeADone

			if got := revokedCount.Load(); got != 1 {
				t.Fatalf("%s: expected OnRevoked == 1, got %d", code, got)
			}
			evMu.Lock()
			gotRelayEvs := append([]RouteEvent(nil), relayEvents...)
			evMu.Unlock()
			if len(gotRelayEvs) != 0 {
				t.Fatalf("%s: pre-revocation Relay event replayed onto post-revocation install B: %+v", code, gotRelayEvs)
			}
		})
	}

	t.Run("stale_detached_4403_preserves_newer_pending_event", func(t *testing.T) {
		hostKey, err := GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}

		rejectA := make(chan struct{})
		serverDone := make(chan struct{})
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		relaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			wire := NewWSWire(conn)
			hs, err := noise.NewHandshakeState(noise.Config{
				CipherSuite: CipherSuite,
				Pattern:     noise.HandshakeXK,
				Initiator:   false,
				Prologue:    Prologue(hostKey.Public),
				StaticKeypair: noise.DHKey{
					Private: hostKey.Private,
					Public:  hostKey.Public,
				},
			})
			if err != nil {
				return
			}
			m1, err := wire.Read(r.Context())
			if err != nil {
				return
			}
			if _, _, _, err := hs.ReadMessage(nil, m1); err != nil {
				return
			}
			m2, _, _, err := hs.WriteMessage(nil, nil)
			if err != nil {
				return
			}
			if err := wire.Write(r.Context(), m2); err != nil {
				return
			}
			m3, err := wire.Read(r.Context())
			if err != nil {
				return
			}
			_, _, sendCipher, err := hs.ReadMessage(nil, m3)
			if err != nil {
				return
			}
			welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_r18_stale_preserve"})
			welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeRaw)
			if err != nil {
				return
			}
			if err := wire.Write(r.Context(), welcomeCT); err != nil {
				return
			}
			<-rejectA
			_ = conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(CloseRefused, "PHONE_REMOVED"),
				time.Now().Add(time.Second),
			)
			select {
			case <-serverDone:
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
		}))
		defer relaySrv.Close()
		defer close(serverDone)

		lanGW := &mockGatewayServer{key: hostKey, handler: http.NotFoundHandler()}
		lanSrv := lanGW.start(t)
		lanWS := "ws" + strings.TrimPrefix(lanSrv.URL, "http")
		relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

		var (
			revokedCount atomic.Int32
			lanEvents    atomic.Int32
			pauseB       atomic.Bool
			pausedBOnce  sync.Once
			releaseBOnce sync.Once
			releaseAOnce sync.Once
		)
		pausedB := make(chan struct{})
		releaseB := make(chan struct{})
		releaseAClose := make(chan struct{})
		defer releaseBOnce.Do(func() { close(releaseB) })
		defer releaseAOnce.Do(func() { close(releaseAClose) })

		tr, err := NewTransport(TransportConfig{
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			RelayEndpoints:    []string{relayWS},
			PreferredRoute:    RouteAuto,
			KeepaliveInterval: -1,
			OnRouteChanged: func(tier, endpoint string) {
				if tier == RouteLAN && endpoint == lanWS && pauseB.Load() {
					pausedBOnce.Do(func() {
						close(pausedB)
						<-releaseB
					})
				}
			},
			OnRouteEvent: func(ev RouteEvent) {
				if ev.ToTier == RouteLAN && ev.ToEndpoint == lanWS {
					lanEvents.Add(1)
				}
			},
			OnRevoked: func(error) {
				revokedCount.Add(1)
			},
		})
		if err != nil {
			t.Fatalf("NewTransport: %v", err)
		}
		defer func() { _ = tr.Close() }()

		conn, resp, err := websocket.DefaultDialer.Dial(relayWS, nil)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if err != nil {
			t.Fatalf("Dial ws: %v", err)
		}
		wire := NewWSWire(conn)
		closeHandlerEntered := make(chan struct{})
		var enteredOnce sync.Once
		conn.SetCloseHandler(func(c int, text string) error {
			_ = conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(c, ""),
				time.Now().Add(time.Second),
			)
			enteredOnce.Do(func() { close(closeHandlerEntered) })
			select {
			case <-releaseAClose:
			case <-time.After(5 * time.Second):
			}
			return nil
		})

		var (
			sessMu  sync.Mutex
			sessRef *Session
		)
		sessA, err := Dial(context.Background(), DialConfig{
			Wire:              wire,
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			RouteLabel:        RouteRelay,
			EndpointURL:       relayWS,
			KeepaliveInterval: -1,
			OnClosed: func(s *Session) {
				sessMu.Lock()
				if sessRef == nil {
					sessRef = s
				}
				sessMu.Unlock()
				tr.onSessionClosed(s)
			},
			OnRevoked: func(err error) {
				sessMu.Lock()
				s := sessRef
				sessMu.Unlock()
				tr.handleSessionRevoked(s, err)
			},
		})
		if err != nil {
			t.Fatalf("Dial A: %v", err)
		}
		sessMu.Lock()
		sessRef = sessA
		sessMu.Unlock()
		if !tr.installSessionWithReason(sessA, RouteRelay, relayWS, "connect", false) {
			t.Fatal("installSessionWithReason(A) failed")
		}

		// Detach A via write error while A is gated inside raw 4403 close handler.
		close(rejectA)
		select {
		case <-closeHandlerEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for A close handler")
		}
		_ = sessA.Ping(context.Background())
		select {
		case <-sessA.ctx.Done():
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for A write-error detach")
		}

		// Install healthy LAN session B and pause B in OnRouteChanged BEFORE B emits its RouteEvent.
		tr.UpdateEndpoints([]string{lanWS}, nil, nil)
		pauseB.Store(true)
		bDone := make(chan error, 1)
		go func() {
			_, bErr := tr.EnsureConnected(context.Background())
			bDone <- bErr
		}()
		select {
		case <-pausedB:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for B to pause in OnRouteChanged")
		}

		// Release stale detached A -> A delivers late 4403 while B's pending event is still unclaimed!
		revGenBeforeStale := tr.RevocationGen()
		releaseAOnce.Do(func() { close(releaseAClose) })
		select {
		case <-sessA.Closed():
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for A to close")
		}
		if got := tr.RevocationGen(); got != revGenBeforeStale {
			t.Fatalf("stale detached 4403 advanced RevocationGen: before=%d after=%d", revGenBeforeStale, got)
		}

		// Release B -> B's pending LAN RouteEvent MUST still be intact and delivered once!
		releaseBOnce.Do(func() { close(releaseB) })
		if err := <-bDone; err != nil {
			t.Fatalf("EnsureConnected(B) failed: %v", err)
		}
		if got := revokedCount.Load(); got != 0 {
			t.Fatalf("expected stale detached 4403 to be ignored, got revokedCount=%d", got)
		}
		if got := lanEvents.Load(); got != 1 {
			t.Fatalf("stale detached 4403 cleared newer session B's pending RouteEvent: lanEvents=%d, want 1", got)
		}
	})
}
