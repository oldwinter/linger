package herdrcore

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// Conversation is a bounded display projection. Native records, instructions,
// reasoning, environment and session paths never cross the owner boundary.
type Conversation struct {
	Agent   string              `json:"agent"`
	Entries []ConversationEntry `json:"entries"`
}

// ConversationEntry is a visible message, tool invocation, code snippet or
// patch. ID is stable across reads while the session file is append-only.
type ConversationEntry struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	Name      string `json:"name,omitempty"`
	Result    string `json:"result,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

// BlockedPrompt identifies a single question, including when a second
// dialog appears in the same turn on the same terminal.
type BlockedPrompt struct {
	CreatedMS uint64 `json:"created_ms"`
	Turn      uint64 `json:"turn"`
	StatusMS  uint64 `json:"status_ms"`
}

// Matches reports whether the terminal is still waiting on this exact prompt.
func (prompt BlockedPrompt) Matches(term Terminal) bool {
	return term.State == TerminalStateLive && term.Status != nil && term.Status.State == StatusBlocked &&
		term.CreatedMS == prompt.CreatedMS && term.Turn == prompt.Turn &&
		term.StatusMS != nil && *term.StatusMS == prompt.StatusMS
}

const (
	conversationTail    = 512 << 10
	maxConversationTail = 4 << 20
)

var claudeProjectUnsafe = regexp.MustCompile("[^a-zA-Z0-9]")

// ReadConversation only follows a session ID or an open rollout belonging to
// this terminal. Two panes may be working in the same folder at the same time.
func ReadConversation(ctx context.Context, home string, term Terminal) *Conversation {
	if ctx.Err() != nil || strings.Contains(term.Address, "/") || !filepath.IsAbs(term.Cwd) {
		return nil
	}
	agent, id := terminalAgent(term)
	cwd := term.Cwd
	if fg := term.Foreground; fg != nil && filepath.IsAbs(fg.Cwd) {
		// The assistant may have resolved a symlink in the launch directory.
		cwd = fg.Cwd
	}
	var dir, project, name string
	switch agent {
	case "claude":
		dir = filepath.Join(".claude", "projects")
		project = claudeProjectUnsafe.ReplaceAllString(cwd, "-")
		if id == "" && term.Foreground != nil && term.Foreground.PID > 0 {
			id = claudeSession(home, term.Foreground.PID, cwd)
		}
		if !validSessionID(id) {
			return nil
		}
		name = id + ".jsonl"
	case "pi":
		if !validSessionID(id) {
			return nil
		}
		dir = filepath.Join(".pi", "agent", "sessions")
		project = "--" + strings.NewReplacer("/", "-", "\\", "-", ":", "-").Replace(strings.TrimLeft(cwd, "/\\")) + "--"
	case "codex":
		if term.Foreground == nil || term.Foreground.PID <= 0 {
			return nil
		}
		dir = filepath.Join(".codex", "sessions")
		name = openRollout(ctx, filepath.Join(home, dir), term.Foreground.PID)
	default:
		return nil
	}
	root := sessionRoot(home, dir)
	if root == nil {
		return nil
	}
	defer root.Close()
	if project != "" {
		if info, err := root.Lstat(project); err != nil || !info.IsDir() {
			return nil
		}
	}
	if agent == "pi" {
		name = uniqueSessionFile(root, project, "_"+id+".jsonl")
	}
	if name == "" || ctx.Err() != nil {
		return nil
	}
	f := openSession(root, filepath.Join(project, name))
	if f == nil {
		return nil
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() == 0 {
		return nil
	}
	// Read a fixed snapshot; a writer may be appending a partial last record.
	// Include the preceding byte so a record starting exactly at the
	// window boundary survives. Pass its absolute byte position to the parser.
	// Grow only when an oversized record or a non-display tail hides all turns.
	for window := int64(conversationTail); window <= maxConversationTail && ctx.Err() == nil; window *= 2 {
		start := max(0, info.Size()-window-1)
		tail := make([]byte, info.Size()-start)
		if _, err := f.ReadAt(tail, start); err != nil {
			return nil
		}
		if start > 0 {
			_, tail, _ = bytes.Cut(tail, []byte{'\n'})
		}
		got := projectConversation(ctx, agent, tail, info.Size()-int64(len(tail)))
		if got != nil || start == 0 {
			return got
		}
	}
	return nil
}

// ReportsCodingAssistant gives relay clients the launch/foreground hint
// without exposing the command line or session ID.
func ReportsCodingAssistant(term Terminal) bool {
	agent, _ := terminalAgent(term)
	return agent == "claude" || agent == "codex" || agent == "pi"
}

func terminalAgent(term Terminal) (string, string) {
	argv := term.Argv
	// hc stores line launches as [shell, -c, line]. Only accept the exact
	// launcher form, never interpret arbitrary shell syntax.
	if len(argv) == 3 && (argv[1] == "-c" || argv[1] == "-lc") {
		argv = strings.Fields(argv[2])
		if len(argv) != 3 || argv[1] != "--session-id" {
			argv = nil
		}
	}
	agent := ""
	if len(argv) > 0 {
		agent = strings.TrimSuffix(filepath.Base(argv[0]), ".exe")
	}
	if fg := term.Foreground; fg != nil {
		name := strings.TrimSuffix(filepath.Base(fg.Name), ".exe")
		if name == "claude" || name == "pi" || name == "codex" {
			if name != agent || len(argv) < 2 {
				argv = fg.Argv
			}
			agent = name
		} else if name != "node" && name != "bun" &&
			(term.PID == nil || int64(*term.PID) != int64(fg.PID)) {
			// Native Claude installations can report a version as the
			// executable name. Trust the launch argv only for the same PID.
			agent, argv = "", nil
		}
	}
	if term.Status != nil {
		switch strings.ToLower(term.Status.App) {
		case "claude", "claude-code", "claude code":
			agent = "claude"
		case "codex", "pi":
			agent = strings.ToLower(term.Status.App)
		}
	}
	for i, arg := range argv {
		if i+1 < len(argv) && (arg == "--session-id" || (agent == "claude" && arg == "--resume") || (agent == "pi" && arg == "--session")) {
			return agent, argv[i+1]
		}
	}
	return agent, ""
}

func validSessionID(id string) bool {
	return len(id) == 36 && uuid.Validate(id) == nil
}

// Pin the container below the trusted home, never a project supplied by a
// session. Both directory enumeration and file opens stay below this root.
func sessionRoot(home, dir string) *os.Root {
	base, err := os.OpenRoot(home)
	if err != nil {
		return nil
	}
	defer base.Close()
	info, err := base.Lstat(dir)
	if err != nil || !info.IsDir() {
		return nil
	}
	root, err := base.OpenRoot(dir)
	if err != nil {
		return nil
	}
	if actual, err := root.Stat("."); err != nil || !os.SameFile(info, actual) {
		_ = root.Close()
		return nil
	}
	return root
}

func openSession(root *os.Root, name string) *os.File {
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	f, err := root.Open(name)
	if err != nil {
		return nil
	}
	if actual, err := f.Stat(); err != nil || !os.SameFile(info, actual) {
		_ = f.Close()
		return nil
	}
	return f
}

func claudeSession(home string, pid int32, cwd string) string {
	root := sessionRoot(home, filepath.Join(".claude", "sessions"))
	if root == nil {
		return ""
	}
	defer root.Close()
	f := openSession(root, strconv.Itoa(int(pid))+".json")
	if f == nil {
		return ""
	}
	defer f.Close()
	var meta struct {
		SessionID string
		Cwd       string
		PID       int32
	}
	if json.NewDecoder(io.LimitReader(f, 16<<10)).Decode(&meta) != nil || meta.PID != pid || meta.Cwd != cwd {
		return ""
	}
	return meta.SessionID
}

func uniqueSessionFile(root *os.Root, project, suffix string) string {
	f, err := root.Open(project)
	if err != nil {
		return ""
	}
	defer f.Close()
	names, err := f.Readdirnames(4097)
	if err != nil || len(names) > 4096 {
		return ""
	}
	match := ""
	for _, name := range names {
		if strings.HasSuffix(name, suffix) {
			if match != "" {
				return ""
			}
			match = name
		}
	}
	return match
}

// The Codex CLI keeps its JSONL writer open. Match exactly one file held by
// the foreground PID instead of guessing from timestamps or scanning history.
func openRollout(ctx context.Context, dir string, pid int32) string {
	var paths []string
	pidText := strconv.Itoa(int(pid))
	switch runtime.GOOS {
	case "darwin":
		cmd := exec.Command("/usr/sbin/lsof", "-nP", "-p", pidText, "-F0n")
		var output bytes.Buffer
		cmd.Stdout = &output
		if process.Run(ctx, cmd, 250*time.Millisecond) != nil {
			return ""
		}
		paths = lsofPaths(output.String())
	case "linux":
		fdDir := filepath.Join("/proc", pidText, "fd")
		files, err := os.ReadDir(fdDir)
		if err != nil || len(files) > 4096 {
			return ""
		}
		for _, file := range files {
			if ctx.Err() != nil {
				return ""
			}
			if name, err := os.Readlink(filepath.Join(fdDir, file.Name())); err == nil {
				paths = append(paths, name)
			}
		}
	}
	match := ""
	for _, path := range paths {
		if !strings.HasPrefix(filepath.Base(path), "rollout-") || !strings.HasSuffix(path, ".jsonl") {
			continue
		}
		name, err := filepath.Rel(dir, path)
		if err != nil || !filepath.IsLocal(name) {
			continue
		}
		if match != "" && name != match {
			return ""
		}
		match = name
	}
	return match
}

func lsofPaths(output string) []string {
	var paths []string
	for field := range strings.SplitSeq(output, "\x00") {
		if name, ok := strings.CutPrefix(field, "n/"); ok {
			paths = append(paths, "/"+name)
		}
	}
	return paths
}
