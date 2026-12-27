//go:build darwin

package resourcemanager

import (
	"encoding/binary"
	"testing"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestDecodeDarwinProcArgsPreservesTagsAndReportsEnvReadFailed(t *testing.T) {
	t.Parallel()
	makeBuf := func(argc uint32, body []byte) []byte {
		buf := make([]byte, 4+len(body))
		binary.LittleEndian.PutUint32(buf[:4], argc)
		copy(buf[4:], body)
		return buf
	}

	valid := makeBuf(1, []byte("/usr/bin/app\x00\x00app\x00LINGERX_MANAGED=1\x00LINGERX_OP_ID=op-1\x00\x00"))
	execPath, args, env, ok, conflict := decodeDarwinProcArgs(valid)
	if !ok || conflict || execPath != "/usr/bin/app" || len(args) != 1 || env[rmproc.EnvOperationID] != "op-1" {
		t.Fatalf("valid decode = (%q, %v, %v, %v, %v), want ok=true conflict=false", execPath, args, env, ok, conflict)
	}

	for _, tc := range []struct {
		name     string
		raw      []byte
		wantOpID string
	}{
		{name: "too_short", raw: []byte{1, 2}},
		{name: "truncated_before_env", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00"))},
		{name: "op_id_B_then_broken", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00BROKEN\x00")), wantOpID: "B"},
		{name: "broken_then_op_id_B", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00BROKEN\x00LINGERX_OP_ID=B\x00")), wantOpID: "B"},
		{name: "op_id_B_then_unterminated", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00TRUNC")), wantOpID: "B"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, _, env, envOK, _ := decodeDarwinProcArgs(tc.raw)
			if envOK {
				t.Fatalf("decodeDarwinProcArgs(%s) returned envOK=true, want false", tc.name)
			}
			if tc.wantOpID != "" && env[rmproc.EnvOperationID] != tc.wantOpID {
				t.Fatalf("decodeDarwinProcArgs(%s) env[%s]=%q, want %q", tc.name, rmproc.EnvOperationID, env[rmproc.EnvOperationID], tc.wantOpID)
			}
			if tc.wantOpID == "" && env != nil {
				t.Fatalf("decodeDarwinProcArgs(%s) env=%v, want nil", tc.name, env)
			}
		})
	}
}
