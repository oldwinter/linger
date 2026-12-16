//go:build linux

package resourcemanager

import (
	"testing"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestParseLinuxTrackedEnvPreservesTagsAndReportsEnvReadFailed(t *testing.T) {
	if env, ok := parseLinuxTrackedEnv([]byte("LINGERX_MANAGED=1\x00LINGERX_OP_ID=op-1\x00")); !ok || env[rmproc.EnvOperationID] != "op-1" {
		t.Fatalf("valid parse = (%v, %v), want ok=true", env, ok)
	}

	for _, tc := range []struct {
		name     string
		raw      []byte
		wantOpID string
	}{
		{name: "empty", raw: nil},
		{name: "missing_eq_only", raw: []byte("LINGERX_OP_ID\x00")},
		{name: "op_id_B_then_broken", raw: []byte("LINGERX_OP_ID=B\x00BROKEN\x00"), wantOpID: "B"},
		{name: "broken_then_op_id_B", raw: []byte("BROKEN\x00LINGERX_OP_ID=B\x00"), wantOpID: "B"},
		{name: "op_id_B_then_unterminated", raw: []byte("LINGERX_OP_ID=B\x00TRUNC"), wantOpID: "B"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, envOK := parseLinuxTrackedEnv(tc.raw)
			if envOK {
				t.Fatalf("parseLinuxTrackedEnv(%s) returned envOK=true, want false", tc.name)
			}
			if tc.wantOpID != "" && env[rmproc.EnvOperationID] != tc.wantOpID {
				t.Fatalf("parseLinuxTrackedEnv(%s) env[%s]=%q, want %q", tc.name, rmproc.EnvOperationID, env[rmproc.EnvOperationID], tc.wantOpID)
			}
			if tc.wantOpID == "" && env != nil {
				t.Fatalf("parseLinuxTrackedEnv(%s) env=%v, want nil", tc.name, env)
			}
		})
	}
}
