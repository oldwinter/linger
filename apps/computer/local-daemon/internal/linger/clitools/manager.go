package clitools

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// A cancellable global mutex keeps Homebrew cellar mutations serialized,
// including while an earlier operation is being cancelled.
var brewMu = make(chan struct{}, 1)

const (
	jobTimeout   = 5 * time.Minute
	maxCompleted = 32
	maxLines     = 200
	maxBytes     = 64 << 10
)

// Error carries a stable control error code and a safe public message.
type Error struct{ Code, Message string }

func (e *Error) Error() string { return e.Message }

var (
	invalid  = &Error{"INVALID_REQUEST", "Invalid CLI tool, action or installer."}
	missing  = &Error{"PACKAGE_MANAGER_MISSING", "No supported package manager is available."}
	denied   = &Error{"AIRGAP_BLOCKED", "Air-Gapped Mode blocks package changes, including removal."}
	notFound = &Error{"CLI_TOOL_JOB_NOT_FOUND", "CLI tool job not found."}
)

// Request identifies a catalog mutation and an optional installer preference.
type Request struct {
	ToolID    string `json:"tool_id"`
	Action    string `json:"action"`
	Installer string `json:"installer,omitempty"`
}

// Started is the immediate receipt for an asynchronous package job.
type Started struct {
	JobID string `json:"job_id"`
	Request
	CommandPreview string    `json:"command_preview"`
	Status         string    `json:"status"`
	StartedAt      time.Time `json:"started_at"`
}

// Job contains a job snapshot and the retained log lines since the requested cursor.
type Job struct {
	Started
	ExitCode     *int       `json:"exit_code,omitempty"`
	FinishedAt   *time.Time `json:"finished_at,omitempty"`
	LogLines     []string   `json:"log_lines"`
	NextCursor   int        `json:"next_cursor"`
	Truncated    bool       `json:"truncated,omitempty"`
	ErrorCode    string     `json:"error_code,omitempty"`
	ErrorMessage string     `json:"error_message,omitempty"`
}
type runningJob struct {
	Job
	bytes  int
	cancel context.CancelFunc
	done   chan struct{}
}

// Options connects host probes and successful jobs to the terminal environment cache.
type Options struct {
	// Path reads the most recently resolved terminal PATH without a shell probe.
	Path        func() string
	Enricher    Enricher
	CacheNPMBin func(string)
	Refresh     func(context.Context, string)
}

// Manager owns the bounded scan cache and job history for one Computer.
type Manager struct {
	opts       Options
	ctx        context.Context
	stop       context.CancelFunc
	mu         sync.Mutex
	jobs       map[string]*runningJob
	active     map[string]string
	completed  []string
	cached     *Status
	generation uint64
	scan       chan struct{}
	probe      func(context.Context, command) (string, error)
}

// New binds the job lifetime to the parent daemon context.
func New(parent context.Context, opts Options) *Manager {
	ctx, cancel := context.WithCancel(parent)
	return &Manager{opts: opts, scan: make(chan struct{}, 1), ctx: ctx, stop: cancel, jobs: make(map[string]*runningJob), active: make(map[string]string), probe: probeCommand}
}

// Close cancels active jobs and waits for process cleanup.
func (m *Manager) Close() {
	m.stop()
	m.mu.Lock()
	var pending []chan struct{}
	for _, id := range m.active {
		pending = append(pending, m.jobs[id].done)
	}
	m.mu.Unlock()
	for _, done := range pending {
		<-done
	}
}

