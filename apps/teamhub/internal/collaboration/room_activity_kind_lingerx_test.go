package collaboration

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestClassifyToolActivityKind(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		tool     string
		kind     string
		command  string
		expected httpapi.RoomRunningActivityKind
	}{
		// Dedicated Python tools
		{name: "dedicated python tool", tool: "python", kind: "tool", expected: httpapi.RoomRunningActivityKindPython},
		{name: "run_python tool", tool: "run_python", kind: "tool", expected: httpapi.RoomRunningActivityKindPython},
		{name: "code_interpreter tool", tool: "code_interpreter", kind: "tool", expected: httpapi.RoomRunningActivityKindPython},
		{name: "jupyter tool", tool: "jupyter", kind: "tool", expected: httpapi.RoomRunningActivityKindPython},
		{name: "mcp prefixed python_exec", tool: "mcp__sandbox__python_exec", kind: "tool", expected: httpapi.RoomRunningActivityKindPython},

		// Direct Python invocations in shell tools
		{name: "bash python3", tool: "Bash", kind: "command", command: "python3 analyze.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "exec_command python3.11", tool: "exec_command", kind: "command", command: "/usr/local/bin/python3.11 -m json.tool", expected: httpapi.RoomRunningActivityKindPython},
		{name: "usr bin env python3", tool: "bash", kind: "command", command: "/usr/bin/env python3 main.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "usr bin env -S quoted python3", tool: "bash", kind: "command", command: `/usr/bin/env -S "python3 -u script.py"`, expected: httpapi.RoomRunningActivityKindPython},
		{name: "env -S quoted env prefix uv run", tool: "bash", kind: "command", command: `env -S "FOO=1 uv run analyze.py"`, expected: httpapi.RoomRunningActivityKindPython},
		{name: "env --split-string quoted python3", tool: "bash", kind: "command", command: `env --split-string="python3 app.py"`, expected: httpapi.RoomRunningActivityKindPython},
		{name: "env -S unquoted uv run script", tool: "bash", kind: "command", command: "env -S uv run script.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "env assignment prefix", tool: "Bash", kind: "command", command: "PYTHONPATH=src FOO=1 python3 train.py --epochs 3", expected: httpapi.RoomRunningActivityKindPython},
		{name: "chained cd and python", tool: "Bash", kind: "command", command: "cd app && python3 main.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "piped into python3", tool: "Bash", kind: "command", command: "cat data.json | python3 -c 'import sys, json; print(len(sys.stdin.read()))'", expected: httpapi.RoomRunningActivityKindPython},
		{name: "uv run python", tool: "run_command", kind: "command", command: "uv run python -m pytest", expected: httpapi.RoomRunningActivityKindPython},
		{name: "uv run script.py with deps", tool: "Bash", kind: "command", command: "uv run --with pandas --with matplotlib scripts/plot.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "poetry run python", tool: "Bash", kind: "command", command: "poetry run python manage.py check", expected: httpapi.RoomRunningActivityKindPython},
		{name: "pipenv run python", tool: "Bash", kind: "command", command: "pipenv run python app.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "conda run named env python", tool: "Bash", kind: "command", command: "conda run -n ml-env python eval.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "pytest direct", tool: "Bash", kind: "command", command: "pytest -q tests/unit", expected: httpapi.RoomRunningActivityKindPython},
		{name: "ipython direct", tool: "Bash", kind: "command", command: "ipython -c '2+2'", expected: httpapi.RoomRunningActivityKindPython},
		{name: "pypy3 direct", tool: "Bash", kind: "command", command: "pypy3 bench.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "direct executable py script", tool: "Bash", kind: "command", command: "./scripts/report.py --csv", expected: httpapi.RoomRunningActivityKindPython},
		{name: "wrapped bash -lc python", tool: "exec_command", kind: "command", command: `bash -lc "cd /tmp && python3 run.py"`, expected: httpapi.RoomRunningActivityKindPython},
		{name: "timeout wrapper python", tool: "Bash", kind: "command", command: "timeout 30 python3 worker.py", expected: httpapi.RoomRunningActivityKindPython},

		// False positive guards: MUST stay shell!
		{name: "echo python stays shell", tool: "Bash", kind: "command", command: `echo "python3 main.py"`, expected: httpapi.RoomRunningActivityKindShell},
		{name: "grep python stays shell", tool: "Bash", kind: "command", command: "grep -rn python README.md", expected: httpapi.RoomRunningActivityKindShell},
		{name: "git commit python fix stays shell", tool: "Bash", kind: "command", command: `git commit -m "python fix for parser.py"`, expected: httpapi.RoomRunningActivityKindShell},
		{name: "ls python_docs stays shell", tool: "Bash", kind: "command", command: "ls -la python_docs", expected: httpapi.RoomRunningActivityKindShell},
		{name: "cat notes.txt stays shell", tool: "Bash", kind: "read", command: "cat notes.txt", expected: httpapi.RoomRunningActivityKindShell},
		{name: "cat script.py stays shell", tool: "Bash", kind: "read", command: "cat script.py", expected: httpapi.RoomRunningActivityKindShell},
		{name: "rm script.py stays shell", tool: "Bash", kind: "command", command: "rm -f tmp/test.py", expected: httpapi.RoomRunningActivityKindShell},
		{name: "normal shell command", tool: "Bash", kind: "command", command: "pnpm test && ls -la", expected: httpapi.RoomRunningActivityKindShell},
		{name: "env -S quoted echo python3 stays shell", tool: "Bash", kind: "command", command: `env -S "echo python3"`, expected: httpapi.RoomRunningActivityKindShell},
		{name: "unquoted shell comment with python stays shell", tool: "Bash", kind: "command", command: "ls -la # python3 script.py", expected: httpapi.RoomRunningActivityKindShell},
		{name: "unquoted shell comment with semicolon python stays shell", tool: "Bash", kind: "command", command: "ls -la # ; python3 script.py", expected: httpapi.RoomRunningActivityKindShell},
		{name: "unquoted shell comment with chain python stays shell", tool: "Bash", kind: "command", command: "ls -la # && python3 script.py", expected: httpapi.RoomRunningActivityKindShell},
		{name: "multiline comment followed by real python runs python", tool: "Bash", kind: "command", command: "ls -la # comment\npython3 real.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "quoted hash does not strip following python", tool: "Bash", kind: "command", command: `echo "hello # world" && python3 real.py`, expected: httpapi.RoomRunningActivityKindPython},
		{name: "mid-word hash does not strip following python", tool: "Bash", kind: "command", command: "echo foo#bar && python3 real.py", expected: httpapi.RoomRunningActivityKindPython},
		{name: "empty command on shell tool", tool: "Bash", kind: "command", command: "", expected: httpapi.RoomRunningActivityKindShell},

		// Non-shell / non-python tools -> empty (generic thinking ring)
		{name: "native Read tool", tool: "Read", kind: "read", expected: ""},
		{name: "native Edit tool", tool: "Edit", kind: "file_change", expected: ""},
		{name: "native WebSearch tool", tool: "WebSearch", kind: "search", expected: ""},
		{name: "empty tool", tool: "", kind: "", expected: ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ClassifyToolActivityKind(tc.tool, tc.kind, tc.command)
			if got != tc.expected {
				t.Fatalf("ClassifyToolActivityKind(%q, %q, %q) = %q, want %q", tc.tool, tc.kind, tc.command, got, tc.expected)
			}
		})
	}
}

func TestClassifyPresentationEventActivityKindAndPrivacy(t *testing.T) {
	t.Parallel()

	// Malformed / non-activity / phase events must safely return empty.
	for _, raw := range []string{
		"",
		"not-json",
		`{"type":"status.changed","status":"thinking"}`,
		`{"type":"activity.started","activity_id":"phase-1","kind":"tool","title":"compose_command"}`,
		`{"type":"activity.started","activity_id":"r1","kind":"response","title":"responding"}`,
	} {
		if got := ClassifyPresentationEventActivityKind(json.RawMessage(raw)); got != "" {
			t.Fatalf("payload %s => %q, want empty", raw, got)
		}
	}

	secretCmdPayload := json.RawMessage(`{"type":"activity.started","activity_id":"act-1","kind":"command","title":"Bash","content":[{"format":"json","label":"Input","content":"{\"command\":\"curl -H 'Authorization: Bearer super-secret-token' https://internal.example\"}"}]}`)
	pythonCmdPayload := json.RawMessage(`{"type":"activity.started","activity_id":"act-2","kind":"command","title":"Bash","content":[{"format":"json","label":"Input","content":"{\"command\":\"API_KEY=secret123 uv run --with pandas analyze.py\"}"}]}`)
	t1 := pgtype.Timestamptz{Time: time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC), Valid: true}
	t2 := pgtype.Timestamptz{Time: time.Date(2026, 12, 27, 10, 0, 5, 0, time.UTC), Valid: true}

	got := DeriveRunningRoomActivities([]store.ListRunningRoomOpenActivitiesForTenantAccountRow{
		{RoomID: "room_shell", RunID: "run_1", EventOrdinal: 4, CreatedAt: t1, Payload: secretCmdPayload},
		{RoomID: "room_py", RunID: "run_2", EventOrdinal: 9, CreatedAt: t2, Payload: pythonCmdPayload},
		{RoomID: "room_unauthorized", RunID: "run_3", EventOrdinal: 10, CreatedAt: t2, Payload: pythonCmdPayload},
	}, []string{"room_shell", "room_py"})

	if len(got) != 2 {
		t.Fatalf("DeriveRunningRoomActivities = %+v, want 2 entries (room_shell, room_py)", got)
	}
	if got["room_shell"] != httpapi.RoomRunningActivityKindShell {
		t.Fatalf("room_shell = %q, want shell", got["room_shell"])
	}
	if got["room_py"] != httpapi.RoomRunningActivityKindPython {
		t.Fatalf("room_py = %+v, want python", got)
	}
	if _, leaked := got["room_unauthorized"]; leaked {
		t.Fatalf("unauthorized room leaked into map: %+v", got)
	}

	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal derived map: %v", err)
	}
	for _, secret := range []string{"super-secret-token", "API_KEY", "secret123", "analyze.py", "curl"} {
		if stringContains(string(encoded), secret) {
			t.Fatalf("raw command fragment %q leaked into room-activity JSON: %s", secret, encoded)
		}
	}
}

func TestDeriveRunningRoomActivitiesCrossRunRankingByCreatedAtAndTieBreakers(t *testing.T) {
	t.Parallel()

	shellPayload := json.RawMessage(`{"type":"activity.started","activity_id":"a1","kind":"command","title":"Bash","content":[{"format":"code","label":"Command","content":"pnpm test"}]}`)
	pythonPayload := json.RawMessage(`{"type":"activity.started","activity_id":"a2","kind":"command","title":"Bash","content":[{"format":"code","label":"Command","content":"python3 analyze.py"}]}`)

	older := pgtype.Timestamptz{Time: time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC), Valid: true}
	newer := pgtype.Timestamptz{Time: time.Date(2026, 12, 27, 10, 0, 5, 0, time.UTC), Valid: true}

	// Run A is older with higher local ordinal (99); Run B is newer with lower local ordinal (2).
	// Newer started.created_at MUST win regardless of row order.
	rowsAB := []store.ListRunningRoomOpenActivitiesForTenantAccountRow{
		{RoomID: "room_1", RunID: "run_old_high_ord", EventOrdinal: 99, CreatedAt: older, Payload: shellPayload},
		{RoomID: "room_1", RunID: "run_new_low_ord", EventOrdinal: 2, CreatedAt: newer, Payload: pythonPayload},
	}
	rowsBA := []store.ListRunningRoomOpenActivitiesForTenantAccountRow{rowsAB[1], rowsAB[0]}
	for _, rows := range [][]store.ListRunningRoomOpenActivitiesForTenantAccountRow{rowsAB, rowsBA} {
		got := DeriveRunningRoomActivities(rows, []string{"room_1"})
		if got["room_1"] != httpapi.RoomRunningActivityKindPython {
			t.Fatalf("cross-run created_at ranking got %q, want python", got["room_1"])
		}
	}

	// Equal created_at across distinct runs uses deterministic (run_id, event_ordinal) tie-breaker.
	tieAB := []store.ListRunningRoomOpenActivitiesForTenantAccountRow{
		{RoomID: "room_1", RunID: "run_a", EventOrdinal: 99, CreatedAt: newer, Payload: shellPayload},
		{RoomID: "room_1", RunID: "run_b", EventOrdinal: 1, CreatedAt: newer, Payload: pythonPayload},
	}
	tieBA := []store.ListRunningRoomOpenActivitiesForTenantAccountRow{tieAB[1], tieAB[0]}
	for _, rows := range [][]store.ListRunningRoomOpenActivitiesForTenantAccountRow{tieAB, tieBA} {
		got := DeriveRunningRoomActivities(rows, []string{"room_1"})
		if got["room_1"] != httpapi.RoomRunningActivityKindPython {
			t.Fatalf("cross-run tie-breaker got %q, want python (run_b > run_a)", got["room_1"])
		}
	}
}

func TestClassifyArgvBoundariesPreserved(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		argv     []string
		expected httpapi.RoomRunningActivityKind
	}{
		{name: "echo with && python literal stays shell", argv: []string{"echo", "foo && python3 x.py"}, expected: httpapi.RoomRunningActivityKindShell},
		{name: "git commit message with ; python stays shell", argv: []string{"git", "commit", "-m", "fix; python3"}, expected: httpapi.RoomRunningActivityKindShell},
		{name: "grep pattern with pipe python stays shell", argv: []string{"grep", "a | python3 b.py", "file.txt"}, expected: httpapi.RoomRunningActivityKindShell},
		{name: "env wrapper with python3 argv", argv: []string{"env", "FOO=1", "python3", "a.py"}, expected: httpapi.RoomRunningActivityKindPython},
		{name: "env -S python3 argv", argv: []string{"env", "-S", "python3 -u a.py"}, expected: httpapi.RoomRunningActivityKindPython},
		{name: "env -S echo python3 stays shell", argv: []string{"env", "-S", "echo python3"}, expected: httpapi.RoomRunningActivityKindShell},
		{name: "bash -lc nested python", argv: []string{"bash", "-lc", "cd /tmp && python3 a.py"}, expected: httpapi.RoomRunningActivityKindPython},
		{name: "uv run script.py argv", argv: []string{"uv", "run", "--with", "pandas", "script.py"}, expected: httpapi.RoomRunningActivityKindPython},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := ClassifyCommandArgv(tc.argv); got != tc.expected {
				t.Fatalf("ClassifyCommandArgv(%q) = %q, want %q", tc.argv, got, tc.expected)
			}
			// Verify the same argv inside a JSON presentation activity payload preserves boundaries too.
			cmdJSON, err := json.Marshal(map[string]any{"command": tc.argv})
			if err != nil {
				t.Fatal(err)
			}
			payload, err := json.Marshal(map[string]any{
				"type":        "activity.started",
				"activity_id": "act-argv",
				"kind":        "command",
				"title":       "exec_command",
				"content": []map[string]string{
					{"format": "json", "label": "Input", "content": string(cmdJSON)},
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			if got := ClassifyPresentationEventActivityKind(payload); got != tc.expected {
				t.Fatalf("ClassifyPresentationEventActivityKind(argv=%q) = %q, want %q", tc.argv, got, tc.expected)
			}
		})
	}
}

func TestClassifyPresentationEventContentBlocks(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		payload  string
		expected httpapi.RoomRunningActivityKind
	}{
		{
			name:     "code format with Command label",
			payload:  `{"type":"activity.started","activity_id":"act-1","kind":"command","title":"run_command","content":[{"format":"code","label":"Command","content":"python3 analyze.py"}]}`,
			expected: httpapi.RoomRunningActivityKindPython,
		},
		{
			name:     "code format with empty label",
			payload:  `{"type":"activity.started","activity_id":"act-2","kind":"command","title":"run_command","content":[{"format":"code","content":"uv run forecast.py"}]}`,
			expected: httpapi.RoomRunningActivityKindPython,
		},
		{
			name:     "code format with Input label",
			payload:  `{"type":"activity.started","activity_id":"act-3","kind":"command","title":"Bash","content":[{"format":"code","label":"Input","content":"pytest -q"}]}`,
			expected: httpapi.RoomRunningActivityKindPython,
		},
		{
			name:     "text format with Command label",
			payload:  `{"type":"activity.started","activity_id":"act-4","kind":"command","title":"Bash","content":[{"format":"text","label":"Command","content":"python3 worker.py"}]}`,
			expected: httpapi.RoomRunningActivityKindPython,
		},
		{
			name:     "json Output block ignored so command stays shell",
			payload:  `{"type":"activity.started","activity_id":"act-5","kind":"command","title":"Bash","content":[{"format":"json","label":"Output","content":"{\"command\":\"python3 should_ignore.py\"}"}]}`,
			expected: httpapi.RoomRunningActivityKindShell,
		},
		{
			name:     "json Result block skipped in favor of code Command block",
			payload:  `{"type":"activity.started","activity_id":"act-6","kind":"command","title":"Bash","content":[{"format":"json","label":"Result","content":"{\"command\":\"echo hi\"}"},{"format":"code","label":"Command","content":"python3 real_cmd.py"}]}`,
			expected: httpapi.RoomRunningActivityKindPython,
		},
		{
			name:     "redacted delegated task preserves preclassified python kind",
			payload:  `{"type":"activity.started","activity_id":"act-7","kind":"command","title":"Bash","tool_activity_kind":"python"}`,
			expected: httpapi.RoomRunningActivityKindPython,
		},
		{
			name:     "redacted delegated task ignores out-of-bounds tool_activity_kind",
			payload:  `{"type":"activity.started","activity_id":"act-8","kind":"command","title":"Bash","tool_activity_kind":"bogus"}`,
			expected: httpapi.RoomRunningActivityKindShell,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ClassifyPresentationEventActivityKind(json.RawMessage(tc.payload))
			if got != tc.expected {
				t.Fatalf("ClassifyPresentationEventActivityKind(%s) = %q, want %q", tc.name, got, tc.expected)
			}
		})
	}
}

func stringContains(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexString(s, sub) >= 0)
}

func indexString(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
