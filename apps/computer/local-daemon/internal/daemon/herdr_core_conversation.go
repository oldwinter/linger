package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

func (d *Daemon) getHerdrCoreTranscript() *transcript.Engine {
	d.herdrCoreMu.Lock()
	defer d.herdrCoreMu.Unlock()
	if d.herdrCoreTranscript == nil {
		home, _ := os.UserHomeDir()
		overrideStateDir := ""
		xdgState := strings.TrimSpace(os.Getenv("XDG_STATE_HOME"))
		if xdgState == "" && d.stateDirectory != "" {
			overrideStateDir = filepath.Join(d.stateDirectory, "herdr-core")
		}
		d.herdrCoreTranscript = transcript.NewEngine(transcript.EngineOptions{
			HomeDir:      home,
			AgyHomeDir:   d.antigravityHome,
			StateDir:     overrideStateDir,
			XDGStateHome: xdgState,
			Now:          d.now,
			RemoteSource: &daemonRemoteMirrorSource{daemon: d},
		})
	}
	return d.herdrCoreTranscript
}

func (d *Daemon) recordHerdrCoreLaunch(term herdrcore.Terminal) {
	eng := d.getHerdrCoreTranscript()
	if eng == nil {
		return
	}
	tc := herdrcore.TerminalContextFromTerminal(term)
	agent, sid := transcript.DetectAgent(tc, nil)
	if agent == "" {
		return
	}
	var pid int32
	if term.Foreground != nil && term.Foreground.PID > 0 {
		pid = term.Foreground.PID
	} else if term.PID != nil {
		pid = int32(*term.PID)
	}
	eng.RecordLaunch(transcript.LaunchMetadata{
		Address:   term.Address,
		Agent:     agent,
		SessionID: sid,
		Cwd:       term.Cwd,
		PID:       pid,
		CreatedMS: term.CreatedMS,
	})
}

func (d *Daemon) herdrCoreImageURLBase(localControl bool) string {
	if localControl || d.computerID == "" {
		return "/herdr-core/image"
	}
	return fmt.Sprintf("/api/v1/computers/%s/herdr-core/image", d.computerID)
}

func (d *Daemon) herdrCoreConversation(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Address  string `json:"address"`
		Terminal string `json:"terminal"`
		Before   *int64 `json:"before"`
		Since    *int64 `json:"since"`
		Limit    int    `json:"limit"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid conversation arguments"}
	}
	address := firstAddress(req.Address, req.Terminal)
	if address == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "address is required"}
	}
	if req.Before != nil && *req.Before < 0 {
		return map[string]any{"status": "invalid_arguments", "detail": "before must be >= 0"}
	}
	if req.Since != nil && *req.Since < 0 {
		return map[string]any{"status": "invalid_arguments", "detail": "since must be >= 0"}
	}
	if req.Limit < 0 || req.Limit > 200 {
		return map[string]any{"status": "invalid_arguments", "detail": "limit must be between 1 and 200"}
	}

	page, errResult := d.readTerminalConversationV2(ctx, address, transcript.PageOptions{
		Before:       req.Before,
		Since:        req.Since,
		Limit:        req.Limit,
		ImageURLBase: d.herdrCoreImageURLBase(false),
	})
	if errResult != nil {
		return errResult
	}
	return conversationPageToMap(page)
}

func (d *Daemon) herdrCoreConversationSubagent(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Address  string `json:"address"`
		Terminal string `json:"terminal"`
		ToolID   string `json:"tool_id"`
		Before   *int64 `json:"before"`
		Limit    int    `json:"limit"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid conversation_subagent arguments"}
	}
	address := firstAddress(req.Address, req.Terminal)
	toolID := strings.TrimSpace(req.ToolID)
	if address == "" || toolID == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "address and tool_id are required"}
	}
	if !transcript.ValidToolIDPattern.MatchString(toolID) || strings.Contains(toolID, "..") {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid tool_id"}
	}
	if req.Before != nil && *req.Before < 0 {
		return map[string]any{"status": "invalid_arguments", "detail": "before must be >= 0"}
	}
	if req.Limit < 0 || req.Limit > 200 {
		return map[string]any{"status": "invalid_arguments", "detail": "limit must be between 1 and 200"}
	}

	page, errResult := d.readTerminalSubagentV2(ctx, address, toolID, transcript.PageOptions{
		Before:       req.Before,
		Limit:        req.Limit,
		ImageURLBase: d.herdrCoreImageURLBase(false),
	})
	if errResult != nil {
		return errResult
	}
	return conversationPageToMap(page)
}

