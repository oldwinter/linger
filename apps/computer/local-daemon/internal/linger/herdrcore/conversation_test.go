package herdrcore

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const fixtureSession = "1c53c11d-af66-4edb-9293-01f40dc8f341"

func sessionFixture(t *testing.T, name, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestConversationClaude(t *testing.T) {
	home := t.TempDir()
	cwd := filepath.VolumeName(home) + "/repo"
	dir := filepath.Join(home, ".claude", "projects", claudeProjectUnsafe.ReplaceAllString(cwd, "-"))
	sessionFixture(t, filepath.Join(dir, fixtureSession+".jsonl"), `{"type":"user","message":{"content":"Change a label"}}
{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"Checking"},{"type":"tool_use","id":"a","name":"Edit","input":{"file_path":"a.ts","old_string":"old","new_string":"new","other":"private"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a","content":[{"type":"text","text":"success"}]}]}}
{"type":"user","isMeta":true,"message":{"content":"private"}}
{"type":"assistant","isSidechain":true,"message":{"content":"private"}}
{"type":"assistant","message":`)
	sessionFixture(t, filepath.Join(dir, "other.jsonl"), `{"type":"user","message":{"content":"private"}}`)
	term := Terminal{Address: "t4", Cwd: cwd, Argv: []string{"sh", "-c", "claude --session-id " + fixtureSession}}
	got := ReadConversation(t.Context(), home, term)
	if got == nil || len(got.Entries) != 4 || got.Entries[2].Result != "success" || got.Entries[3].Text != "-old\n+new" {
		t.Fatalf("unexpected conversation %+v", got)
	}
	data, _ := json.Marshal(got)
	if strings.Contains(string(data), "private") {
		t.Fatal("non-display content escaped projection")
	}
	pid := uint32(101)
	term.PID = &pid
	term.Foreground = &Foreground{PID: 101, Name: "2.1.347", Cwd: cwd}
	if ReadConversation(t.Context(), home, term) == nil {
		t.Fatal("missed the native Claude executable launched under a version name")
	}
	term.Foreground.PID++
	if ReadConversation(t.Context(), home, term) != nil {
		t.Fatal("reused the launch command for a different foreground program")
	}
	term.Argv = []string{"claude"}
	term.Foreground = &Foreground{PID: 102, Name: "claude"}
	if ReadConversation(t.Context(), home, term) != nil {
		t.Fatal("guessed a file without session identity")
	}
	sessionFixture(t, filepath.Join(home, ".claude", "sessions", "102.json"), `{"pid":102,"cwd":"`+cwd+`","sessionId":"`+fixtureSession+`"}`)
	if ReadConversation(t.Context(), home, term) == nil {
		t.Fatal("missing PID-bound session")
	}
	term.Address = "remote/t4"
	if ReadConversation(t.Context(), home, term) != nil {
		t.Fatal("remote terminal read a local file")
	}
}

func TestConversationPi(t *testing.T) {
	home := t.TempDir()
	cwd, project := "/work/repo", "--work-repo--"
	if runtime.GOOS == "windows" {
		cwd, project = "C:/work/repo", "--C--work-repo--"
	}
	dir := filepath.Join(home, ".pi", "agent", "sessions", project)
	name := filepath.Join(dir, "2026-12-15_"+fixtureSession+".jsonl")
	sessionFixture(t, name, `{"type":"session","id":"`+fixtureSession+`"}
{"type":"message","message":{"role":"user","content":[{"type":"text","text":"read"}]}}
{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"r","name":"read","arguments":{"path":"package.json"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"r","content":[{"type":"text","text":"password=private"}]}}
{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}`)
	term := Terminal{Address: "t3", Cwd: cwd, Argv: []string{"pi", "--session-id", fixtureSession}}
	got := ReadConversation(t.Context(), home, term)
	if got == nil || len(got.Entries) != 3 || got.Entries[1].Text != "package.json" || got.Entries[1].Result == "" || strings.Contains(got.Entries[1].Result, "private") {
		t.Fatalf("pi timeline %+v", got)
	}
	term.Cwd = filepath.VolumeName(home) + "/alias"
	term.Foreground = &Foreground{Name: "node", Cwd: cwd}
	term.Argv = []string{"sh", "-c", "pi --session-id " + fixtureSession}
	term.Status = &Status{App: "pi"}
	if ReadConversation(t.Context(), home, term) == nil {
		t.Fatal("missed the project directory resolved by the running assistant")
	}
	sessionFixture(t, filepath.Join(dir, "other_"+fixtureSession+".jsonl"), "{}")
	if ReadConversation(t.Context(), home, term) != nil {
		t.Fatal("ambiguous session match")
	}
	term.Argv = []string{"pi", "--session", "../../outside"}
	if ReadConversation(t.Context(), home, term) != nil {
		t.Fatal("accepted arbitrary file input")
	}
}

func TestConversationCodex(t *testing.T) {
	data := `{"type":"session_meta","payload":{"base_instructions":"private"}}
{"type":"event_msg","payload":{"type":"user_message","message":"Update it"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"private"}]}}
{"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"ls\"}","call_id":"cmd"}}
{"type":"response_item","payload":{"type":"function_call_output","call_id":"cmd","output":"a.ts"}}
{"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","call_id":"p","input":"*** Begin Patch\n+foo"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Ready"}]}}`
	got := projectConversation(t.Context(), "codex", []byte(data), 0)
	if got == nil || len(got.Entries) != 5 || got.Entries[1].Text != "ls" || got.Entries[1].Result != "a.ts" || got.Entries[3].Kind != "diff" || got.Entries[4].Text != "Ready" {
		t.Fatalf("codex timeline %+v", got)
	}
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		return
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(home, ".codex", "sessions", "2026", "12", "15", "rollout-a.jsonl")
	sessionFixture(t, file, data)
	term := Terminal{Address: "t1", Cwd: "/repo", Foreground: &Foreground{PID: int32(os.Getpid()), Name: "codex"}}
	if ReadConversation(t.Context(), home, term) != nil {
		t.Fatal("matched a closed file")
	}
	f, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if got := ReadConversation(t.Context(), home, term); got == nil || len(got.Entries) != 5 {
		t.Fatal("open rollout not found")
	}
}

func TestConversationBoundedTail(t *testing.T) {
	home := t.TempDir()
	cwd := filepath.VolumeName(home) + "/repo"
	file := filepath.Join(home, ".claude", "projects", claudeProjectUnsafe.ReplaceAllString(cwd, "-"), fixtureSession+".jsonl")
	line := `{"type":"user","message":{"content":"ok"}}` + "\n"
	sessionFixture(t, file, strings.Repeat("x", conversationTail)+"\n"+strings.Repeat(line, 81))
	term := Terminal{Address: "t4", Cwd: cwd, Argv: []string{"claude", "--session-id", fixtureSession}}
	got := ReadConversation(t.Context(), home, term)
	if got == nil || len(got.Entries) != 80 || got.Entries[0].ID == got.Entries[1].ID {
		t.Fatalf("tail %+v", got)
	}
	if runtime.GOOS != "windows" {
		if err := os.Rename(file, file+".old"); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(file+".old", file); err != nil {
			t.Fatal(err)
		}
		if ReadConversation(t.Context(), home, term) != nil {
			t.Fatal("followed symlink")
		}
	}
}

func TestConversationEditCards(t *testing.T) {
	for _, tc := range []struct {
		agent, record, want string
	}{
		{"pi", `{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"e","name":"edit","arguments":{"path":"a.ts","edits":[{"oldText":"a\nb","newText":"c"},null,{"oldText":"d","newText":"e\nf"}]}}]}}`, "-a\n-b\n+c\n-d\n+e\n+f"},
		{"pi", `{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"e","name":"edit","arguments":{"path":"a.ts","oldText":"a","newText":"b"}}]}}`, "-a\n+b"},
		{"claude", `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"e","name":"MultiEdit","input":{"file_path":"a.ts","edits":[{"old_string":"foo","new_string":"bar"},{"old_string":"baz","new_string":""}]}}]}}`, "-foo\n+bar\n-baz\n+"},
	} {
		got := projectConversation(t.Context(), tc.agent, []byte(tc.record), 0)
		if got == nil || len(got.Entries) != 2 || got.Entries[0].Kind != "tool" || got.Entries[1].Kind != "diff" ||
			got.Entries[1].Name != "a.ts" || got.Entries[1].Text != tc.want || got.Entries[1].Truncated {
			t.Fatalf("%s edit: %+v, want %q", tc.agent, got, tc.want)
		}
	}
}

func TestConversationSlidingWindowIDs(t *testing.T) {
	home := t.TempDir()
	cwd := filepath.VolumeName(home) + "/repo"
	file := filepath.Join(home, ".claude", "projects", claudeProjectUnsafe.ReplaceAllString(cwd, "-"), fixtureSession+".jsonl")
	term := Terminal{Address: "t4", Cwd: cwd, Argv: []string{"claude", "--session-id", fixtureSession}}
	prefix := "outside\n"
	first := `{"type":"user","message":{"content":"edge"}}` + "\r\n"
	tool := `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"e","name":"Edit","input":{"old_string":"a","new_string":"b"}}]}}` + "\r\n"
	filler := strings.Repeat("x", conversationTail-len(first)-len(tool)-1) + "\n"
	sessionFixture(t, file, prefix+first+filler+tool)
	before := ReadConversation(t.Context(), home, term)
	if before == nil || len(before.Entries) != 3 || before.Entries[0].Text != "edge" {
		t.Fatalf("dropped complete record at window boundary: %+v", before)
	}
	f, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"e","content":"done"}]}}` + "\n")
	if closeErr := f.Close(); err != nil || closeErr != nil {
		t.Fatalf("append: %v, close: %v", err, closeErr)
	}
	after := ReadConversation(t.Context(), home, term)
	if after == nil || len(after.Entries) != 2 || after.Entries[0].Result != "done" ||
		before.Entries[1].ID != after.Entries[0].ID || before.Entries[2].ID != after.Entries[1].ID ||
		after.Entries[0].ID == after.Entries[1].ID {
		t.Fatalf("overlapping tool or diff changed identity: before %+v, after %+v", before, after)
	}
}

func TestConversationPatchFilesAndTruncation(t *testing.T) {
	data := `{"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","call_id":"a","input":"*** Begin Patch\n*** Update File: a.ts\n-old\n+new\n*** Add File: b.ts\n+hello"}}
{"type":"response_item","payload":{"type":"function_call","name":"apply_patch","call_id":"b","arguments":"{\"input\":\"*** Begin Patch\\n*** Delete File: c.ts\"}"}}`
	got := projectConversation(t.Context(), "codex", []byte(data), 0)
	if got == nil || len(got.Entries) != 4 || got.Entries[0].Text != "a.ts, b.ts" || got.Entries[1].Name != "a.ts, b.ts" ||
		got.Entries[3].Name != "c.ts" || got.Entries[3].Kind != "diff" || !strings.Contains(got.Entries[3].Text, "Delete File") {
		t.Fatalf("patch projection: %+v", got)
	}
	long := strings.Repeat("x", maxTailBytes+1) + "\nvisible"
	timeline := timeline{calls: make(map[string]int)}
	timeline.tool("p", "apply_patch", transcriptObject{"patch": long})
	timeline.result("p", long)
	timeline.add("assistant", long, "")
	timeline.add("code", long, "")
	for _, entry := range timeline.items {
		if !entry.Truncated || firstNonEmpty(entry.Result, entry.Text) != "visible" {
			t.Fatalf("missing tail marker on %s", entry.Kind)
		}
	}
}

func TestConversationLsofPaths(t *testing.T) {
	got := lsofPaths("p123\x00\nf5\x00n/tmp/a b/rollout-1.jsonl\x00\nf6\x00npipe\x00\nf7\x00n/tmp/c\x00\n")
	if len(got) != 2 || got[0] != "/tmp/a b/rollout-1.jsonl" || got[1] != "/tmp/c" {
		t.Fatalf("unexpected paths: %q", got)
	}
}
