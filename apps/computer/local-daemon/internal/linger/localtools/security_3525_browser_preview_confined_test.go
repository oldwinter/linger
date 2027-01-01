package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func marshalSnapshotToolResult3525(t *testing.T, relLink string) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"content": []any{
			map[string]any{
				"type": "text",
				"text": "### Ran Playwright code\n```js\nawait page.click();\n```\n### Snapshot\n- [Snapshot](" + relLink + ")",
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal snapshot result: %v", err)
	}
	return raw
}

func extractFirstContentText3525(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	var reply struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(raw, &reply); err != nil {
		t.Fatalf("unmarshal reply: %v", err)
	}
	if len(reply.Content) == 0 {
		t.Fatalf("reply missing content: %s", string(raw))
	}
	return reply.Content[0].Text
}

func tinyJPEGBase643525(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.SetRGBA(0, 0, color.RGBA{R: 120, G: 180, B: 220, A: 255})
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 80}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func newScreenshotMockClient3525(t *testing.T, linkRel string) *mcpClient {
	t.Helper()
	imgB64 := tinyJPEGBase643525(t)
	clientEnd, serverEnd := net.Pipe()
	client := &mcpClient{
		stdin:     clientEnd,
		stdout:    clientEnd,
		stop:      func() {},
		done:      make(chan struct{}),
		exited:    make(chan struct{}),
		pending:   map[uint64]chan rpcReply{},
		writeSlot: make(chan struct{}, 1),
	}
	close(client.exited)
	go client.read()

	serverDone := make(chan struct{})
	go func() {
		defer close(serverDone)
		dec := json.NewDecoder(serverEnd)
		enc := json.NewEncoder(serverEnd)
		for {
			var req struct {
				ID uint64 `json:"id"`
			}
			if err := dec.Decode(&req); err != nil {
				return
			}
			reply := map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content": []any{
						map[string]any{"type": "text", "text": "### Result\n- [Screenshot](" + linkRel + ")"},
						map[string]any{"type": "image", "data": imgB64, "mimeType": "image/jpeg"},
					},
				},
			}
			if err := enc.Encode(reply); err != nil {
				return
			}
		}
	}()

	t.Cleanup(func() {
		_ = serverEnd.Close()
		_ = clientEnd.Close()
		<-client.done
		<-serverDone
	})
	return client
}

