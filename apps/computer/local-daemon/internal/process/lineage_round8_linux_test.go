//go:build linux

package process

import "testing"

func TestParseLinuxEnvironRejectsEmptyOrTruncatedBuffer(t *testing.T) {
	if env, ok, conflict := parseLinuxEnviron([]byte("LINGERX_MANAGED=1\x00LINGERX_OP_ID=op-1\x00")); !ok || conflict || env[EnvOperationID] != "op-1" {
		t.Fatalf("valid parse = (%v, %v, %v), want ok=true conflict=false", env, ok, conflict)
	}
	if _, ok, _ := parseLinuxEnviron(nil); ok {
		t.Fatal("nil buffer must return ok=false")
	}
	if _, ok, _ := parseLinuxEnviron([]byte{}); ok {
		t.Fatal("empty buffer must return ok=false")
	}
	if env, ok, _ := parseLinuxEnviron([]byte("LINGERX_MANAGED=1\x00LINGERX_OP_ID=op-1")); ok || env[EnvManaged] != "1" || env[EnvOperationID] != "" {
		t.Fatalf("unterminated/truncated buffer = (%v, %v), want managed preserved and ok=false", env, ok)
	}
	for _, tc := range []struct {
		name        string
		raw         []byte
		wantEnvOpID string
		wantManaged string
	}{
		{name: "op_id_missing_eq", raw: []byte("LINGERX_OP_ID\x00")},
		{name: "managed_then_missing_eq", raw: []byte("LINGERX_MANAGED=1\x00LINGERX_OP_ID\x00"), wantManaged: "1"},
		{name: "corrupt_then_managed", raw: []byte("CORRUPT_NO_EQ\x00LINGERX_MANAGED=1\x00"), wantManaged: "1"},
		{name: "op_id_B_then_broken", raw: []byte("LINGERX_OP_ID=B\x00BROKEN\x00"), wantEnvOpID: "B"},
		{name: "broken_then_op_id_B", raw: []byte("BROKEN\x00LINGERX_OP_ID=B\x00"), wantEnvOpID: "B"},
		{name: "op_id_B_then_unterminated", raw: []byte("LINGERX_OP_ID=B\x00TRUNC"), wantEnvOpID: "B"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, ok, _ := parseLinuxEnviron(tc.raw)
			if ok {
				t.Fatalf("parseLinuxEnviron(%q) = (%v, true), want ok=false (EnvReadFailed=true)", string(tc.raw), env)
			}
			if tc.wantEnvOpID != "" && env[EnvOperationID] != tc.wantEnvOpID {
				t.Fatalf("parseLinuxEnviron(%q) env[%s]=%q, want %q", string(tc.raw), EnvOperationID, env[EnvOperationID], tc.wantEnvOpID)
			}
			if tc.wantManaged != "" && env[EnvManaged] != tc.wantManaged {
				t.Fatalf("parseLinuxEnviron(%q) env[%s]=%q, want %q", string(tc.raw), EnvManaged, env[EnvManaged], tc.wantManaged)
			}
			if tc.wantEnvOpID == "" && tc.wantManaged == "" && env != nil {
				t.Fatalf("parseLinuxEnviron(%q) = (%v, false), want (nil, false)", string(tc.raw), env)
			}
		})
	}
}
