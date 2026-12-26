//go:build darwin

package herdrcore

import (
	"context"
	"errors"
	"io"
	"math"
	"syscall"
	"testing"
)

func TestHandoffRetiredHoldersVerificationAndFiltering(t *testing.T) {
	const (
		selfPID = 9999
		selfUID = uint32(501)
	)
	identities := map[int]darwinProcessIdentity{
		10001: {UID: selfUID, Comm: "herdr-core", StartTimeSec: 1700000100, StartTimeUsec: 42, HasStartTime: true},
		10002: {UID: selfUID, Comm: "herdr-core", StartTimeSec: 1700000200, StartTimeUsec: 11, HasStartTime: true}, // ESRCH on kill
		10003: {UID: 502, Comm: "herdr-core", StartTimeSec: 1700000300, StartTimeUsec: 0, HasStartTime: true},      // wrong UID
		10004: {UID: selfUID, Comm: "vim", StartTimeSec: 1700000400, StartTimeUsec: 0, HasStartTime: true},         // wrong comm
		10005: {UID: selfUID, Comm: "herdr-core", StartTimeSec: 1700009999, StartTimeUsec: 0, HasStartTime: true},  // PID reused (different start time)
	}

	targets := []RetiredHolderTarget{
		{PID: 0},
		{PID: 1},
		{PID: selfPID},
		{PID: math.MaxInt32 + 1}, // would overflow signed pid_t
		{PID: math.MaxUint32},    // would overflow to -1 (broadcast!)
		{PID: 10001, StartTimeSec: 1700000100, StartTimeUsec: 42, HasStartTime: true},
		{PID: 10002, StartTimeSec: 1700000200, StartTimeUsec: 11, HasStartTime: true},
		{PID: 10003, StartTimeSec: 1700000300, StartTimeUsec: 0, HasStartTime: true},
		{PID: 10004, StartTimeSec: 1700000400, StartTimeUsec: 0, HasStartTime: true},
		{PID: 10005, StartTimeSec: 1700000500, StartTimeUsec: 0, HasStartTime: true},
		{PID: 10006, StartTimeSec: 1700000600, StartTimeUsec: 0, HasStartTime: true}, // inspector fails
		{PID: 10001, HasStartTime: false},                                            // P1-1: missing continuity fingerprint must NEVER be signaled
	}

	var signaled []int
	count, err := handoffRetiredHoldersWith(
		t.Context(),
		targets,
		selfPID,
		selfUID,
		func(pid int) (darwinProcessIdentity, error) {
			if ident, ok := identities[pid]; ok {
				return ident, nil
			}
			return darwinProcessIdentity{}, errors.New("proc unavailable")
		},
		func(pid int) error {
			if pid == 10002 {
				return syscall.ESRCH
			}
			signaled = append(signaled, pid)
			return nil
		},
	)
	if err != nil {
		t.Fatalf("handoffRetiredHoldersWith error: %v", err)
	}
	if count != 1 || len(signaled) != 1 || signaled[0] != 10001 {
		t.Fatalf("expected ONLY verified holder 10001 signaled, got count=%d signaled=%v", count, signaled)
	}
}

type stubDarwinSessionClient struct {
	helloErr  error
	hello     HelloResult
	statusErr error
	status    StatusResult
}

func (s *stubDarwinSessionClient) Hello(context.Context, HelloParams) (HelloResult, error) {
	return s.hello, s.helloErr
}

func (s *stubDarwinSessionClient) ServerStatus(context.Context) (StatusResult, error) {
	return s.status, s.statusErr
}

func (*stubDarwinSessionClient) Call(context.Context, string, any, any) error {
	return nil
}

