package corebridge

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestInstantReplayUsesOnlySurrogatesAndDoesNotNotify(t *testing.T) {
	t.Parallel()
	host := newFakeHostBridge()
	rt, err := Start([]byte(`{"app_version":"1.0.2","auto_connect":false,"start_discovery":false}`), host)
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	const events = `"events":[{"kind":"offline","ms":0,"ref":0},{"kind":"send","ms":5,"ref":0},{"kind":"online","ms":10,"ref":0},{"kind":"seen","ms":11,"ref":1},{"kind":"seen","ms":12,"ref":1}]`
	before := rt.coalescer.Rev()
	host.mu.Lock()
	calls := len(host.ops)
	host.mu.Unlock()
	for range 3 {
		result, err := rt.Dispatch([]byte(`{"type":"replay.project","payload":{"expected":1,` + events + `}}`))
		if err != nil || !bytes.Contains(result, []byte(`"counts":[0,0,0,1,1]`)) || !bytes.Contains(result, []byte(`"version":"1.0.2"`)) {
			t.Fatalf("%s: %v", result, err)
		}
	}
	blocked, err := rt.Dispatch([]byte(`{"type":"replay.project","payload":{"expected":1,"raw_message":"do not retain",` + events + `}}`))
	if err == nil || bytes.Contains(blocked, []byte("do not retain")) {
		t.Fatal("private fields accepted")
	}
	if rt.coalescer.Rev() != before {
		t.Fatal("replay changed the live revision")
	}
	if items, _ := rt.Store().RoomMessages("local"); len(items) != 0 {
		t.Fatal("replay changed a live room")
	}
	host.mu.Lock()
	defer host.mu.Unlock()
	if len(host.ops) != calls {
		t.Fatal("replay called the host")
	}
}

func TestObservedSendCodeRequiresStructuredEvidence(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		err  error
		want string
	}{
		{fmt.Errorf("transport: %w", &net.OpError{Op: "dial", Err: context.DeadlineExceeded}), "SEND_NOT_CONNECTED"},
		{&net.OpError{Op: "read", Err: context.DeadlineExceeded}, ""},
		{&api.APIError{StatusCode: 403}, "SEND_REJECTED"},
		{&api.APIError{StatusCode: 408}, ""},
		{&api.APIError{StatusCode: 502}, ""},
		{context.DeadlineExceeded, ""},
	} {
		if observedSendCode(false, tc.err) != "" || observedSendCode(true, tc.err) != tc.want {
			t.Fatalf("incorrect send observation for %T", tc.err)
		}
	}
}
