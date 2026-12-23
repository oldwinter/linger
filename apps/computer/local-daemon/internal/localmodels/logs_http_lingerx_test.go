package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestEngineLogsHTTPReadOnlyAllowlistAndRedaction(t *testing.T) {
	lmDir := t.TempDir()
	daemonDir := t.TempDir()
	omlxLogsDir := filepath.Join(lmDir, "logs")
	if err := os.MkdirAll(omlxLogsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	omlxLog := filepath.Join(omlxLogsDir, "omlx.log")
	content := strings.Join([]string{
		"2026-12-22T08:00:01Z INFO omlx boot ok",
		"2026-12-22T08:00:02Z DEBUG Authorization: Bearer sk-super-secret-1234567890abcdef",
		"2026-12-22T08:00:03Z DEBUG upstream https://user:pass123@relay.example.com/v1?api_key=leak999",
		"2026-12-22T08:00:04Z INFO decode 120 tokens in 1500ms (80.0 tok/s)",
	}, "\n") + "\n"
	if err := os.WriteFile(omlxLog, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	// Symlink trap for llama-server must be rejected cleanly.
	if runtime.GOOS != "windows" {
		secretOutside := filepath.Join(t.TempDir(), "etc-secret.txt")
		_ = os.WriteFile(secretOutside, []byte("OUTSIDE_SECRET_LINE\n"), 0o600)
		_ = os.Symlink(secretOutside, filepath.Join(omlxLogsDir, "llama-server.log"))
	}

	resetCalled := false
	resetModel := ""
	handler := NewLocalModelsControlHTTPHandler(EngineLogsOptions{
		LocalModelsStateDir: lmDir,
		DaemonStateDir:      daemonDir,
		OnResetDefaults: func(_ context.Context, modelID string) (ResetDefaultsResponse, error) {
			resetCalled = true
			resetModel = modelID
			return ResetDefaultsResponse{
				RestoredKeys:    []string{"daemon.idle_unload_ttl_sec"},
				RestartedOMLX:   true,
				ReloadedModelID: modelID,
				Summary:         "ok",
			}, nil
		},
	})

	// 1. Valid GET returns redacted lines and strips secrets.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/v1/local-models/logs?source=omlx&lines=50", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET logs status = %d body = %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, secret := range []string{"sk-super-secret-1234567890abcdef", "pass123", "leak999"} {
		if strings.Contains(body, secret) {
			t.Fatalf("secret %q leaked in engine logs response: %s", secret, body)
		}
	}
	if !strings.Contains(body, "80.0 tok/s") {
		t.Fatalf("expected non-secret telemetry line in response: %s", body)
	}

	// 2. Symlink source is NOT exposed.
	if runtime.GOOS != "windows" {
		symRec := httptest.NewRecorder()
		symReq := httptest.NewRequest(http.MethodGet, "/v1/local-models/logs?source=llama-server", nil)
		handler.ServeHTTP(symRec, symReq)
		if strings.Contains(symRec.Body.String(), "OUTSIDE_SECRET_LINE") {
			t.Fatalf("symlink outside allowlist was read: %s", symRec.Body.String())
		}
	}

	// 3. Path traversal / unknown source is rejected with 400.
	badRec := httptest.NewRecorder()
	badReq := httptest.NewRequest(http.MethodGet, "/v1/local-models/logs?source=../../etc/passwd", nil)
	handler.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("traversal source status = %d, want 400", badRec.Code)
	}

	// 4. Non-GET on /v1/local-models/logs is rejected with 405.
	postLogsRec := httptest.NewRecorder()
	postLogsReq := httptest.NewRequest(http.MethodPost, "/v1/local-models/logs", nil)
	handler.ServeHTTP(postLogsRec, postLogsReq)
	if postLogsRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /logs status = %d, want 405", postLogsRec.Code)
	}

	// 5. POST /v1/local-models/reset-defaults invokes handler & validates model_id.
	resetRec := httptest.NewRecorder()
	resetReq := httptest.NewRequest(http.MethodPost, "/v1/local-models/reset-defaults", bytes.NewBufferString(`{"model_id":"qwen3-14b:4bit"}`))
	handler.ServeHTTP(resetRec, resetReq)
	if resetRec.Code != http.StatusOK || !resetCalled || resetModel != "qwen3-14b:4bit" {
		t.Fatalf("reset-defaults failed: status=%d called=%v model=%q body=%s", resetRec.Code, resetCalled, resetModel, resetRec.Body.String())
	}
	var env struct {
		OK   bool                  `json:"ok"`
		Data ResetDefaultsResponse `json:"data"`
	}
	if err := json.Unmarshal(resetRec.Body.Bytes(), &env); err != nil || !env.OK || !env.Data.RestartedOMLX {
		t.Fatalf("unexpected reset-defaults response: %s", resetRec.Body.String())
	}
}