func TestDetectLoginSessionDarwinNeverImpersonatesMissingCore(t *testing.T) {
	// Missing core hello must NOT fabricate CoreConfirmed=true or GUI=true from Aqua host.
	probe, err := detectLoginSessionDarwinWith(
		t.Context(),
		&stubDarwinSessionClient{helloErr: errors.New("dial failed")},
		501,
		func(context.Context) (string, error) { return "Aqua", nil },
		nil,
	)
	if err != nil {
		t.Fatalf("detectLoginSessionDarwinWith error: %v", err)
	}
	if probe.CoreConfirmed || probe.Status.GUI || !probe.HostIsGUI {
		t.Fatalf("missing core hello must not impersonate Aqua core: %+v", probe)
	}

	// Explicit core hello without login_session must also remain unconfirmed.
	probe2, err := detectLoginSessionDarwinWith(
		t.Context(),
		&stubDarwinSessionClient{hello: HelloResult{}},
		501,
		func(context.Context) (string, error) { return "Aqua", nil },
		nil,
	)
	if err != nil {
		t.Fatalf("detectLoginSessionDarwinWith error: %v", err)
	}
	if probe2.CoreConfirmed || probe2.Status.GUI {
		t.Fatalf("hello without login_session must not claim core GUI: %+v", probe2)
	}

	// P1-2: server.status omitting authoritative holders array (e.g. {"live": 1})
	// must set HoldersUnconfirmed=true so repair cannot falsely return repaired=true.
	guiTrue := true
	probe3, err := detectLoginSessionDarwinWith(
		t.Context(),
		&stubDarwinSessionClient{
			hello:  HelloResult{LoginSession: &LoginSession{GUI: &guiTrue}},
			status: StatusResult{Live: 1}, // Holders == nil (omitted in JSON)
		},
		501,
		func(context.Context) (string, error) { return "Aqua", nil },
		nil,
	)
	if err != nil {
		t.Fatalf("detectLoginSessionDarwinWith error: %v", err)
	}
	if !probe3.HoldersUnconfirmed || probe3.LiveTerminals != 1 {
		t.Fatalf("status without holders array must set HoldersUnconfirmed=true: %+v", probe3)
	}
}

func TestRestartHerdrCoreServerStartsFreshAquaCoreForZeroHolders(t *testing.T) {
	// P1-3: On zero-holder core, server.restart stops the core and leaves socket ENOENT.
	// restartHerdrCoreServerWith must invoke `hc server start` in the current Aqua session.
	var restartCalled bool
	var startCalled int
	var startSession string
	socketAlive := true

	err := restartHerdrCoreServerWith(
		t.Context(),
		&Client{
			Executable: "/usr/local/bin/hc",
			Session:    "work",
			Socket:     "/tmp/fake-hc.sock",
			Dial: func(context.Context) (io.ReadWriteCloser, error) {
				restartCalled = true
				socketAlive = false
				return nil, errors.New("eof after restart")
			},
		},
		func(_ context.Context, executable, session string, _ []string) error {
			startCalled++
			startSession = session
			if executable != "/usr/local/bin/hc" {
				t.Fatalf("unexpected executable: %q", executable)
			}
			socketAlive = true
			return nil
		},
		func(string) bool { return socketAlive },
	)
	if err != nil {
		t.Fatalf("restartHerdrCoreServerWith error: %v", err)
	}
	if !restartCalled || startCalled != 1 || startSession != "work" || !socketAlive {
		t.Fatalf("expected restart + Aqua startServer(work), got restart=%v start=%d session=%q alive=%v", restartCalled, startCalled, startSession, socketAlive)
	}
}

func TestRestartHerdrCoreServerPreservesBothErrors(t *testing.T) {
	restartErr := errors.New("restart unavailable")
	startErr := errors.New("start failed")
	err := restartHerdrCoreServerWith(
		t.Context(),
		&Client{
			Executable: "hc",
			Dial: func(context.Context) (io.ReadWriteCloser, error) {
				return nil, restartErr
			},
		},
		func(context.Context, string, string, []string) error { return startErr },
		nil,
	)
	if !errors.Is(err, restartErr) || !errors.Is(err, startErr) {
		t.Fatalf("expected both restart and start errors, got %v", err)
	}
	if got, want := err.Error(), "server.restart: restart unavailable; server start: start failed"; got != want {
		t.Fatalf("error message = %q, want %q", got, want)
	}
}
