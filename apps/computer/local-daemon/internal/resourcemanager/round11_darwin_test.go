//go:build darwin

package resourcemanager

import (
	"encoding/binary"
	"testing"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestRound11DecodeDarwinProcArgsRejectsWhitespaceSpoofAndFlagsTagConflicts(t *testing.T) {
	t.Parallel()
	makeBuf := func(argc uint32, body []byte) []byte {
		buf := make([]byte, 4+len(body))
		binary.LittleEndian.PutUint32(buf[:4], argc)
		copy(buf[4:], body)
		return buf
	}

	t.Run("leading_space_key_never_overwrites_opB", func(t *testing.T) {
		raw := makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00BROKEN\x00 LINGERX_OP_ID=A\x00"))
		_, _, env, envOK, conflict := decodeDarwinProcArgs(raw)
		if envOK {
			t.Fatal("expected envOK=false for broken + leading-space key")
		}
		if conflict {
			t.Fatal("expected conflict=false when second key is non-exact leading-space key")
		}
		if env[rmproc.EnvOperationID] != "B" {
			t.Fatalf("env[LINGERX_OP_ID] = %q, want %q", env[rmproc.EnvOperationID], "B")
		}
	})

	t.Run("duplicate_conflicting_exact_keys_set_conflict_and_keep_first_value", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			body    string
			wantKey string
			wantVal string
		}{
			{
				name:    "op_id_B_then_A",
				body:    "/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00LINGERX_OP_ID=A\x00",
				wantKey: rmproc.EnvOperationID,
				wantVal: "B",
			},
			{
				name:    "op_id_A_then_B",
				body:    "/bin/app\x00arg0\x00LINGERX_OP_ID=A\x00LINGERX_OP_ID=B\x00",
				wantKey: rmproc.EnvOperationID,
				wantVal: "A",
			},
			{
				name:    "daemon_pid_conflict",
				body:    "/bin/app\x00arg0\x00LINGERX_DAEMON_PID=900\x00LINGERX_DAEMON_PID=500\x00",
				wantKey: rmproc.EnvDaemonPID,
				wantVal: "900",
			},
			{
				name:    "conflict_then_unterminated",
				body:    "/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00LINGERX_OP_ID=A\x00TRUNC",
				wantKey: rmproc.EnvOperationID,
				wantVal: "B",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				_, _, env, envOK, conflict := decodeDarwinProcArgs(makeBuf(1, []byte(tc.body)))
				if envOK || !conflict {
					t.Fatalf("decodeDarwinProcArgs(%s) = (env=%v, envOK=%v, conflict=%v), want envOK=false conflict=true", tc.name, env, envOK, conflict)
				}
				if env[tc.wantKey] != tc.wantVal {
					t.Fatalf("decodeDarwinProcArgs(%s) env[%s] = %q, want %q", tc.name, tc.wantKey, env[tc.wantKey], tc.wantVal)
				}
			})
		}
	})
}
