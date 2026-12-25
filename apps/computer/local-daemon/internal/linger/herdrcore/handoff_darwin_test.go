//go:build darwin

package herdrcore

import (
	"context"
	"errors"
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
		func(context.Context) (string, error) { return "Aqua", nil },
		nil,
	)
	if err != nil {
		t.Fatalf("detectLoginSessionDarwinWith error: %v", err)
	}
	if probe2.CoreConfirmed || probe2.Status.GUI {
		t.Fatalf("hello without login_session must not claim core GUI: %+v", probe2)
	}
}