// Start validates a catalog mutation and reserves the tool before launching the job.
func (m *Manager) Start(req Request) (Started, error) {
	r, ok := lookup(req.ToolID)
	if !ok || (req.Action != "install" && req.Action != "upgrade" && req.Action != "uninstall") {
		return Started{}, invalid
	}
	choices := r.installers()
	if req.Installer != "" && req.Installer != "auto" {
		if !slices.Contains(choices, req.Installer) {
			return Started{}, invalid
		}
		choices = []string{req.Installer}
	}
	if len(choices) == 0 {
		return Started{}, &Error{"UNSUPPORTED_PLATFORM", "This tool has no installer for this platform."}
	}
	path := m.opts.Path()
	selected := choices[0]
	var bin string
	for _, choice := range choices {
		if bin = find(path, choice); bin != "" {
			selected = choice
			break
		}
	}
	// Even uninstalls can execute hooks. No package manager is launched offline.
	if blocked("package_"+req.Action, packageHost(selected)) {
		return Started{}, denied
	}
	if bin == "" {
		return Started{}, missing
	}
	req.Installer = selected
	cmd := r.mutation(req.Action, selected)
	cmd.path, cmd.searchPath = bin, path
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ctx.Err() != nil {
		return Started{}, m.ctx.Err()
	}
	if m.active[r.id] != "" {
		return Started{}, &Error{"CLI_TOOL_JOB_CONFLICT", "A job for this tool is already running."}
	}
	started := Started{JobID: uuid.NewString(), Request: req, CommandPreview: selected + " " + strings.Join(cmd.args, " "), Status: "running", StartedAt: time.Now().UTC()}
	ctx, cancel := context.WithTimeout(m.ctx, jobTimeout)
	job := &runningJob{Job: Job{Started: started}, cancel: cancel, done: make(chan struct{})}
	m.jobs[started.JobID] = job
	m.active[r.id] = started.JobID
	go m.execute(ctx, job, cmd)
	return started, nil
}
func (m *Manager) execute(ctx context.Context, j *runningJob, cmd command) {
	defer close(j.done)
	defer j.cancel()
	code, err := m.install(ctx, j, cmd)
	if err == nil && m.opts.Refresh != nil {
		// The package is committed. Complete PATH publication before returning a
		// successful terminal state, even if the polling client disconnected.
		refreshCtx, cancel := context.WithTimeout(m.ctx, 30*time.Second)
		m.opts.Refresh(refreshCtx, m.npmBin(refreshCtx, cmd.searchPath))
		cancel()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	j.ExitCode = &code
	j.FinishedAt = new(time.Now().UTC())
	switch {
	case err == nil:
		j.Status = "succeeded"
		m.generation++
		m.cached = nil
	case errors.Is(err, denied):
		j.Status, j.ErrorCode, j.ErrorMessage = "failed", denied.Code, denied.Message
	case errors.Is(ctx.Err(), context.Canceled):
		j.Status = "cancelled"
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		j.Status, j.ErrorCode, j.ErrorMessage = "failed", "CLI_TOOL_JOB_TIMEOUT", "Package operation timed out."
	default:
		j.Status, j.ErrorCode, j.ErrorMessage = "failed", "CLI_TOOL_JOB_FAILED", "Package operation failed."
	}
	delete(m.active, j.ToolID)
	m.completed = append(m.completed, j.JobID)
	if len(m.completed) > maxCompleted {
		delete(m.jobs, m.completed[0])
		m.completed = m.completed[1:]
	}
}
func (m *Manager) install(ctx context.Context, j *runningJob, cmd command) (int, error) {
	if j.Installer == "brew" {
		select {
		case brewMu <- struct{}{}:
			defer func() { <-brewMu }()
		case <-ctx.Done():
			return -1, ctx.Err()
		}
	}
	kind, host := "package_"+j.Action, packageHost(j.Installer)
	if blocked(kind, host) {
		return -1, denied
	}
	log := &lineWriter{emit: func(line string) { m.mu.Lock(); defer m.mu.Unlock(); j.appendLog(line) }}
	code, err := cmd.run(ctx, log, log)
	log.flush()
	record(kind, host, err)
	return code, err
}
func (j *runningJob) appendLog(line string) {
	line = redact.Text(line)
	if len(line) > maxBytes {
		line = "[line omitted]"
	}
	j.LogLines = append(j.LogLines, line)
	j.NextCursor++
	j.bytes += len(line)
	for len(j.LogLines) > maxLines || j.bytes > maxBytes {
		j.bytes -= len(j.LogLines[0])
		j.LogLines[0] = ""
		j.LogLines = j.LogLines[1:]
	}
}

// Get returns a snapshot using an absolute log cursor, even after older lines expire.
func (m *Manager) Get(id string, cursor int) (Job, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	j := m.jobs[id]
	if j == nil {
		return Job{}, notFound
	}
	if cursor < 0 || cursor > j.NextCursor {
		return Job{}, invalid
	}
	result := j.Job
	first := j.NextCursor - len(j.LogLines)
	result.Truncated = cursor < first
	result.LogLines = append([]string{}, j.LogLines[max(cursor-first, 0):]...)
	return result, nil
}

// Cancel requests termination and waits for the final job state.
func (m *Manager) Cancel(ctx context.Context, id string) (Job, error) {
	m.mu.Lock()
	j := m.jobs[id]
	m.mu.Unlock()
	if j == nil {
		return Job{}, notFound
	}
	j.cancel()
	select {
	case <-j.done:
	case <-ctx.Done():
		return Job{}, ctx.Err()
	}
	return m.Get(id, 0)
}