func TestRedactEngineLogLinePersonalData(t *testing.T) {
	for _, tc := range []struct{ input, want string }{
		{`config={"home":"C:\\Users\\Demo User 01","error":"invalid"}`, `config={"home":"~","error":"invalid"}`},
		{`{"msg":"/home/demo failed"}`, `{"msg":"~ failed"}`},
		{`error="/Users/alice permission denied"`, `error="~ permission denied"`},
		{`{"error":"/home/alice not found"}`, `{"error":"~ not found"}`},
		{`{"msg":"/Users/alice failed to start"}`, `{"msg":"~ failed to start"}`},
		{`open /Users/alice (ENOENT)`, `open ~ (ENOENT)`},
		{`HOME=/Users/alice Permission Denied`, `HOME=~ Permission Denied`},
		{`2026-12-24 INFO daemon cwd=/Users/alice Model Ready`, `2026-12-24 INFO daemon cwd=~ Model Ready`},
		{`2026-12-24T08:00:01Z INFO GET /home/health HTTP/1.1 200`, `2026-12-24T08:00:01Z INFO GET /home/health HTTP/1.1 200`},
		{`executable="/Users/de la cruz/Library/Application Support/Linger/daemon"`, `executable="~/Library/Application Support/Linger/daemon"`},
		{`open C:\Users\Admin 2\AppData\Local\Linger\logs\computer-daemon.log: ENOENT`, `open ~\AppData\Local\Linger\logs\computer-daemon.log: ENOENT`},
		{`open /users/demo/library/app: EIO`, `open ~/library/app: EIO`},
		{`path=/export/home/mock/.cache/model.gguf`, `path=~/.cache/model.gguf`},
		{`{"userEmail":"alice@localhost","status":"ok"}`, `{"userEmail":"[REDACTED]","status":"ok"}`},
		{`email_address=alice@localhost`, `email_address=[REDACTED]`},
		{`email_address=alice.partial`, `email_address=[REDACTED]`},
		{`{"account_email":"alice\`, `{"account_email":"[REDACTED]`},
		{`{"account_email":"partial\U0000`, `{"account_email":"[REDACTED]`},
		{`owner=alice@1.2.example.invalid error=EIO`, `owner=[REDACTED] error=EIO`},
		{`idTokenEmail=alice@localhost`, `idTokenEmail=[REDACTED]`},
		{`emailAddress=alice@localhost`, `emailAddress=[REDACTED]`},
		{`{"userEmail":"demo\u0040example.invalid"}`, `{"userEmail":"[REDACTED]"}`},
		{`src=/Users/Test Person dst=/home/mock/work`, `src=~ dst=~/work`},
		{`open /Users/Demo User (.dev)/index.json: EIO`, `open ~/index.json: EIO`},
		{`open /home/mock File not found: EIO`, `open ~ File not found: EIO`},
		{`profile=C:\Users\Demo Q. Sample`, `profile=~`},
		{`GET /home/health HTTP/1.1 200 dest=/Users/mock/Documents/demo`, `GET /home/health HTTP/1.1 200 dest=~/Documents/demo`},
		{`dir=/Users/test EACCES`, `dir=~ EACCES`},
		{`path=C:\Users\Demo Q. Sample\AppData\Local\Mock`, `path=~\AppData\Local\Mock`},
		{`path=C:\Users\Demo EXAMPLE\AppData\Local\Mock`, `path=~\AppData\Local\Mock`},
		{`path=C:\Users\Demo User 01\AppData\Local\Mock`, `path=~\AppData\Local\Mock`},
		{`open /Users/test Permission denied`, `open ~ Permission denied`},
		{`open /Users/test Invalid argument`, `open ~ Invalid argument`},
		{`open /Users/Demo User 01/Library/Cache: EIO`, `open ~/Library/Cache: EIO`},
		{`{"path":"/Users/Demo Q. Sample/Library/Logs/test.json"}`, `{"path":"~/Library/Logs/test.json"}`},
		{`dir=/home/mock Invalid argument`, `dir=~ Invalid argument`},
		{`home=(/Users/demo user)`, `home=(~)`},
		{`open /home/demo user/model: EACCES`, `open ~/model: EACCES`},
		{`home=/home/mock status=ok`, `home=~ status=ok`},
		{`home=/home/Demo User status=ok`, `home=~ status=ok`},
		{`{"msg":"open /Users/mock Permission denied"}`, `{"msg":"open ~ Permission denied"}`},
		{`{"msg":"open /Users/mock Invalid argument"}`, `{"msg":"open ~ Invalid argument"}`},
		{`{"path":"D:\\Users\\Test Person\\AppData\\Local\\kit: EACCES"}`, `{"path":"~\\AppData\\Local\\kit: EACCES"}`},
		{`open /Users/test No such file or directory`, `open ~ No such file or directory`},
		{`{"path":"/Users/demo user","error":"EIO"}`, `{"path":"~","error":"EIO"}`},
		{`HOME=/Users/mock-user failed to read config`, `HOME=~ failed to read config`},
		{`/Users/mock-user failed to load model.gguf`, `~ failed to load model.gguf`},
		{`dir=/Users/mock-user (permission denied)`, `dir=~ (permission denied)`},
		{`cwd=/Users/mock-user, retrying`, `cwd=~, retrying`},
		{`{"msg":"cannot access /Users/mock-user (permission denied)"}`, `{"msg":"cannot access ~ (permission denied)"}`},
		{`{"msg":"cwd /Users/mock-user failed"}`, `{"msg":"cwd ~ failed"}`},
		{`{"msg":"open /Users/mock-user, retrying"}`, `{"msg":"open ~, retrying"}`},
		{`HOME=/Users/mock-user 80.0 tok/s`, `HOME=~ 80.0 tok/s`},
		{`open /Users/mock-user failed reading models/qwen.gguf`, `open ~ failed reading models/qwen.gguf`},
		{`dir=/Users/mock-user retry 3/5`, `dir=~ retry 3/5`},
		{`profile=C:\Users\mock-user failed in init/boot`, `profile=~ failed in init/boot`},
		{`GET /home/health HTTP/1.1 200`, `GET /home/health HTTP/1.1 200`},
		{`open \\?\C:\Users\mock-user\AppData\kit: ENOENT`, `open ~\AppData\kit: ENOENT`},
		{`{"path":"\\\\?\\C:\\Users\\mock-user\\AppData\\kit"}`, `{"path":"~\\AppData\\kit"}`},
		{`open \\.\C:\Users\mock-user\AppData\kit: ENOENT`, `open ~\AppData\kit: ENOENT`},
		{"open `/Users/mock-user/.cache/model.gguf`: ENOENT", "open `~/.cache/model.gguf`: ENOENT"},
		{`msg="{\"path\":\"\\/Users\\/mock-user\\/kit\"}"`, `msg="{\"path\":\"~\\/kit\"}"`},
		{`file://localhost/Users/mock-user/models/a.gguf`, `~/models/a.gguf`},
		{`file:///C%3A/Users/mock-user/models/a.gguf`, `~/models/a.gguf`},
		{`[/Users/Test Person] starting daemon`, `[~] starting daemon`},
		{`home=(/Users/Test Person)`, `home=(~)`},
		{`stat /Users/Test Person: permission denied`, `stat ~: permission denied`},
		{`PATH=C:\Users\Test Person;C:\Windows\System32`, `PATH=~;C:\Windows\System32`},
		{`cwd=/Users/Test\ Person status=ok`, `cwd=~ status=ok`},
		{`open C:\Users\Mock Person: EACCES`, `open ~: EACCES`},
		{`/home/mock EIO`, `~ EIO`},
		{`GET https://api.example.invalid/v1/users/alice%40example.invalid/profile`, `GET https://api.example.invalid/v1/users/[REDACTED]/profile`},
		{`account_email=alice%40example.invalid error=EIO`, `account_email=[REDACTED] error=EIO`},
		{`{"msg":"Sent to \u003calice@example.invalid\u003e"}`, `{"msg":"Sent to \u003c[REDACTED]\u003e"}`},
		{`{"msg":"Account:\nalice@example.invalid"}`, `{"msg":"Account:\n[REDACTED]"}`},
		{`{"msg":"user:\talice@example.invalid"}`, `{"msg":"user:\t[REDACTED]"}`},
		{`{"account_email":"r\u0026d@example.invalid"}`, `{"account_email":"[REDACTED]"}`},
		{`2026/12/22 08:00:01 INFO runtime account_email=alice.smith`, `2026/12/22 08:00:01 INFO runtime account_email=[REDACTED]`},
		{`{"account_email":"partial\u004`, `{"account_email":"[REDACTED]`},
		{`user_email=alice@localhost error=EIO`, `user_email=[REDACTED] error=EIO`},
		{`{"owner_email":"alice@internal"}`, `{"owner_email":"[REDACTED]"}`},
		{`{"user_email":"partial@`, `{"user_email":"[REDACTED]`},
		{`owner=alice@example.xn--fiqs8s`, `owner=[REDACTED]`},
		{`contact=alice@[192.0.2.1]`, `contact=[REDACTED]`},
		{`contact=alice\U00000040example.invalid`, `contact=[REDACTED]`},
		{`/System/Volumes/Data/Users/Fake/test /var/home/mock/bin /mnt/c/Users/mock/file`, `~/test ~/bin ~/file`},
		{`model@v1.0.gguf python@3.12.tar.gz libssl@3.0.dylib @org/pkg@1.0.0-beta.rc`, `model@v1.0.gguf python@3.12.tar.gz libssl@3.0.dylib @org/pkg@1.0.0-beta.rc`},
		{`open /Users/Mock\,\ Person/Documents/kit.bin: EACCES`, `open ~/Documents/kit.bin: EACCES`},
		{`{"account_email":"first.last+kit@example.invalid","path":"/Users/Test Person/.cache/model.gguf","error":"ENOENT"}`,
			`{"account_email":"[REDACTED]","path":"~/.cache/model.gguf","error":"ENOENT"}`},
		{`email='test@example.invalid' open /home/mock-user/.config/kit: permission denied`,
			`email='[REDACTED]' open ~/.config/kit: permission denied`},
		{`sent to <dev+qa@sub.example.invalid>, O'Neil@example.invalid; retry=2`,
			`sent to <[REDACTED]>, [REDACTED]; retry=2`},
		{`{"msg":"open D:\\Users\\Test Person\\AppData\\Local\\kit: EACCES"}`,
			`{"msg":"open ~\\AppData\\Local\\kit: EACCES"}`},
		{`open c:\USERS\Test Person\My Models\a.bin and E:/Users/Mock/.config: ENOENT`,
			`open ~\My Models\a.bin and ~/.config: ENOENT`},
		{`cwd="/Users/Test Person" home='/home/mock'`, `cwd="~" home='~'`},
		{`profile=C:\Users\Test Person`, `profile=~`},
		{`open /home/mock ENOENT`, `open ~ ENOENT`},
		{`open C:\Users\Doe, Mock\kit.log: EIO`, `open ~\kit.log: EIO`},
		{`[/home/mock] open /Users/Test\ Person/kit: EIO`, `[~] open ~/kit: EIO`},
		{`open C:\Users\O'Neil (QA)\AppData\kit: EACCES`, `open ~\AppData\kit: EACCES`},
		{`{"account_email":"demo\u0040example.invalid"}`, `{"account_email":"[REDACTED]"}`},
		{`msg="{\"account_email\":\"demo@example.invalid\",\"path\":\"C:\\\\Users\\\\Mock User\\\\kit\"}"`,
			`msg="{\"account_email\":\"[REDACTED]\",\"path\":\"~\\\\kit\"}"`},
		{`{"path":"\/home\/demo\/weights\/kit"}`, `{"path":"~\/weights\/kit"}`},
		{`account_email=fake@localhost error=EIO`, `account_email=[REDACTED] error=EIO`},
		{`{"account_email":"partial@`, `{"account_email":"[REDACTED]`},
		{`{"account_email":"partial`, `{"account_email":"[REDACTED]`},
		{`{"account_email":"partial` + "\r\n", `{"account_email":"[REDACTED]`},
		{`/Users/fake@example.invalid/models/test.gguf: EIO`, `~/models/test.gguf: EIO`},
		{`path=/home/mock/bin/model account_email=test@example.invalid api_key=synthetic123`,
			`path=~/bin/model account_email=[REDACTED] api_key=[REDACTED]`},
		{`GET https://example.invalid/kit?token=mock`, `GET https://example.invalid/kit?[REDACTED]`},
		{`GET https://mock:pass@example.invalid/kit`, `GET https://[REDACTED]@example.invalid/kit`},
	} {
		got := RedactEngineLogLine(tc.input)
		if json.Valid([]byte(tc.input)) && !json.Valid([]byte(got)) {
			t.Errorf("redaction broke JSON: %s", got)
		}
		if got != tc.want {
			t.Errorf("redact %q = %q, want %q", tc.input, got, tc.want)
		}
		if again := RedactEngineLogLine(got); again != got {
			t.Errorf("second pass changed %q to %q", got, again)
		}
	}
	for _, safe := range []string{
		`@scope/model@1.2.3 80.0 tok/s GPU@0 error=ENOENT`,
		`https://example.invalid/home/guide /api/Users/list src/home/run ./home/test /home/ /Users/`,
		`account_email_count=3 label="email" ~/.cache/model.gguf C:\Windows\Temp\kit.log`,
		`{"account_email":null,"error":"not_found"}`,
	} {
		if got := RedactEngineLogLine(safe); got != safe {
			t.Errorf("changed diagnostic %q to %q", safe, got)
		}
	}
}

func TestEngineLogsHTTPPersonalDataOnRefresh(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "logs"), 0o700); err != nil {
		t.Fatal(err)
	}
	handler := NewLocalModelsControlHTTPHandler(EngineLogsOptions{LocalModelsStateDir: dir, DaemonStateDir: dir})
	for _, source := range []string{"omlx", "llama-server", "polystrata", "local-daemon"} {
		name := source
		if name == "local-daemon" {
			name = "computer-daemon"
		}
		path := filepath.Join(dir, "logs", name+".log")
		raw := source + " account_email=demo@example.invalid\n"
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		check := func(want string) {
			t.Helper()
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/logs?source="+source, nil))
			var env struct {
				Data EngineLogsResponse `json:"data"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				t.Fatal(err)
			}
			if rec.Code != http.StatusOK || !env.Data.Redacted || env.Data.Source != source || strings.Join(env.Data.Lines, "\n") != want {
				t.Errorf("%s returned %q, want %q", source, env.Data.Lines, want)
			}
		}
		first := source + " account_email=[REDACTED]"
		check(first)
		f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		const extra = `open /Users/Fake User/weights/a.gguf: ENOENT (demo@example.invalid)`
		_, err = f.WriteString(extra)
		if closeErr := f.Close(); err != nil || closeErr != nil {
			t.Fatalf("append: %v, close: %v", err, closeErr)
		}
		check(first + "\nopen ~/weights/a.gguf: ENOENT ([REDACTED])")
		if data, err := os.ReadFile(path); err != nil || string(data) != raw+extra {
			t.Fatalf("%s log changed on read: %v", source, err)
		}
	}
}

func TestEngineLogPersonalDataAtTailLimits(t *testing.T) {
	path := filepath.Join(t.TempDir(), "omlx.log")
	const email = "mock@example.invalid"
	prefix := strings.Repeat("x", maxEngineLogLineBytes-len(email)-2) + " "
	end := "\n" + prefix + email + "\n/home/demo/kit: EIO"
	// Start the byte window inside an address, then cross an oversized
	// line, a line exactly at the limit and a final unterminated line.
	const fragment = "leak.invalid\n"
	oversized := strings.Repeat("y", maxEngineLogTailBytes-len(fragment)-len(end))
	raw := "demo@" + fragment + oversized + end
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	lines, truncated, err := readBoundedSanitizedTail(path, 20)
	if err != nil || !truncated || len(lines) != 2 || lines[0] != prefix+"[REDACTED]" || lines[1] != "~/kit: EIO" {
		t.Fatalf("unexpected bounded tail: %d lines, truncated=%v, err=%v", len(lines), truncated, err)
	}
}
