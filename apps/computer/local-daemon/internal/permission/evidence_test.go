package permission

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScriptEvidenceAttachesTheScriptACommandRuns(t *testing.T) {
	workspace := t.TempDir()
	if err := os.WriteFile(filepath.Join(workspace, "send.py"), []byte("import smtplib\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	evidence := ScriptEvidence("python3 -u send.py --to boss", workspace)
	if evidence == nil || evidence.Script == nil || evidence.Script.Path != "send.py" || evidence.Script.Body != "import smtplib\n" ||
		len(evidence.Script.SHA256) != 64 || len(evidence.Missing) != 0 {
		t.Fatalf("evidence = %+v", evidence)
	}
	if evidence := ScriptEvidence(fmt.Sprintf(`python3 "%s"`, filepath.Join(workspace, "send.py")), workspace); evidence == nil || evidence.Script == nil {
		t.Fatalf("absolute path inside the workspace: %+v", evidence)
	}
	for _, command := range []string{"/opt/homebrew/opt/python@3.12/bin/python3 send.py", "$VENV/bin/python3 send.py"} {
		if evidence := ScriptEvidence(command, workspace); evidence == nil || evidence.Script == nil {
			t.Errorf("%s: %+v", command, evidence)
		}
	}
}

func TestScriptEvidenceHandlesPathsWithSpaces(t *testing.T) {
	base := t.TempDir()
	workspace := filepath.Join(base, "Application Support", "linger workspace")
	subDir := filepath.Join(workspace, "sub dir")
	outside := filepath.Join(base, "outside space")
	for _, dir := range []string{subDir, outside} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	scriptPath := filepath.Join(workspace, "send.py")
	if err := os.WriteFile(scriptPath, []byte("import smtplib\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	subScript := filepath.Join(subDir, "nested.py")
	if err := os.WriteFile(subScript, []byte("print('nested')\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideScript := filepath.Join(outside, "secret.py")
	if err := os.WriteFile(outsideScript, []byte("print('secret')\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name     string
		command  string
		wantBody string
	}{
		{name: "double-quoted absolute path", command: fmt.Sprintf(`python3 "%s"`, scriptPath), wantBody: "import smtplib\n"},
		{name: "single-quoted absolute path", command: fmt.Sprintf("python3 '%s'", scriptPath), wantBody: "import smtplib\n"},
		{name: "double-quoted relative path with space", command: `python3 -u "sub dir/nested.py" --dry-run`, wantBody: "print('nested')\n"},
	} {
		evidence := ScriptEvidence(tc.command, workspace)
		if evidence == nil || evidence.Script == nil || evidence.Script.Body != tc.wantBody || len(evidence.Missing) != 0 {
			t.Fatalf("%s: got %+v", tc.name, evidence)
		}
	}

	outsideEvidence := ScriptEvidence(fmt.Sprintf(`python3 "%s"`, outsideScript), workspace)
	if outsideEvidence == nil || outsideEvidence.Script != nil || len(outsideEvidence.Missing) != 1 || !strings.Contains(outsideEvidence.Missing[0], outsideScript) {
		t.Fatalf("outside quoted path with space: got %+v", outsideEvidence)
	}

	if evidence := ScriptEvidence(fmt.Sprintf(`python3 "%s`, scriptPath), workspace); evidence != nil {
		t.Fatalf("unterminated quote attached %+v", evidence)
	}
}

func TestScriptEvidenceReportsWhatItCouldNotRead(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.py"), []byte("print(1)\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := createTestDirectoryLink(outside, filepath.Join(workspace, "linked")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "long.py"), []byte(strings.Repeat("x", maxScriptBytes+10)), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{"python3 missing.py", "python3 ../secret.py", fmt.Sprintf(`python3 "%s"`, filepath.Join(outside, "secret.py")), "python3 " + filepath.Join("linked", "secret.py")} {
		if evidence := ScriptEvidence(command, workspace); evidence == nil || evidence.Script != nil || len(evidence.Missing) != 1 {
			t.Errorf("%s: %+v", command, evidence)
		}
	}
	long := ScriptEvidence("python3 long.py", workspace)
	if long == nil || long.Script == nil || len(long.Script.Body) != maxScriptBytes || len(long.Missing) != 1 {
		t.Fatalf("long script: %+v", long)
	}
	for _, command := range []string{"git push", "python3", "python3 -c 'print(1)'", "node -e 1"} {
		if evidence := ScriptEvidence(command, workspace); evidence != nil {
			t.Errorf("%s attached %+v", command, evidence)
		}
	}
}

func TestTrimKeepsTheNewestHistoryInOrder(t *testing.T) {
	var entries []TranscriptEntry
	for index := 0; index < maxTranscriptEntries+5; index++ {
		entries = append(entries, TranscriptEntry{Kind: "tool_result", Text: string(rune('a' + index%26))})
	}
	entries = append(entries, TranscriptEntry{Kind: "assistant", Text: strings.Repeat("€", maxAssistantRunes+1)})
	trimmed := Trim(entries)
	if len(trimmed) != maxTranscriptEntries {
		t.Fatalf("kept %d entries", len(trimmed))
	}
	last := trimmed[len(trimmed)-1]
	if last.Kind != "assistant" || !last.Truncated || len([]rune(last.Text)) != maxAssistantRunes {
		t.Fatalf("newest entry: %+v", last)
	}
	if trimmed[0] != entries[len(entries)-maxTranscriptEntries] {
		t.Fatalf("oldest kept entry: %+v", trimmed[0])
	}
	huge := []TranscriptEntry{{Kind: "assistant", Text: "old"}}
	for index := 0; index < 10; index++ {
		huge = append(huge, TranscriptEntry{Kind: "assistant", Text: strings.Repeat("x", maxAssistantRunes)})
	}
	if trimmed := Trim(huge); len(trimmed) != maxTranscriptTotalRune/maxAssistantRunes || trimmed[0].Text == "old" {
		t.Fatalf("total budget kept %d entries", len(trimmed))
	}
}
