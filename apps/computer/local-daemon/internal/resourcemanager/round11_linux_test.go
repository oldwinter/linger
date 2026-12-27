//go:build linux

package resourcemanager

import (
	"testing"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestRound11ParseLinuxTrackedEnvRejectsWhitespaceSpoofAndFlagsTagConflicts(t *testing.T) {
	t.Parallel()
	t.Run("leading_space_key_never_overwrites_opB", func(t *testing.T) {
		env, envOK, conflict := parseLinuxTrackedEnv([]byte("LINGERX_OP_ID=B\x00BROKEN\x00 LINGERX_OP_ID=A\x00"))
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
			raw     string
			wantKey string
			wantVal string
		}{
			{
				name:    "op_id_B_then_A",
				raw:     "LINGERX_OP_ID=B\x00LINGERX_OP_ID=A\x00",
				wantKey: rmproc.EnvOperationID,
				wantVal: "B",
			},
			{
				name:    "op_id_A_then_B",
				raw:     "LINGERX_OP_ID=A\x00LINGERX_OP_ID=B\x00",
				wantKey: rmproc.EnvOperationID,
				wantVal: "A",
			},
			{
				name:    "daemon_pid_conflict",
				raw:     "LINGERX_DAEMON_PID=900\x00LINGERX_DAEMON_PID=500\x00",
				wantKey: rmproc.EnvDaemonPID,
				wantVal: "900",
			},
			{
				name:    "conflict_then_unterminated",
				raw:     "LINGERX_OP_ID=B\x00LINGERX_OP_ID=A\x00TRUNC",
				wantKey: rmproc.EnvOperationID,
				wantVal: "B",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				env, envOK, conflict := parseLinuxTrackedEnv([]byte(tc.raw))
				if envOK || !conflict {
					t.Fatalf("parseLinuxTrackedEnv(%s) = (env=%v, envOK=%v, conflict=%v), want envOK=false conflict=true", tc.name, env, envOK, conflict)
				}
				if env[tc.wantKey] != tc.wantVal {
					t.Fatalf("parseLinuxTrackedEnv(%s) env[%s] = %q, want %q", tc.name, tc.wantKey, env[tc.wantKey], tc.wantVal)
				}
			})
		}
	})
}
