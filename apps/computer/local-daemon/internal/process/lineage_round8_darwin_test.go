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
	execPath, args, env, ok := parseDarwinProcArgs2(valid)
	if !ok || execPath != "/usr/bin/app" || len(args) != 1 || env[EnvOperationID] != "op-1" {
		t.Fatalf("valid parse = (%q, %v, %v, %v), want ok=true", execPath, args, env, ok)
	}

	cases := []struct {
		name string
		raw  []byte
	}{
		{name: "too_short", raw: []byte{1, 2}},
		{name: "negative_argc", raw: makeBuf(^uint32(0), []byte("/bin/app\x00"))},
		{name: "unterminated_exec", raw: makeBuf(1, []byte("/bin/app"))},
		{name: "missing_args", raw: makeBuf(1, []byte("/bin/app\x00\x00"))},
		{name: "truncated_arg", raw: makeBuf(1, []byte("/bin/app\x00arg0"))},
		{name: "truncated_before_env", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00"))},
		{name: "unterminated_env", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID=op-1"))},
		{name: "missing_equals_op_id_only", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_OP_ID\x00"))},
		{name: "missing_equals_after_valid_entry", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00LINGERX_MANAGED=1\x00LINGERX_OP_ID\x00"))},
		{name: "missing_equals_generic_corrupt_entry", raw: makeBuf(1, []byte("/bin/app\x00arg0\x00CORRUPT_NO_EQ\x00LINGERX_MANAGED=1\x00"))},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, env, envOK := parseDarwinProcArgs2(tc.raw); envOK || env != nil {
				t.Fatalf("parseDarwinProcArgs2(%s) returned (env=%v, envOK=%v), want (nil, false)", tc.name, env, envOK)
			}
		})
	}
}
