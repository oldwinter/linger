//go:build darwin

package process

import (
	"encoding/binary"
	"testing"
)

func TestParseDarwinProcArgs2RejectsTruncatedOrMalformedEnv(t *testing.T) {
	makeBuf := func(argc uint32, body []byte) []byte {
		buf := make([]byte, 4+len(body))
		binary.LittleEndian.PutUint32(buf[:4], argc)
		copy(buf[4:], body)
		return buf
	}

	// Well-formed buffer with NUL-terminated execPath, arg, and envp.
	valid := makeBuf(1, []byte("/usr/bin/app\x00\x00app\x00LINGERX_MANAGED=1\x00LINGERX_OP_ID=op-1\x00\x00"))
	execPath, args, env, ok, conflict := parseDarwinProcArgs2(valid)
	if !ok || conflict || execPath != "/usr/bin/app" || len(args) != 1 || env[EnvOperationID] != "op-1" {
		t.Fatalf("valid parse = (%q, %v, %v, %v, %v), want ok=true conflict=false", execPath, args, env, ok, conflict)
	}

	cases := []struct {
		name        string
		raw         []byte
		wantEnvOpID string
		wantManaged string
	}{
		{name: "too_short", raw: []byte{1, 2}},
		{name: "negative_argc", raw: makeBuf(^uint32(0), []byte("/bin/app\x00"))},
		{name: "unterminated_exec", raw: makeBuf(1, []byte("/bin/app"))},
		{name: "missing_args", raw: makeBuf(1, []byte("/bin/app\x00\x00"))},
		{name: "truncated_arg", raw: makeBuf(1, []byte("/bin/app\x00arg0"))},
		{name: "truncated_before_env", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00"))},
		{name: "unterminated_env", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID=op-1"))},
		{name: "missing_equals_op_id_only", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID\x00"))},
		{name: "missing_equals_after_valid_entry", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_MANAGED=1\x00LINGERX_OP_ID\x00")), wantManaged: "1"},
		{name: "missing_equals_generic_corrupt_entry", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00CORRUPT_NO_EQ\x00LINGERX_MANAGED=1\x00")), wantManaged: "1"},
		{name: "broken_after_valid_op_id_preserves_op_id_and_sets_failed", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00BROKEN\x00")), wantEnvOpID: "B"},
		{name: "broken_before_valid_op_id_preserves_op_id_and_sets_failed", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00BROKEN\x00LINGERX_OP_ID=B\x00")), wantEnvOpID: "B"},
		{name: "unterminated_after_valid_op_id_preserves_op_id_and_sets_failed", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID=B\x00TRUNC")), wantEnvOpID: "B"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, env, envOK, _ := parseDarwinProcArgs2(tc.raw)
			if envOK {
				t.Fatalf("parseDarwinProcArgs2(%s) returned envOK=true, want false (EnvReadFailed=true)", tc.name)
			}
			if tc.wantEnvOpID != "" {
				if env[EnvOperationID] != tc.wantEnvOpID {
					t.Fatalf("parseDarwinProcArgs2(%s) env[%s]=%q, want %q (env=%v)", tc.name, EnvOperationID, env[EnvOperationID], tc.wantEnvOpID, env)
				}
			}
			if tc.wantManaged != "" {
				if env[EnvManaged] != tc.wantManaged {
					t.Fatalf("parseDarwinProcArgs2(%s) env[%s]=%q, want %q (env=%v)", tc.name, EnvManaged, env[EnvManaged], tc.wantManaged, env)
				}
			}
			if tc.wantEnvOpID == "" && tc.wantManaged == "" && env != nil {
				t.Fatalf("parseDarwinProcArgs2(%s) returned unexpected env=%v, want nil", tc.name, env)
			}
		})
	}
}
