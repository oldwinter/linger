package process

import (
	"path/filepath"
	"testing"
)

func TestInjectAndRecognizeLineageEnv(t *testing.T) {
	base := map[string]string{"PATH": "/usr/bin"}
	out := InjectLineageEnv(base, LineageTags{
		DaemonInstance: "daemon-42-abc",
		DaemonPID:      42,
		OperationID:    "op-123",
		AgentID:        "agent-7",
		WorkitemID:     "workitem_99",
	})
	if base[EnvManaged] != "" {
		t.Fatal("InjectLineageEnv mutated caller map")
	}
	want := map[string]string{
		"PATH":            "/usr/bin",
		EnvManaged:        "1",
		EnvDaemonInstance: "daemon-42-abc",
		EnvDaemonPID:      "42",
		EnvOperationID:    "op-123",
		EnvAgentID:        "agent-7",
		EnvWorkitemID:     "workitem_99",
	}
	for k, w := range want {
		if got := out[k]; got != w {
			t.Fatalf("out[%q] = %q, want %q", k, got, w)
		}
	}
	for _, key := range []string{EnvManaged, EnvDaemonInstance, EnvDaemonPID, EnvOperationID, EnvAgentID, EnvWorkitemID, "lingerx_op_id"} {
		if !IsLineageEnvKey(key) {
			t.Fatalf("expected IsLineageEnvKey(%q) == true", key)
		}
	}
	if IsLineageEnvKey("PATH") || IsLineageEnvKey("LINGERX_CHILD_RESOURCE_GUARD") {
		t.Fatal("unexpected IsLineageEnvKey match for non-lineage key")
	}
}

func TestExtractWorkitemID(t *testing.T) {
	cases := []struct {
		name       string
		candidates []string
		want       string
	}{
		{
			name:       "from worktree path",
			candidates: []string{"/Users/dev/.linger/task-workspaces/tenant_1/agent_2/workitem_abc123/wt"},
			want:       "workitem_abc123",
		},
		{
			name:       "from execution context key",
			candidates: []string{"task:workitem_xyz9:main"},
			want:       "workitem_xyz9",
		},
		{
			name:       "ignores bare prefix",
			candidates: []string{"/tmp/workitem_/wt"},
			want:       "",
		},
		{
			name:       "none present",
			candidates: []string{"/Users/dev/project"},
			want:       "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ExtractWorkitemID(tc.candidates...); got != tc.want {
				t.Fatalf("ExtractWorkitemID(%v) = %q, want %q", tc.candidates, got, tc.want)
			}
		})
	}
}

func TestIsManagedWorktreePath(t *testing.T) {
	root := filepath.Join(t.TempDir(), "task-workspaces")
	valid := filepath.Join(root, "tenant1", "agent1", "workitem_42", "wt", "subdir")
	outside := filepath.Join(t.TempDir(), "other", "workitem_42", "wt")
	missingWt := filepath.Join(root, "tenant1", "agent1", "workitem_42", "notes")

	if !isManagedWorktreePath(valid, root) {
		t.Fatalf("expected %q to match root %q", valid, root)
	}
	if isManagedWorktreePath(outside, root) {
		t.Fatalf("expected outside path %q not to match root %q", outside, root)
	}
	if isManagedWorktreePath(missingWt, root) {
		t.Fatalf("expected path without wt %q not to match root %q", missingWt, root)
	}
}

func TestIsDaemonBinaryHandlesTruncatedKernelComm(t *testing.T) {
	cases := []struct {
		name string
		info lineageProcessInfo
		want bool
	}{
		{
			name: "darwin_16_char_comm_fallback",
			info: lineageProcessInfo{Name: "linger-computer-"},
			want: true,
		},
		{
			name: "linux_15_char_comm_fallback",
			info: lineageProcessInfo{Name: "linger-computer"},
			want: true,
		},
		{
			name: "full_exec_path_with_truncated_comm",
			info: lineageProcessInfo{ExecPath: "/usr/local/bin/linger-computer-daemon", Name: "linger-computer-"},
			want: true,
		},
		{
			name: "versioned_daemon_binary",
			info: lineageProcessInfo{ExecPath: "/opt/linger/linger-computer-daemon-darwin-arm64"},
			want: true,
		},
		{
			name: "spoofed_comm_rejected_when_exec_path_differs",
			info: lineageProcessInfo{ExecPath: "/bin/sleep", Name: "linger-computer"},
			want: false,
		},
		{
			name: "unrelated_binary",
			info: lineageProcessInfo{ExecPath: "/bin/sh", Name: "sh"},
			want: false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.info.isDaemonBinary(); got != tc.want {
				t.Fatalf("%+v.isDaemonBinary() = %v, want %v", tc.info, got, tc.want)
			}
		})
	}
}