func (d *Daemon) herdrCoreImage(_ context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Name string `json:"name"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid image arguments"}
	}
	name := strings.TrimSpace(req.Name)
	if !transcript.IsValidImageName(name) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid image name"}
	}
	data, mime, err := d.ReadHerdrCoreImage(name)
	if err != nil {
		if errors.Is(err, transcript.ErrInvalidImageName) {
			return map[string]any{"status": "invalid_arguments", "detail": "Invalid image name"}
		}
		if errors.Is(err, os.ErrNotExist) {
			return map[string]any{"status": "not_found", "detail": "Image not found"}
		}
		return map[string]any{"status": "not_found", "detail": "Image unavailable"}
	}
	return map[string]any{
		"name":        name,
		"mime":        mime,
		"data_base64": base64.StdEncoding.EncodeToString(data),
	}
}

func (d *Daemon) readTerminalConversationV2(ctx context.Context, address string, opts transcript.PageOptions) (transcript.ConversationPage, map[string]any) {
	client := d.resolveHerdrCoreClient(false)
	if client == nil {
		return transcript.ConversationPage{}, map[string]any{"status": herdrcore.AnswerUnavailable, "detail": "herdr-core is not installed on this Computer"}
	}
	term, err := client.TerminalGet(ctx, herdrcore.TerminalGetParams{Terminal: address})
	if err != nil {
		return transcript.ConversationPage{}, herdrCoreErrorResult(err, false)
	}
	page, err := d.getHerdrCoreTranscript().ReadConversation(ctx, herdrcore.TerminalContextFromTerminal(term), opts)
	if err != nil {
		return transcript.ConversationPage{Supported: false, Items: []transcript.Item{}}, nil
	}
	return page, nil
}

func (d *Daemon) readTerminalSubagentV2(ctx context.Context, address, toolID string, opts transcript.PageOptions) (transcript.ConversationPage, map[string]any) {
	client := d.resolveHerdrCoreClient(false)
	if client == nil {
		return transcript.ConversationPage{}, map[string]any{"status": herdrcore.AnswerUnavailable, "detail": "herdr-core is not installed on this Computer"}
	}
	term, err := client.TerminalGet(ctx, herdrcore.TerminalGetParams{Terminal: address})
	if err != nil {
		return transcript.ConversationPage{}, herdrCoreErrorResult(err, false)
	}
	page, err := d.getHerdrCoreTranscript().ReadSubagent(ctx, herdrcore.TerminalContextFromTerminal(term), toolID, opts)
	if err != nil {
		if errors.Is(err, transcript.ErrInvalidToolID) {
			return transcript.ConversationPage{}, map[string]any{"status": "invalid_arguments", "detail": "Invalid tool_id"}
		}
		return transcript.ConversationPage{Supported: false, Items: []transcript.Item{}}, nil
	}
	return page, nil
}

// TerminalConversationV2 serves the local control socket GET /herdr-core/conversation/v2.
func (d *Daemon) TerminalConversationV2(ctx context.Context, address string, before, since *int64, limit int) (any, error) {
	page, errMap := d.readTerminalConversationV2(ctx, address, transcript.PageOptions{
		Before:       before,
		Since:        since,
		Limit:        limit,
		ImageURLBase: d.herdrCoreImageURLBase(true),
	})
	if errMap != nil {
		detail, _ := errMap["detail"].(string)
		return nil, errors.New(detail)
	}
	return page, nil
}

// TerminalSubagentConversation serves the local control socket GET /herdr-core/conversation/subagent.
func (d *Daemon) TerminalSubagentConversation(ctx context.Context, address, toolID string, before *int64, limit int) (any, error) {
	page, errMap := d.readTerminalSubagentV2(ctx, address, toolID, transcript.PageOptions{
		Before:       before,
		Limit:        limit,
		ImageURLBase: d.herdrCoreImageURLBase(true),
	})
	if errMap != nil {
		detail, _ := errMap["detail"].(string)
		return nil, errors.New(detail)
	}
	return page, nil
}

// ReadHerdrCoreImage reads one strictly validated content-addressed image from ImageStore.
func (d *Daemon) ReadHerdrCoreImage(name string) ([]byte, string, error) {
	store := d.getHerdrCoreTranscript().ImageStore()
	if store == nil {
		return nil, "", os.ErrNotExist
	}
	return store.Read(name)
}

// StreamTerminalConversation streams v2 transcript events at ~350ms cadence for
// both the local control socket and outbound Runner Gateway conversation streams.
func (d *Daemon) StreamTerminalConversation(
	ctx context.Context,
	address string,
	fromOffset int64,
	localControl bool,
	emit func(eventType string, data any) error,
) error {
	client := d.resolveHerdrCoreClient(false)
	if client == nil {
		return errors.New("herdr-core is not installed on this Computer")
	}
	getCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	term, err := client.TerminalGet(getCtx, herdrcore.TerminalGetParams{Terminal: address})
	cancel()
	if err != nil {
		return err
	}
	eng := d.getHerdrCoreTranscript()
	return eng.Stream(ctx, herdrcore.TerminalContextFromTerminal(term), transcript.StreamOptions{
		FromOffset:   fromOffset,
		ImageURLBase: d.herdrCoreImageURLBase(localControl),
		Interval:     transcript.DefaultStreamInterval,
		ResolveTerminal: func(pollCtx context.Context) (transcript.TerminalContext, bool) {
			c := d.resolveHerdrCoreClient(false)
			if c == nil {
				return transcript.TerminalContext{}, false
			}
			rCtx, rCancel := context.WithTimeout(pollCtx, 1500*time.Millisecond)
			t, err := c.TerminalGet(rCtx, herdrcore.TerminalGetParams{Terminal: address})
			rCancel()
			if err != nil {
				return transcript.TerminalContext{}, false
			}
			return herdrcore.TerminalContextFromTerminal(t), true
		},
	}, func(ev transcript.StreamEvent) error {
		return emit(ev.Type, ev.Data)
	})
}

func conversationPageToMap(v any) map[string]any {
	raw, err := json.Marshal(v)
	if err != nil {
		return map[string]any{"supported": false, "start": 0, "end": 0, "has_more": false, "items": []any{}}
	}
	var out map[string]any
	if json.Unmarshal(raw, &out) != nil {
		return map[string]any{"supported": false, "start": 0, "end": 0, "has_more": false, "items": []any{}}
	}
	return out
}

// daemonRemoteMirrorSource pulls bounded read-only transcript chunks from a
// remote herdr-core machine using machine.exec + file.read without modifying
// any files on the remote host.
type daemonRemoteMirrorSource struct {
	daemon *Daemon
}

func (s *daemonRemoteMirrorSource) FetchRemoteChunk(
	ctx context.Context,
	machine string,
	term transcript.TerminalContext,
	fromOffset int64,
	maxBytes int64,
) (transcript.RemoteChunk, error) {
	client := s.daemon.resolveHerdrCoreClient(false)
	if client == nil {
		return transcript.RemoteChunk{}, errors.New("herdr-core unavailable")
	}
	agent, sid := transcript.DetectAgent(term, nil)
	if agent == "" {
		return transcript.RemoteChunk{}, nil
	}
	if maxBytes <= 0 || maxBytes > 4<<20 {
		maxBytes = 4 << 20
	}
	// Resolve remote session path and read bounded chunk [fromOffset, fromOffset+maxBytes)
	// strictly read-only via python3 on the remote machine.
	script := `import os, sys, json, base64, glob, re
agent, cwd, sid, offset, limit = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
home = os.path.expanduser("~")
path = ""
if agent == "claude" and cwd:
    proj = re.sub(r"[^a-zA-Z0-9]", "-", cwd)
    d = os.path.join(home, ".claude", "projects", proj)
    if sid and os.path.isfile(os.path.join(d, sid + ".jsonl")):
        path = os.path.join(d, sid + ".jsonl")
    elif os.path.isdir(d):
        fs = sorted(glob.glob(os.path.join(d, "*.jsonl")), key=os.path.getmtime, reverse=True)
        path = fs[0] if fs else ""
elif agent in ("pi", "omp") and cwd:
    proj = "--" + cwd.lstrip("/\\").replace("/", "-").replace("\\", "-").replace(":", "-") + "--"
    for base in (".omp" if agent == "omp" else ".pi", ".pi"):
        d = os.path.join(home, base, "agent", "sessions", proj)
        if os.path.isdir(d):
            fs = sorted(glob.glob(os.path.join(d, ("*_" + sid + ".jsonl") if sid else "*.jsonl")), key=os.path.getmtime, reverse=True)
            if fs:
                path = fs[0]
                break
elif agent == "codex":
    fs = sorted(glob.glob(os.path.join(home, ".codex", "sessions", "*", "*", "*", "rollout-*.jsonl")), key=os.path.getmtime, reverse=True)
    path = fs[0] if fs else ""
if not path or not os.path.isfile(path) or os.path.islink(path):
    print(json.dumps({"ok": False}))
    sys.exit(0)
st = os.stat(path)
reset = offset > st.st_size
read_from = 0 if reset else offset
with open(path, "rb") as f:
    f.seek(read_from)
    data = f.read(limit)
print(json.dumps({"ok": True, "path": path, "size": st.st_size, "offset": read_from, "reset": reset, "b64": base64.b64encode(data).decode("ascii")}))
`
	timeout := 3.0
	res, err := client.MachineExec(ctx, herdrcore.MachineExecParams{
		On:      &machine,
		Argv:    []string{"python3", "-c", script, agent, term.Cwd, sid, fmt.Sprintf("%d", max(int64(0), fromOffset)), fmt.Sprintf("%d", maxBytes)},
		Timeout: &timeout,
	})
	if err != nil || (res.Code != nil && *res.Code != 0) {
		return transcript.RemoteChunk{}, err
	}
	var payload struct {
		OK     bool   `json:"ok"`
		Path   string `json:"path"`
		Size   int64  `json:"size"`
		Offset int64  `json:"offset"`
		Reset  bool   `json:"reset"`
		B64    string `json:"b64"`
	}
	if unmarshalErr := json.Unmarshal([]byte(strings.TrimSpace(res.Stdout)), &payload); unmarshalErr != nil {
		return transcript.RemoteChunk{}, unmarshalErr
	}
	if !payload.OK {
		return transcript.RemoteChunk{}, nil
	}
	raw, err := base64.StdEncoding.DecodeString(payload.B64)
	if err != nil {
		return transcript.RemoteChunk{}, err
	}
	return transcript.RemoteChunk{
		Agent:      agent,
		SessionID:  sid,
		RemotePath: payload.Path,
		Offset:     payload.Offset,
		TotalSize:  payload.Size,
		Data:       raw,
		Reset:      payload.Reset,
	}, nil
}
