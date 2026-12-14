package native

import (
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestResidentShapeEnvDropsTempAndGoTmpDir(t *testing.T) {
	input := []string{
		"PATH=/usr/bin",
		"TMPDIR=/tmp/op-1",
		"TMP=/tmp/op-1",
		"TEMP=/tmp/op-1",
		"GOTMPDIR=/tmp/op-1",
		"gotmpdir=/tmp/op-1",
		process.EnvManaged + "=1",
		process.EnvDaemonInstance + "=daemon-1-abc",
		process.EnvDaemonPID + "=1234",
		process.EnvOperationID + "=op-1",
		process.EnvAgentID + "=agent-1",
		process.EnvWorkitemID + "=workitem_1",
		"HOME=/Users/dev",
	}
	want := []string{"PATH=/usr/bin", "HOME=/Users/dev"}

	cases := []struct {
		name string
		fn   func([]string) []string
	}{
		{name: "claude", fn: claudeShapeEnv},
		{name: "antigravity", fn: antigravityShapeEnv},
		{name: "pi", fn: piShapeEnv},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.fn(input); !slices.Equal(got, want) {
				t.Fatalf("%s shape env = %v, want %v", tc.name, got, want)
			}
		})
	}
}

func TestCodexEnvDigestIgnoresLineageEnvVars(t *testing.T) {
	base := map[string]string{
		"PATH": "/usr/bin",
		"HOME": "/Users/dev",
	}
	withOp1 := process.InjectLineageEnv(base, process.LineageTags{
		DaemonInstance: "daemon-1-aaa",
		DaemonPID:      101,
		OperationID:    "op-1",
		AgentID:        "agent-1",
		WorkitemID:     "workitem_1",
	})
	withOp2 := process.InjectLineageEnv(base, process.LineageTags{
		DaemonInstance: "daemon-1-aaa",
		DaemonPID:      101,
		OperationID:    "op-2",
		AgentID:        "agent-1",
		WorkitemID:     "workitem_2",
	})
	if codexEnvDigest(withOp1) != codexEnvDigest(withOp2) {
		t.Fatalf("expected codexEnvDigest to ignore per-operation lineage vars")
	}
}