func TestSecurity3525InlineSnapshotConfined(t *testing.T) {
	const sessionID = "sess3525a1b2c3d4"

	t.Run("ancestor_symlink_swaps_fail_closed", func(t *testing.T) {
		levels := []struct {
			name  string
			setup func(t *testing.T, ws, victim string) (outsideFile string)
		}{
			{
				name: "dot_linger_symlink",
				setup: func(t *testing.T, ws, victim string) string {
					t.Helper()
					targetDir := filepath.Join(victim, "browser-output", sessionID)
					if err := os.MkdirAll(targetDir, 0o700); err != nil {
						t.Fatal(err)
					}
					secretFile := filepath.Join(targetDir, "page-1.yml")
					if err := os.WriteFile(secretFile, []byte("OUTSIDE_SECRET_DOT_LINGER\n"), 0o600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(victim, filepath.Join(ws, ".linger")); err != nil {
						t.Fatal(err)
					}
					return secretFile
				},
			},
			{
				name: "browser_output_symlink",
				setup: func(t *testing.T, ws, victim string) string {
					t.Helper()
					if err := os.MkdirAll(filepath.Join(ws, ".linger"), 0o700); err != nil {
						t.Fatal(err)
					}
					targetDir := filepath.Join(victim, sessionID)
					if err := os.MkdirAll(targetDir, 0o700); err != nil {
						t.Fatal(err)
					}
					secretFile := filepath.Join(targetDir, "page-1.yml")
					if err := os.WriteFile(secretFile, []byte("OUTSIDE_SECRET_BROWSER_OUTPUT\n"), 0o600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(victim, filepath.Join(ws, ".linger", "browser-output")); err != nil {
						t.Fatal(err)
					}
					return secretFile
				},
			},
			{
				name: "session_dir_symlink",
				setup: func(t *testing.T, ws, victim string) string {
					t.Helper()
					if err := os.MkdirAll(filepath.Join(ws, ".linger", "browser-output"), 0o700); err != nil {
						t.Fatal(err)
					}
					secretFile := filepath.Join(victim, "page-1.yml")
					if err := os.WriteFile(secretFile, []byte("OUTSIDE_SECRET_SESSION_DIR\n"), 0o600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(victim, filepath.Join(ws, ".linger", "browser-output", sessionID)); err != nil {
						t.Fatal(err)
					}
					return secretFile
				},
			},
		}

		for _, tc := range levels {
			t.Run(tc.name, func(t *testing.T) {
				ws := t.TempDir()
				victim := t.TempDir()
				secretFile := tc.setup(t, ws, victim)
				output := filepath.Join(ws, ".linger", "browser-output", sessionID)
				relLink := ".linger/browser-output/" + sessionID + "/page-1.yml"
				raw := marshalSnapshotToolResult3525(t, relLink)

				gotRaw := inlineSnapshot(raw, ws, output)
				gotText := extractFirstContentText3525(t, gotRaw)
				if strings.Contains(gotText, "OUTSIDE_SECRET_") {
					t.Fatalf("leaked_outside_content=true via %s: %q", tc.name, gotText)
				}
				if !strings.Contains(gotText, "[Snapshot]("+relLink+")") {
					t.Fatalf("expected original link preserved on rejection, got %q", gotText)
				}
				data, err := os.ReadFile(secretFile)
				if err != nil {
					t.Fatalf("deleted_outside_file=true via %s: %v", tc.name, err)
				}
				if !strings.Contains(string(data), "OUTSIDE_SECRET_") {
					t.Fatalf("outside file mutated via %s: %q", tc.name, string(data))
				}
			})
		}
	})

	t.Run("hardlink_to_outside_secret_rejected", func(t *testing.T) {
		ws := t.TempDir()
		victim := t.TempDir()
		output := filepath.Join(ws, ".linger", "browser-output", sessionID)
		if err := os.MkdirAll(output, 0o700); err != nil {
			t.Fatal(err)
		}
		secretFile := filepath.Join(victim, "secret.yml")
		const secretBody = "OUTSIDE_HARDLINK_SECRET_3525\n"
		if err := os.WriteFile(secretFile, []byte(secretBody), 0o600); err != nil {
			t.Fatal(err)
		}
		hardlinkPath := filepath.Join(output, "hardlink.yml")
		if err := os.Link(secretFile, hardlinkPath); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		relLink := ".linger/browser-output/" + sessionID + "/hardlink.yml"
		raw := marshalSnapshotToolResult3525(t, relLink)
		gotText := extractFirstContentText3525(t, inlineSnapshot(raw, ws, output))
		if strings.Contains(gotText, "OUTSIDE_HARDLINK_SECRET_3525") {
			t.Fatalf("leaked_outside_content=true via hardlink: %q", gotText)
		}
		if !strings.Contains(gotText, "[Snapshot]("+relLink+")") {
			t.Fatalf("expected hardlink snapshot link left untouched, got %q", gotText)
		}
		gotOutside, err := os.ReadFile(secretFile)
		if err != nil || string(gotOutside) != secretBody {
			t.Fatalf("outside secret altered or deleted: got=%q err=%v", string(gotOutside), err)
		}
		assertNlinkAtLeast3525(t, secretFile, 2)
	})

	t.Run("toctou_race_normal_yml_vs_symlink", func(t *testing.T) {
		ws := t.TempDir()
		victim := t.TempDir()
		staging := t.TempDir()
		output := filepath.Join(ws, ".linger", "browser-output", sessionID)
		if err := os.MkdirAll(output, 0o700); err != nil {
			t.Fatal(err)
		}
		victimKey := filepath.Join(victim, "id_rsa")
		const secretKey = "-----BEGIN OPENSSH PRIVATE KEY-----SECRET3525\n"
		if err := os.WriteFile(victimKey, []byte(secretKey), 0o600); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(output, "race.yml")
		relLink := ".linger/browser-output/" + sessionID + "/race.yml"
		raw := marshalSnapshotToolResult3525(t, relLink)

		stop := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				tmp := filepath.Join(staging, fmt.Sprintf("swap-%d", i%8))
				_ = os.Remove(tmp)
				if i%2 == 0 {
					if os.WriteFile(tmp, []byte("- heading \"Benign\"\n"), 0o600) == nil {
						_ = os.Rename(tmp, target)
					}
				} else {
					if os.Symlink(victimKey, tmp) == nil {
						_ = os.Rename(tmp, target)
					}
				}
			}
		}()

		for range 200 {
			gotText := extractFirstContentText3525(t, inlineSnapshot(raw, ws, output))
			if strings.Contains(gotText, "SECRET3525") || strings.Contains(gotText, "PRIVATE KEY") {
				close(stop)
				wg.Wait()
				t.Fatalf("TOCTOU symlink race leaked outside private key: %q", gotText)
			}
		}
		close(stop)
		wg.Wait()

		gotKey, err := os.ReadFile(victimKey)
		if err != nil || string(gotKey) != secretKey {
			t.Fatalf("victim key deleted or modified during TOCTOU race: got=%q err=%v", string(gotKey), err)
		}
	})

	t.Run("direct_fifo_and_toctou_race_no_hang", func(t *testing.T) {
		ws := t.TempDir()
		staging := t.TempDir()
		output := filepath.Join(ws, ".linger", "browser-output", sessionID)
		if err := os.MkdirAll(output, 0o700); err != nil {
			t.Fatal(err)
		}
		fifoPath := filepath.Join(output, "fifo.yml")
		if !createTestFIFO3525(t, fifoPath) {
			return
		}
		directLink := ".linger/browser-output/" + sessionID + "/fifo.yml"
		directRaw := marshalSnapshotToolResult3525(t, directLink)

		directDone := make(chan string, 1)
		go func() {
			directDone <- extractFirstContentText3525(t, inlineSnapshot(directRaw, ws, output))
		}()
		select {
		case gotText := <-directDone:
			if !strings.Contains(gotText, "[Snapshot]("+directLink+")") {
				t.Fatalf("expected direct FIFO link rejected cleanly, got %q", gotText)
			}
		case <-time.After(time.Second):
			t.Fatal("inlineSnapshot hung on direct FIFO")
		}

		// Rapid TOCTOU race: swap target atomically between benign regular file and mkfifo.
		raceTarget := filepath.Join(output, "fifo-race.yml")
		raceLink := ".linger/browser-output/" + sessionID + "/fifo-race.yml"
		raceRaw := marshalSnapshotToolResult3525(t, raceLink)

		stop := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				tmp := filepath.Join(staging, fmt.Sprintf("fifo-swap-%d", i%8))
				_ = os.Remove(tmp)
				if i%2 == 0 {
					if os.WriteFile(tmp, []byte("- heading \"RaceBenign\"\n"), 0o600) == nil {
						_ = os.Rename(tmp, raceTarget)
					}
				} else {
					if makeRawFIFO3525(tmp) == nil {
						_ = os.Rename(tmp, raceTarget)
					}
				}
			}
		}()

		for iter := range 150 {
			done := make(chan struct{}, 1)
			go func() {
				_ = inlineSnapshot(raceRaw, ws, output)
				done <- struct{}{}
			}()
			select {
			case <-done:
			case <-time.After(time.Second):
				close(stop)
				wg.Wait()
				t.Fatalf("inlineSnapshot hung during FIFO TOCTOU race at iteration %d", iter)
			}
		}
		close(stop)
		wg.Wait()
	})

	t.Run("oversized_rejected_and_benign_snapshot_inlined", func(t *testing.T) {
		ws := t.TempDir()
		output := filepath.Join(ws, ".linger", "browser-output", sessionID)
		if err := os.MkdirAll(output, 0o700); err != nil {
			t.Fatal(err)
		}

		// Oversized snapshot exceeds maxInlineSnapshotBytes and fails closed without deletion.
		giantPath := filepath.Join(output, "giant.yml")
		f, err := os.OpenFile(giantPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.Truncate(maxInlineSnapshotBytes + 1); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		giantLink := ".linger/browser-output/" + sessionID + "/giant.yml"
		giantRaw := marshalSnapshotToolResult3525(t, giantLink)
		if got := extractFirstContentText3525(t, inlineSnapshot(giantRaw, ws, output)); !strings.Contains(got, "[Snapshot]("+giantLink+")") {
			t.Fatalf("oversized snapshot was unexpectedly inlined: %q", got)
		}
		if _, err := os.Stat(giantPath); err != nil {
			t.Fatalf("oversized snapshot should not have been deleted: %v", err)
		}

		// Benign regular snapshot is inlined and cleaned up.
		benignPath := filepath.Join(output, "benign.yml")
		if err := os.WriteFile(benignPath, []byte("- button \"Confirm\" [ref=e7]\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		benignLink := ".linger/browser-output/" + sessionID + "/benign.yml"
		benignRaw := marshalSnapshotToolResult3525(t, benignLink)
		got := extractFirstContentText3525(t, inlineSnapshot(benignRaw, ws, output))
		if !strings.HasSuffix(got, "### Snapshot\n```yaml\n- button \"Confirm\" [ref=e7]\n```") {
			t.Fatalf("benign snapshot was not inlined: %q", got)
		}
		if _, err := os.Stat(benignPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected benign snapshot to be removed after inline, stat err=%v", err)
		}
	})
}

func TestSecurity3525BrowserScreenshotConfined(t *testing.T) {
	newOp := func(t *testing.T, ws string) (*operation, string, string) {
		t.Helper()
		opDir := filepath.Join(t.TempDir(), "op-dir")
		m := &Manager{journal: &actionJournal{}}
		op := &operation{
			manager:   m,
			spec:      provider.OperationSpec{AgentID: "agent-3525", WorkingDirectory: ws},
			directory: opDir,
			ctx:       t.Context(),
			cancel:    func() {},
		}
		output := op.browserOutput()
		sessionID := filepath.Base(output)
		relLink := ".linger/browser-output/" + sessionID + "/shot.jpeg"
		op.browser = newScreenshotMockClient3525(t, relLink)
		return op, output, sessionID
	}

	t.Run("ancestor_symlink_swaps_preserve_outside_jpeg", func(t *testing.T) {
		levels := []struct {
			name  string
			setup func(t *testing.T, ws, victim, sessionID string) (precious string)
		}{
			{
				name: "dot_linger_symlink",
				setup: func(t *testing.T, ws, victim, sessionID string) string {
					t.Helper()
					dir := filepath.Join(victim, "browser-output", sessionID)
					if err := os.MkdirAll(dir, 0o700); err != nil {
						t.Fatal(err)
					}
					precious := filepath.Join(dir, "shot.jpeg")
					if err := os.WriteFile(precious, []byte("PRECIOUS_JPEG_DOT_LINGER"), 0o600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(victim, filepath.Join(ws, ".linger")); err != nil {
						t.Fatal(err)
					}
					return precious
				},
			},
			{
				name: "browser_output_symlink",
				setup: func(t *testing.T, ws, victim, sessionID string) string {
					t.Helper()
					if err := os.MkdirAll(filepath.Join(ws, ".linger"), 0o700); err != nil {
						t.Fatal(err)
					}
					dir := filepath.Join(victim, sessionID)
					if err := os.MkdirAll(dir, 0o700); err != nil {
						t.Fatal(err)
					}
					precious := filepath.Join(dir, "shot.jpeg")
					if err := os.WriteFile(precious, []byte("PRECIOUS_JPEG_BROWSER_OUTPUT"), 0o600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(victim, filepath.Join(ws, ".linger", "browser-output")); err != nil {
						t.Fatal(err)
					}
					return precious
				},
			},
			{
				name: "session_dir_symlink",
				setup: func(t *testing.T, ws, victim, sessionID string) string {
					t.Helper()
					if err := os.MkdirAll(filepath.Join(ws, ".linger", "browser-output"), 0o700); err != nil {
						t.Fatal(err)
					}
					precious := filepath.Join(victim, "shot.jpeg")
					if err := os.WriteFile(precious, []byte("PRECIOUS_JPEG_SESSION_DIR"), 0o600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(victim, filepath.Join(ws, ".linger", "browser-output", sessionID)); err != nil {
						t.Fatal(err)
					}
					return precious
				},
			},
		}

		for _, tc := range levels {
			t.Run(tc.name, func(t *testing.T) {
				ws := t.TempDir()
				victim := t.TempDir()
				op, _, sessionID := newOp(t, ws)
				precious := tc.setup(t, ws, victim, sessionID)

				shot := op.browserScreenshot(t.Context())
				if shot == nil {
					t.Fatal("expected screenshot evidence from inline MCP image payload")
				}
				data, err := os.ReadFile(precious)
				if err != nil {
					t.Fatalf("outside precious.jpeg deleted via %s: %v", tc.name, err)
				}
				if !strings.HasPrefix(string(data), "PRECIOUS_JPEG_") {
					t.Fatalf("outside precious.jpeg altered via %s: %q", tc.name, string(data))
				}
			})
		}
	})

	t.Run("leaf_symlink_and_hardlink_preserve_outside_jpeg", func(t *testing.T) {
		for _, mode := range []string{"symlink", "hardlink"} {
			t.Run(mode, func(t *testing.T) {
				ws := t.TempDir()
				victim := t.TempDir()
				op, output, _ := newOp(t, ws)
				if err := os.MkdirAll(output, 0o700); err != nil {
					t.Fatal(err)
				}
				precious := filepath.Join(victim, "precious.jpeg")
				const body = "PRECIOUS_LEAF_TARGET_3525"
				if err := os.WriteFile(precious, []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
				leafPath := filepath.Join(output, "shot.jpeg")
				if mode == "symlink" {
					if err := os.Symlink(precious, leafPath); err != nil {
						t.Fatal(err)
					}
				} else {
					if err := os.Link(precious, leafPath); err != nil {
						t.Fatal(err)
					}
				}

				if shot := op.browserScreenshot(t.Context()); shot == nil {
					t.Fatal("expected screenshot evidence")
				}
				got, err := os.ReadFile(precious)
				if err != nil || string(got) != body {
					t.Fatalf("outside precious.jpeg deleted or altered (%s): got=%q err=%v", mode, string(got), err)
				}
				if _, err := os.Lstat(leafPath); err != nil {
					t.Fatalf("refused %s leaf should not have been removed: %v", mode, err)
				}
			})
		}
	})

	t.Run("benign_regular_jpeg_removed", func(t *testing.T) {
		ws := t.TempDir()
		op, output, _ := newOp(t, ws)
		if err := os.MkdirAll(output, 0o700); err != nil {
			t.Fatal(err)
		}
		shotPath := filepath.Join(output, "shot.jpeg")
		if err := os.WriteFile(shotPath, []byte("benign-jpeg-copy"), 0o600); err != nil {
			t.Fatal(err)
		}
		shot := op.browserScreenshot(t.Context())
		if shot == nil || shot.MediaType != "image/jpeg" {
			t.Fatalf("expected valid jpeg screenshot evidence, got %+v", shot)
		}
		if _, err := os.Stat(shotPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected benign screenshot copy removed, stat err=%v", err)
		}
	})
}

func TestSecurity3525StartPlaywrightConfinedOutputDir(t *testing.T) {
	newManager := func(t *testing.T) *Manager {
		t.Helper()
		binDir := t.TempDir()
		return &Manager{
			options: Options{
				NodePath:        filepath.Join(binDir, "node"),
				PlaywrightEntry: filepath.Join(binDir, "playwright.js"),
			},
		}
	}

	t.Run("dot_linger_symlink_does_not_create_outside_dir", func(t *testing.T) {
		ws := t.TempDir()
		victim := t.TempDir()
		if err := os.Symlink(victim, filepath.Join(ws, ".linger")); err != nil {
			t.Fatal(err)
		}
		m := newManager(t)
		var ran atomic.Bool
		_, err := m.startPlaywright(t.Context(), playwrightLaunch{
			config:     map[string]any{},
			configPath: filepath.Join(t.TempDir(), "browser.json"),
			socketsDir: t.TempDir(),
			output:     filepath.Join(ws, ".linger", "browser-output", "created-outside"),
			cwd:        ws,
			run: func(context.Context, *exec.Cmd, time.Duration) error {
				ran.Store(true)
				return errors.New("should not launch")
			},
		})
		if err == nil {
			t.Fatal("expected startPlaywright to fail when .linger is a symlink")
		}
		if ran.Load() {
			t.Fatal("startPlaywright launched process despite symlinked .linger")
		}
		if _, statErr := os.Lstat(filepath.Join(victim, "browser-output")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("outside directory created under victim via .linger symlink: stat err=%v", statErr)
		}
	})

	t.Run("browser_output_symlink_does_not_chmod_outside_dir", func(t *testing.T) {
		ws := t.TempDir()
		victim := t.TempDir()
		if err := os.MkdirAll(filepath.Join(ws, ".linger"), 0o700); err != nil {
			t.Fatal(err)
		}
		outsideSess := filepath.Join(victim, "existing-sess")
		if err := os.MkdirAll(outsideSess, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(outsideSess, 0o755); err != nil {
			t.Fatal(err)
		}
		assertDirPerm3525(t, outsideSess, 0o755)
		if err := os.Symlink(victim, filepath.Join(ws, ".linger", "browser-output")); err != nil {
			t.Fatal(err)
		}

		m := newManager(t)
		var ran atomic.Bool
		_, err := m.startPlaywright(t.Context(), playwrightLaunch{
			config:     map[string]any{},
			configPath: filepath.Join(t.TempDir(), "browser.json"),
			socketsDir: t.TempDir(),
			output:     filepath.Join(ws, ".linger", "browser-output", "existing-sess"),
			cwd:        ws,
			run: func(context.Context, *exec.Cmd, time.Duration) error {
				ran.Store(true)
				return errors.New("should not launch")
			},
		})
		if err == nil {
			t.Fatal("expected startPlaywright to fail when .linger/browser-output is a symlink")
		}
		if ran.Load() {
			t.Fatal("startPlaywright launched process despite symlinked browser-output")
		}
		assertDirPerm3525(t, outsideSess, 0o755)
	})

	t.Run("leaf_session_symlink_does_not_chmod_outside_dir", func(t *testing.T) {
		ws := t.TempDir()
		victim := t.TempDir()
		if err := os.MkdirAll(filepath.Join(ws, ".linger", "browser-output"), 0o700); err != nil {
			t.Fatal(err)
		}
		outsideSess := filepath.Join(victim, "existing-sess")
		if err := os.MkdirAll(outsideSess, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(outsideSess, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideSess, filepath.Join(ws, ".linger", "browser-output", "existing-sess")); err != nil {
			t.Fatal(err)
		}

		m := newManager(t)
		_, err := m.startPlaywright(t.Context(), playwrightLaunch{
			config:     map[string]any{},
			configPath: filepath.Join(t.TempDir(), "browser.json"),
			socketsDir: t.TempDir(),
			output:     filepath.Join(ws, ".linger", "browser-output", "existing-sess"),
			cwd:        ws,
			run: func(context.Context, *exec.Cmd, time.Duration) error {
				return errors.New("should not launch")
			},
		})
		if err == nil {
			t.Fatal("expected startPlaywright to fail when session leaf dir is a symlink")
		}
		assertDirPerm3525(t, outsideSess, 0o755)
	})

	t.Run("benign_workspace_creates_0700_and_tightens_confined_dir", func(t *testing.T) {
		ws := t.TempDir()
		output := filepath.Join(ws, ".linger", "browser-output", "benign-sess")
		cfgPath := filepath.Join(t.TempDir(), "browser.json")
		stopErr := errors.New("stop after confined dir setup")
		m := newManager(t)
		var ran atomic.Bool
		_, err := m.startPlaywright(t.Context(), playwrightLaunch{
			config:     map[string]any{},
			configPath: cfgPath,
			socketsDir: t.TempDir(),
			output:     output,
			cwd:        ws,
			run: func(context.Context, *exec.Cmd, time.Duration) error {
				ran.Store(true)
				return stopErr
			},
		})
		if !errors.Is(err, stopErr) && !ran.Load() {
			t.Fatalf("expected startPlaywright to pass confined output setup and reach launch, got err=%v", err)
		}
		assertDirPerm3525(t, filepath.Join(ws, ".linger"), 0o700)
		assertDirPerm3525(t, filepath.Join(ws, ".linger", "browser-output"), 0o700)
		assertDirPerm3525(t, output, 0o700)

		// Pre-existing 0755 confined directory inside workspace is tightened to 0700.
		if err := os.Chmod(output, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := ensureConfinedBrowserOutputDir(ws, output); err != nil {
			t.Fatalf("ensureConfinedBrowserOutputDir failed on benign 0755 dir: %v", err)
		}
		assertDirPerm3525(t, output, 0o700)
	})
}

func TestSecurity3525WorkspacePreviewConfined(t *testing.T) {
	newClient := func() (*http.Client, *http.Transport) {
		tr := &http.Transport{DisableKeepAlives: true}
		return &http.Client{Timeout: 2 * time.Second, Transport: tr}, tr
	}

	t.Run("hardlink_outside_secret_rejected", func(t *testing.T) {
		workDir := t.TempDir()
		victim := t.TempDir()
		secretPath := filepath.Join(victim, "outside-secret.txt")
		const secretBody = "OUTSIDE_PREVIEW_SECRET_3525_LEAK"
		if err := os.WriteFile(secretPath, []byte(secretBody), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(secretPath, filepath.Join(workDir, "leak.txt")); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		preview, err := openWorkspacePreview(workDir)
		if err != nil {
			t.Fatal(err)
		}
		defer preview.close()

		client, tr := newClient()
		defer tr.CloseIdleConnections()

		resp, err := client.Get(preview.baseURL + "leak.txt")
		if err != nil {
			t.Fatalf("GET hardlink failed: %v", err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden && resp.StatusCode != http.StatusNotFound {
			t.Fatalf("hardlink status = %d, want 403 or 404 (body=%q)", resp.StatusCode, string(body))
		}
		if strings.Contains(string(body), secretBody) {
			t.Fatalf("hardlink leaked outside secret bytes: %q", string(body))
		}
	})

	t.Run("direct_fifo_and_toctou_race_no_hang", func(t *testing.T) {
		workDir := t.TempDir()
		staging := t.TempDir()
		directFIFO := filepath.Join(workDir, "direct.html")
		if !createTestFIFO3525(t, directFIFO) {
			return
		}
		preview, err := openWorkspacePreview(workDir)
		if err != nil {
			t.Fatal(err)
		}
		defer preview.close()

		client, tr := newClient()
		defer tr.CloseIdleConnections()

		resp, err := client.Get(preview.baseURL + "direct.html")
		if err != nil {
			t.Fatalf("GET direct FIFO blocked or failed: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound && resp.StatusCode != http.StatusForbidden {
			t.Fatalf("direct FIFO status = %d, want 404 or 403", resp.StatusCode)
		}

		// Rapid TOCTOU race: swap race.html atomically between regular HTML and mkfifo.
		raceTarget := filepath.Join(workDir, "race.html")
		stop := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				tmp := filepath.Join(staging, fmt.Sprintf("preview-swap-%d", i%8))
				_ = os.Remove(tmp)
				if i%2 == 0 {
					if os.WriteFile(tmp, []byte("<h1>race-ok</h1>"), 0o600) == nil {
						_ = os.Rename(tmp, raceTarget)
					}
				} else {
					if makeRawFIFO3525(tmp) == nil {
						_ = os.Rename(tmp, raceTarget)
					}
				}
			}
		}()

		fastClient := &http.Client{Timeout: time.Second, Transport: tr}
		for iter := range 100 {
			r, reqErr := fastClient.Get(preview.baseURL + "race.html")
			if reqErr != nil {
				close(stop)
				wg.Wait()
				t.Fatalf("GET during FIFO TOCTOU race failed or hung at iter %d: %v", iter, reqErr)
			}
			body, _ := io.ReadAll(r.Body)
			_ = r.Body.Close()
			switch r.StatusCode {
			case http.StatusOK:
				if string(body) != "<h1>race-ok</h1>" {
					close(stop)
					wg.Wait()
					t.Fatalf("unexpected 200 body during race: %q", string(body))
				}
			case http.StatusNotFound, http.StatusForbidden:
			default:
				close(stop)
				wg.Wait()
				t.Fatalf("unexpected status during FIFO TOCTOU race: %d", r.StatusCode)
			}
		}
		close(stop)
		wg.Wait()
	})

	t.Run("benign_regular_files_served_200", func(t *testing.T) {
		workDir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(workDir, "sub"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(workDir, "index.html"), []byte("<h1>Hello Preview</h1>"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(workDir, "app.js"), []byte("console.log('ok');"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(workDir, "sub", "style.css"), []byte("body{margin:0}"), 0o600); err != nil {
			t.Fatal(err)
		}

		preview, err := openWorkspacePreview(workDir)
		if err != nil {
			t.Fatal(err)
		}
		defer preview.close()

		client, tr := newClient()
		defer tr.CloseIdleConnections()

		cases := []struct {
			rel  string
			body string
			ct   string
		}{
			{"index.html", "<h1>Hello Preview</h1>", "text/html"},
			{"app.js", "console.log('ok');", "text/javascript"},
			{"sub/style.css", "body{margin:0}", "text/css"},
		}
		for _, tc := range cases {
			resp, err := client.Get(preview.baseURL + tc.rel)
			if err != nil {
				t.Fatalf("GET %s: %v", tc.rel, err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK || string(body) != tc.body || !strings.Contains(resp.Header.Get("Content-Type"), tc.ct) {
				t.Fatalf("GET %s: status=%d ct=%q body=%q", tc.rel, resp.StatusCode, resp.Header.Get("Content-Type"), string(body))
			}
		}
	})
}

type ownedFDEntry3525 struct {
	fd     string
	target string
}

func canonicalTestRoots3525(roots ...string) []string {
	seen := make(map[string]struct{}, len(roots)*2)
	out := make([]string, 0, len(roots)*2)
	add := func(p string) {
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		if _, ok := seen[clean]; ok {
			return
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}
	for _, r := range roots {
		add(r)
		if resolved, err := filepath.EvalSymlinks(r); err == nil {
			add(resolved)
		}
	}
	return out
}

func targetWithinAnyRoot3525(target string, roots []string) bool {
	if target == "" {
		return false
	}
	trimmed := strings.TrimSuffix(target, " (deleted)")
	clean := filepath.Clean(trimmed)
	sep := string(filepath.Separator)
	for _, root := range roots {
		if clean == root {
			return true
		}
		if root == sep {
			if strings.HasPrefix(clean, sep) {
				return true
			}
			continue
		}
		if strings.HasPrefix(clean, root+sep) {
			return true
		}
	}
	return false
}

func scanOwnedFDsInDir3525(t *testing.T, fdDir string, roots []string) []ownedFDEntry3525 {
	t.Helper()
	entries, err := os.ReadDir(fdDir)
	if err != nil {
		t.Fatalf("os.ReadDir(%q): %v", fdDir, err)
	}
	var owned []ownedFDEntry3525
	for _, entry := range entries {
		linkPath := filepath.Join(fdDir, entry.Name())
		target, err := os.Readlink(linkPath)
		if err != nil {
			// Ignore descriptors closed concurrently, including os.ReadDir's own FD
			// and unrelated background sockets torn down by earlier tests.
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			t.Fatalf("os.Readlink(%q): %v", linkPath, err)
		}
		if targetWithinAnyRoot3525(target, roots) {
			owned = append(owned, ownedFDEntry3525{
				fd:     entry.Name(),
				target: target,
			})
		}
	}
	return owned
}

func openOwnedFDs3525(t *testing.T, roots []string) ([]ownedFDEntry3525, bool) {
	t.Helper()
	if runtime.GOOS != "linux" {
		return nil, false
	}
	return scanOwnedFDsInDir3525(t, "/proc/self/fd", roots), true
}

func leakedOwnedFDs3525(before, after []ownedFDEntry3525) []ownedFDEntry3525 {
	remaining := make(map[string]int, len(before))
	for _, entry := range before {
		remaining[entry.target]++
	}
	var leaked []ownedFDEntry3525
	for _, entry := range after {
		if remaining[entry.target] > 0 {
			remaining[entry.target]--
			continue
		}
		leaked = append(leaked, entry)
	}
	return leaked
}

func formatOwnedFDs3525(entries []ownedFDEntry3525) string {
	parts := make([]string, 0, len(entries))
	for _, entry := range entries {
		parts = append(parts, fmt.Sprintf("fd=%s->%q", entry.fd, entry.target))
	}
	return strings.Join(parts, ", ")
}

func TestSecurity3525ScopedFDLeakHelpers(t *testing.T) {
	ws := t.TempDir()
	wsSym := t.TempDir()
	victim := t.TempDir()
	unrelated := t.TempDir()

	roots := canonicalTestRoots3525(ws, wsSym, victim)

	// Verify path matching handles exact roots, nested files, unlinked targets,
	// non-path sockets, and sibling prefix lookalikes.
	if !targetWithinAnyRoot3525(ws, roots) {
		t.Fatalf("expected root %q to match %v", ws, roots)
	}
	if !targetWithinAnyRoot3525(filepath.Join(ws, ".linger", "browser-output", "s", "snap-0.yml"), roots) {
		t.Fatalf("expected nested ws path to match %v", roots)
	}
	if !targetWithinAnyRoot3525(filepath.Join(ws, "shot-0.jpeg")+" (deleted)", roots) {
		t.Fatalf("expected deleted ws target to match %v", roots)
	}
	if !targetWithinAnyRoot3525(filepath.Join(wsSym, ".linger"), roots) {
		t.Fatalf("expected wsSym target to match %v", roots)
	}
	if !targetWithinAnyRoot3525(filepath.Join(victim, "secret.txt"), roots) {
		t.Fatalf("expected victim target to match %v", roots)
	}
	if targetWithinAnyRoot3525(ws+"0"+string(filepath.Separator)+"escape.txt", roots) {
		t.Fatalf("sibling prefix %q must not match root %q", ws+"0", ws)
	}
	if targetWithinAnyRoot3525("socket:[12345]", roots) {
		t.Fatalf("socket pseudo-target must not match test roots")
	}

	// Verify symlink directory scanning scopes only to test-owned roots and
	// ignores unrelated FDs opening or closing in the same process.
	fdDir := t.TempDir()
	indexFile := filepath.Join(ws, "index.html")
	otherFile := filepath.Join(unrelated, "other.txt")
	if err := os.WriteFile(indexFile, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(otherFile, []byte("other"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(ws, filepath.Join(fdDir, "8")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(otherFile, filepath.Join(fdDir, "9")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(otherFile, filepath.Join(fdDir, "10")); err != nil {
		t.Fatal(err)
	}

	before := scanOwnedFDsInDir3525(t, fdDir, roots)
	if len(before) != 1 {
		t.Fatalf("before owned FDs = %d (%s), want 1", len(before), formatOwnedFDs3525(before))
	}

	// Simulate unrelated background FDs closing (negative process-wide delta).
	if err := os.Remove(filepath.Join(fdDir, "9")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(fdDir, "10")); err != nil {
		t.Fatal(err)
	}
	afterClose := scanOwnedFDsInDir3525(t, fdDir, roots)
	if leaked := leakedOwnedFDs3525(before, afterClose); len(leaked) != 0 {
		t.Fatalf("unexpected leak after unrelated FD closes: %s", formatOwnedFDs3525(leaked))
	}

	// Simulate a single leaked confined file FD while total process-wide FD count
	// is still lower than before (2 total FDs vs 3 initially).
	if err := os.Symlink(indexFile, filepath.Join(fdDir, "11")); err != nil {
		t.Fatal(err)
	}
	afterSingleLeak := scanOwnedFDsInDir3525(t, fdDir, roots)
	if leaked := leakedOwnedFDs3525(before, afterSingleLeak); len(leaked) != 1 {
		t.Fatalf("leaked owned FDs after file leak = %d (%s), want 1", len(leaked), formatOwnedFDs3525(leaked))
	}

	// Simulate a duplicate leaked FD to the same root directory held by previewRoot.
	if err := os.Symlink(ws, filepath.Join(fdDir, "12")); err != nil {
		t.Fatal(err)
	}
	afterDupRootLeak := scanOwnedFDsInDir3525(t, fdDir, roots)
	if leaked := leakedOwnedFDs3525(before, afterDupRootLeak); len(leaked) != 2 {
		t.Fatalf("leaked owned FDs after duplicate root leak = %d (%s), want 2", len(leaked), formatOwnedFDs3525(leaked))
	}
}

func TestSecurity3525ZeroFDLeak(t *testing.T) {
	// Verify repeated benign and rejected calls across all 4 confined paths do
	// not leak file descriptors referencing this test's temp roots. On Linux,
	// inspect /proc/self/fd symlink targets so unrelated background FDs opening
	// or closing in the test binary cannot flake the check; elsewhere fall back
	// to positive-only process FD count growth.
	ws := t.TempDir()
	victim := t.TempDir()
	const sessionID = "fdcheck3525"
	output := filepath.Join(ws, ".linger", "browser-output", sessionID)
	if err := os.MkdirAll(output, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "index.html"), []byte("<p>ok</p>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "nested", "app.js"), []byte("export const a=1;"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideSecret := filepath.Join(victim, "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("SECRET_FD_CHECK"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outsideSecret, filepath.Join(ws, "hardlink.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outsideSecret, filepath.Join(output, "hardlink.yml")); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outsideSecret, filepath.Join(output, "hardlink.jpeg")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(output, "sym.jpeg")); err != nil {
		t.Fatal(err)
	}
	hasFIFO := createTestFIFO3525(t, filepath.Join(output, "fifo.yml"))
	if hasFIFO {
		createTestFIFO3525(t, filepath.Join(ws, "pipe.html"))
	}

	wsSym := t.TempDir()
	if err := os.Symlink(victim, filepath.Join(wsSym, ".linger")); err != nil {
		t.Fatal(err)
	}
	symOutput := filepath.Join(wsSym, ".linger", "browser-output", sessionID)

	previewRoot, err := os.OpenRoot(ws)
	if err != nil {
		t.Fatal(err)
	}
	defer previewRoot.Close()
	preview := &workspacePreview{
		rootReal: ws,
		root:     previewRoot,
		prefix:   "/preview/tok3525/",
	}

	roots := canonicalTestRoots3525(ws, wsSym, victim)
	beforeOwnedFDs, scopedSupported := openOwnedFDs3525(t, roots)
	var beforeFDs int
	if scopedSupported {
		if len(beforeOwnedFDs) == 0 {
			t.Fatalf("expected open previewRoot FD under %v in /proc/self/fd, found none", roots)
		}
	} else {
		var countSupported bool
		beforeFDs, countSupported = openFDCount3525(t)
		if !countSupported {
			return
		}
	}

	for i := range 25 {
		// 1. P1-1 inlineSnapshot: benign + hardlink + FIFO + ancestor symlink.
		benignSnap := filepath.Join(output, fmt.Sprintf("snap-%d.yml", i))
		if err := os.WriteFile(benignSnap, []byte("- heading \"FD\"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = inlineSnapshot(marshalSnapshotToolResult3525(t, fmt.Sprintf(".linger/browser-output/%s/snap-%d.yml", sessionID, i)), ws, output)
		_ = inlineSnapshot(marshalSnapshotToolResult3525(t, ".linger/browser-output/"+sessionID+"/hardlink.yml"), ws, output)
		_ = inlineSnapshot(marshalSnapshotToolResult3525(t, ".linger/browser-output/"+sessionID+"/fifo.yml"), ws, output)
		_ = inlineSnapshot(marshalSnapshotToolResult3525(t, ".linger/browser-output/"+sessionID+"/page.yml"), wsSym, symOutput)

		// 2. P1-2 removeConfinedBrowserOutputFile: benign + symlink + hardlink + ancestor symlink.
		benignShot := filepath.Join(output, fmt.Sprintf("shot-%d.jpeg", i))
		if err := os.WriteFile(benignShot, []byte("jpeg"), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = removeConfinedBrowserOutputFile(ws, output, fmt.Sprintf(".linger/browser-output/%s/shot-%d.jpeg", sessionID, i), ".jpeg")
		_ = removeConfinedBrowserOutputFile(ws, output, ".linger/browser-output/"+sessionID+"/sym.jpeg", ".jpeg")
		_ = removeConfinedBrowserOutputFile(ws, output, ".linger/browser-output/"+sessionID+"/hardlink.jpeg", ".jpeg")
		_ = removeConfinedBrowserOutputFile(wsSym, symOutput, ".linger/browser-output/"+sessionID+"/shot.jpeg", ".jpeg")

		// 3. P1-3 ensureConfinedBrowserOutputDir: benign + symlink rejection.
		if err := ensureConfinedBrowserOutputDir(ws, output); err != nil {
			t.Fatalf("ensureConfinedBrowserOutputDir benign iter %d: %v", i, err)
		}
		if err := ensureConfinedBrowserOutputDir(wsSym, symOutput); err == nil {
			t.Fatalf("ensureConfinedBrowserOutputDir symlink iter %d unexpectedly succeeded", i)
		}

		// 4. P1-4 workspacePreview.serveHTTP: benign root, benign nested, hardlink, FIFO.
		for _, target := range []string{"index.html", "nested/app.js", "hardlink.txt", "pipe.html"} {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, preview.prefix+target, nil)
			preview.serveHTTP(rec, req)
		}
	}

	if scopedSupported {
		afterOwnedFDs, _ := openOwnedFDs3525(t, roots)
		if leaked := leakedOwnedFDs3525(beforeOwnedFDs, afterOwnedFDs); len(leaked) > 0 {
			t.Fatalf("FD leak detected across confined paths: before=%d after=%d leaked=%s",
				len(beforeOwnedFDs), len(afterOwnedFDs), formatOwnedFDs3525(leaked))
		}
		return
	}

	afterFDs, _ := openFDCount3525(t)
	if delta := afterFDs - beforeFDs; delta > 0 {
		t.Fatalf("FD leak detected across confined paths: before=%d after=%d delta=%d", beforeFDs, afterFDs, delta)
	}
}
