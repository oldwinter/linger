package native

import (
	"path/filepath"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestResidentShapeEnvDropsTempAndGoTmpDir(t *testing.T) {
	t.Parallel()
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

func TestResidentShapeEnvRetainsRotatingGitGatewayCredentials(t *testing.T) {
	t.Parallel()
	input := []string{
		"PATH=/usr/bin",
		"GITHUB_API_URL=http://127.0.0.1:1234/api",
		"GIT_CONFIG_COUNT=5",
		"GIT_CONFIG_KEY_0=http.http://127.0.0.1:1234/git/.extraHeader",
		"GIT_CONFIG_VALUE_0=Authorization: Bearer lx_gitcap_rotating",
		"GH_TOKEN=lx_gitcap_rotating",
	}
	for _, fn := range []func([]string) []string{claudeShapeEnv, antigravityShapeEnv, piShapeEnv} {
		got := fn(input)
		if len(got) != len(input) {
			t.Fatalf("resident shape dropped rotating gateway env: %v", got)
		}
	}
}

func TestResidentGatewayShapeChangesAcrossCapabilityLeaseRotation(t *testing.T) {
	t.Parallel()
	base := map[string]string{"PATH": "/usr/bin", "GITHUB_API_URL": "http://127.0.0.1:1234/api"}
	withToken := func(token string) map[string]string {
		env := map[string]string{}
		for key, value := range base {
			env[key] = value
		}
		env["GIT_CONFIG_COUNT"] = "1"
		env["GIT_CONFIG_KEY_0"] = "http.http://127.0.0.1:1234/git/.extraHeader"
		env["GIT_CONFIG_VALUE_0"] = "Authorization: Bearer " + token
		return env
	}
	if codexEnvDigest(withToken("lx_gitcap_tok1")) == codexEnvDigest(withToken("lx_gitcap_tok2")) {
		t.Fatal("resident digest ignored capability rotation")
	}
	if codexEnvDigest(base) == codexEnvDigest(withToken("lx_gitcap_tok2")) {
		t.Fatal("gateway-enabled turn could adopt a resident without gateway config")
	}
}

func TestP0ClaudeResidentIgnoresTransientClaudeCodeTmpDir(t *testing.T) {
	t.Parallel()
	tempBase := t.TempDir()
	opTempA := filepath.Join(tempBase, localworkspace.TaskTempDirPrefix+"a")
	opTempB := filepath.Join(tempBase, localworkspace.TaskTempDirPrefix+"b")

	envA := []string{"PATH=/usr/bin", "CLAUDE_CODE_TMPDIR=" + opTempA, "claude_code_tmpdir=" + opTempA}
	envB := []string{"PATH=/usr/bin", "CLAUDE_CODE_TMPDIR=" + opTempB}
	if !slices.Equal(claudeShapeEnv(envA), claudeShapeEnv(envB)) {
		t.Fatalf("claudeShapeEnv differed across transient CLAUDE_CODE_TMPDIR: %v vs %v", claudeShapeEnv(envA), claudeShapeEnv(envB))
	}

	ws := filepath.Join(tempBase, "ws")
	fpA := residentSandboxFingerprint(Profile{
		TempBase: tempBase,
		Env:      map[string]string{"CLAUDE_CODE_TMPDIR": opTempA},
		SandboxPolicy: &sandbox.Policy{
			WritablePaths: []string{ws, opTempA},
		},
	})
	fpB := residentSandboxFingerprint(Profile{
		TempBase: tempBase,
		Env:      map[string]string{"CLAUDE_CODE_TMPDIR": opTempB},
		SandboxPolicy: &sandbox.Policy{
			WritablePaths: []string{ws, opTempB},
		},
	})
	if fpA == "" || fpA != fpB {
		t.Fatalf("residentSandboxFingerprint drifted across transient CLAUDE_CODE_TMPDIR: %q vs %q", fpA, fpB)
	}
}

func TestCodexEnvDigestIgnoresLineageEnvVars(t *testing.T) {
	t.Parallel()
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

func TestP0ResidentsIgnoreTransientTmpPrefix(t *testing.T) {
	t.Parallel()
	tempBase := t.TempDir()
	opTempA := filepath.Join(tempBase, localworkspace.TaskTempDirPrefix+"a")
	opTempB := filepath.Join(tempBase, localworkspace.TaskTempDirPrefix+"b")
	prefixA := filepath.Join(opTempA, "zsh")
	prefixB := filepath.Join(opTempB, "zsh")

	envA := []string{"PATH=/usr/bin", "TMPDIR=" + opTempA, "TMPPREFIX=" + prefixA, "tmpprefix=" + prefixA}
	envB := []string{"PATH=/usr/bin", "TMPDIR=" + opTempB, "TMPPREFIX=" + prefixB}

	for _, tc := range []struct {
		name string
		fn   func([]string) []string
	}{
		{name: "claude", fn: claudeShapeEnv},
		{name: "antigravity", fn: antigravityShapeEnv},
		{name: "pi", fn: piShapeEnv},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if !slices.Equal(tc.fn(envA), tc.fn(envB)) {
				t.Fatalf("%s shape env drifted across transient TMPPREFIX: %v vs %v", tc.name, tc.fn(envA), tc.fn(envB))
			}
		})
	}

	codexA := map[string]string{"PATH": "/usr/bin", "TMPDIR": opTempA, "TMPPREFIX": prefixA, "tmpprefix": prefixA}
	codexB := map[string]string{"PATH": "/usr/bin", "TMPDIR": opTempB, "TMPPREFIX": prefixB}
	if codexEnvDigest(codexA) != codexEnvDigest(codexB) {
		t.Fatalf("codexEnvDigest drifted across transient TMPPREFIX")
	}
}
