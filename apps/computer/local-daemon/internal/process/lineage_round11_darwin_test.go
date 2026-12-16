//go:build darwin

package process

import (
	"encoding/binary"
	"testing"
)

func TestRound11ParseDarwinProcArgs2RejectsWhitespaceSpoofAndFlagsTagConflicts(t *testing.T) {
	makeBuf := func(argc uint32, body []byte) []byte {
		buf := make([]byte, 4+len(body))
		binary.LittleEndian.PutUint32(buf[:4], argc)
		copy(buf[4:], body)
		return buf
	}

	t.Run("leading_space_key_never_overwrites_opB", func(t *testing.T) {
		raw := makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00BROKEN\x00 LINGERX_OP_ID=A\x00"))
		_, _, env, envOK, conflict := parseDarwinProcArgs2(raw)
		if envOK {
			t.Fatal("expected envOK=false for broken + leading-space key")
		}
		if conflict {
			t.Fatal("expected conflict=false when second key is non-exact leading-space key")
		}
		if env[EnvOperationID] != "B" {
			t.Fatalf("env[LINGERX_OP_ID] = %q, want %q", env[EnvOperationID], "B")
		}
	})

	t.Run("trailing_space_and_lowercase_keys_never_overwrite_opB", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			body string
		}{
			{name: "trailing_space", body: "/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00LINGERX_OP_ID =A\x00"},
			{name: "lowercase_key", body: "/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00lingerx_op_id=A\x00"},
			{name: "only_leading_space_key", body: "/bin/app\x00arg0\x00 LINGERX_OP_ID=A\x00"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				_, _, env, envOK, _ := parseDarwinProcArgs2(makeBuf(1, []byte(tc.body)))
				if envOK {
					t.Fatalf("parseDarwinProcArgs2(%s) returned envOK=true, want false", tc.name)
				}
				if tc.name == "only_leading_space_key" {
					if env[EnvOperationID] != "" {
						t.Fatalf("leading-space key must not populate canonical env key, got %v", env)
					}
					return
				}
				if env[EnvOperationID] != "B" {
					t.Fatalf("parseDarwinProcArgs2(%s) env[LINGERX_OP_ID] = %q, want %q", tc.name, env[EnvOperationID], "B")
				}
			})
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
				wantKey: EnvOperationID,
				wantVal: "B",
			},
			{
				name:    "op_id_A_then_B",
				body:    "/bin/app\x00arg0\x00LINGERX_OP_ID=A\x00LINGERX_OP_ID=B\x00",
				wantKey: EnvOperationID,
				wantVal: "A",
			},
			{
				name:    "daemon_pid_conflict",
				body:    "/bin/app\x00arg0\x00LINGERX_DAEMON_PID=900\x00LINGERX_DAEMON_PID=500\x00",
				wantKey: EnvDaemonPID,
				wantVal: "900",
			},
			{
				name:    "conflict_followed_by_unterminated_tail",
				body:    "/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00LINGERX_OP_ID=A\x00TRUNC",
				wantKey: EnvOperationID,
				wantVal: "B",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				_, _, env, envOK, conflict := parseDarwinProcArgs2(makeBuf(1, []byte(tc.body)))
				if envOK || !conflict {
					t.Fatalf("parseDarwinProcArgs2(%s) = (env=%v, envOK=%v, conflict=%v), want envOK=false conflict=true", tc.name, env, envOK, conflict)
				}
				if env[tc.wantKey] != tc.wantVal {
					t.Fatalf("parseDarwinProcArgs2(%s) env[%s] = %q, want %q", tc.name, tc.wantKey, env[tc.wantKey], tc.wantVal)
				}
			})
		}
	})

	t.Run("identical_duplicate_exact_key_is_not_conflict", func(t *testing.T) {
		raw := makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID=A\x00LINGERX_OP_ID=A\x00"))
		_, _, env, envOK, conflict := parseDarwinProcArgs2(raw)
		if !envOK || conflict || env[EnvOperationID] != "A" {
			t.Fatalf("identical duplicate = (env=%v, envOK=%v, conflict=%v), want envOK=true conflict=false", env, envOK, conflict)
		}
	})
}
