//go:build linux

package process

import "testing"

func TestParseLinuxEnvironRejectsEmptyOrTruncatedBuffer(t *testing.T) {
	if env, ok := parseLinuxEnviron([]byte("LINGERX_MANAGED=1\x00LINGERX_OP_ID=op-1\x00")); !ok || env[EnvOperationID] != "op-1" {
		t.Fatalf("valid parse = (%v, %v), want ok=true", env, ok)
	}
	if _, ok := parseLinuxEnviron(nil); ok {
		t.Fatal("nil buffer must return ok=false")
	}
	if _, ok := parseLinuxEnviron([]byte{}); ok {
		t.Fatal("empty buffer must return ok=false")
	}
	if _, ok := parseLinuxEnviron([]byte("LINGERX_MANAGED=1\x00LINGERX_OP_ID=op-1")); ok {
		t.Fatal("unterminated/truncated buffer must return ok=false")
	}
	for _, raw := range [][]byte{
		[]byte("LINGERX_OP_ID\x00"),
		[]byte("LINGERX_MANAGED=1\x00LINGERX_OP_ID\x00"),
		[]byte("CORRUPT_NO_EQ\x00LINGERX_MANAGED=1\x00"),
	} {
		if env, ok := parseLinuxEnviron(raw); ok || env != nil {
			t.Fatalf("parseLinuxEnviron(%q) = (%v, %v), want (nil, false)", string(raw), env, ok)
		}
	}
}
