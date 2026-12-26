package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/lifecycle"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/ux"
)

const defaultHerdrCoreUXTickInterval = ux.ScheduledSendRecheckInterval

var errHerdrCoreUnavailable = errors.New("herdr-core is not installed on this Computer")

type herdrCoreUXState struct {
	stateDir     string
	sleep        *lifecycle.SleepManager
	holds        *lifecycle.ParkedHolds
	archive      *ux.ArchiveStore
	rewind       *ux.RewindCoordinator
	search       *ux.ChatTextIndex
	mutesPins    *ux.MutesPinsStore
	scheduler    *ux.SchedulerStore
	models       *ux.ModelCatalog
	permissions  *ux.PermissionModeStore
	recap        *ux.RecapRepliesService
	landed       *ux.LandedDetector
	viewedMu     sync.Mutex
	viewedCounts map[string]int
}

func (d *Daemon) resolveHerdrCoreStateDir() string {
	home, _ := os.UserHomeDir()
	overrideStateDir := ""
	xdgState := strings.TrimSpace(os.Getenv("XDG_STATE_HOME"))
	if xdgState == "" && d.stateDirectory != "" {
		overrideStateDir = filepath.Join(d.stateDirectory, "herdr-core")
	}
	return transcript.ResolveStateDir(overrideStateDir, home, xdgState)
}

func (d *Daemon) getHerdrCoreUX() *herdrCoreUXState {
	eng := d.getHerdrCoreTranscript()
	d.herdrCoreMu.Lock()
	defer d.herdrCoreMu.Unlock()
	if d.herdrCoreUX == nil {
		home, _ := os.UserHomeDir()
		stateDir := d.resolveHerdrCoreStateDir()
		nowFn := d.now
		if nowFn == nil {
			nowFn = time.Now
		}
		st := &herdrCoreUXState{
			stateDir: stateDir,
			holds:    lifecycle.NewParkedHolds(lifecycle.MaxParkedHolds, nowFn),
			archive: ux.NewArchiveStore(ux.ArchiveStoreOptions{
				StateDir:   stateDir,
				HomeDir:    home,
				AgyHomeDir: d.antigravityHome,
				Transcript: eng,
				Now:        nowFn,
			}),
			rewind:       ux.NewRewindCoordinator(stateDir, nil, nowFn),
			search:       ux.NewChatTextIndex(ux.MaxIndexedSessions, nowFn),
			mutesPins:    ux.NewMutesPinsStore(stateDir, nowFn),
			scheduler:    ux.NewSchedulerStore(stateDir, nowFn),
			models:       ux.NewModelCatalog(nowFn, nil),
			permissions:  ux.NewPermissionModeStore(stateDir, nowFn),
			recap:        ux.NewRecapRepliesService(nowFn, nil),
			landed:       ux.NewLandedDetector(stateDir, nowFn),
			viewedCounts: make(map[string]int),
		}
		st.sleep = lifecycle.NewSleepManager(lifecycle.SleepManagerOptions{
			StateDir: stateDir,
			Now:      nowFn,
			Ops: lifecycle.SleepOps{
				IsViewed: st.isViewed,
				SendGracefulExit: func(opCtx context.Context, address, agent string) error {
					client := d.resolveHerdrCoreClient(false)
					if client == nil {
						return nil
					}
					if strings.EqualFold(agent, "claude") || strings.EqualFold(agent, "codex") || strings.EqualFold(agent, "pi") {
						_, err := client.TerminalSend(opCtx, herdrcore.TerminalSendParams{
							Terminal: address,
							Text:     "/exit",
						})
						return err
					}
					_, err := client.TerminalKeys(opCtx, herdrcore.TerminalKeysParams{
						Terminal: address,
						Keys:     []string{"ctrl+d"},
					})
					return err
				},
			},
		})
		d.herdrCoreUX = st
	}
	return d.herdrCoreUX
}

// StartHerdrCoreUXLoops drives the background Wave B3 schedulers (3s busy/blocked
// guarded scheduled sends and quota auto-resumes), opt-in tiered idle sleep and
// PTY emergency archive sweeps (strictly no-op while default flags are false),
// and ParkedHolds expiration sweeps until ctx is cancelled.
func (d *Daemon) StartHerdrCoreUXLoops(ctx context.Context) {
	interval := d.herdrCoreUXTickInterval
	if interval <= 0 {
		interval = defaultHerdrCoreUXTickInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			d.runHerdrCoreUXTick(ctx)
		}
	}
}

func (d *Daemon) runHerdrCoreUXTick(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	st := d.getHerdrCoreUX()
	st.holds.SweepExpired()

	client := d.resolveHerdrCoreClient(false)
	if client == nil {
		return
	}

	// 1. Drive scheduled sends (never dispatches while working or blocked).
	st.scheduler.TickScheduledSends(
		ctx,
		func(gCtx context.Context, address string) (string, bool) {
			term, err := client.TerminalGet(gCtx, herdrcore.TerminalGetParams{Terminal: address})
			if err != nil || term.State != herdrcore.TerminalStateLive {
				return "", false
			}
			if term.Status == nil {
				return herdrcore.StatusIdle, true
			}
			return term.Status.State, true
		},
		func(dCtx context.Context, address, text string) error {
			_, err := client.TerminalSend(dCtx, herdrcore.TerminalSendParams{
				Terminal: address,
				Text:     text,
			})
			return err
		},
	)

	// 2. Drive quota auto-resumes (reset_at + 30s, snooze, 60s anti-bounce).
	st.scheduler.TickScheduledResumes(ctx, func(dCtx context.Context, address, resumeCmd string) error {
		_, err := client.TerminalSend(dCtx, herdrcore.TerminalSendParams{
			Terminal: address,
			Text:     resumeCmd,
		})
		return err
	})

	// 3. Opt-in tiered idle sleep and PTY emergency archive (strictly OFF by default).
	settings := st.sleep.Settings()
	if !settings.AutoSleepEnabled && !settings.PTYEmergencyArchiveEnabled {
		return
	}
	listed, err := client.TerminalList(ctx, herdrcore.TerminalListParams{All: false})
	if err != nil {
		return
	}
	liveSet := make(map[string]struct{}, len(listed.Terminals))
	sleepCandidates := make([]lifecycle.SleepCandidate, 0, len(listed.Terminals))
	emergencyCandidates := make([]lifecycle.EmergencyArchiveCandidate, 0, len(listed.Terminals))

	for _, term := range listed.Terminals {
		if term.State != herdrcore.TerminalStateLive {
			continue
		}
		liveSet[term.Address] = struct{}{}
		workspace := herdrCoreTerminalWorkspace(term)
		isWorking := herdrCoreBusy(term)
		isViewed := st.isViewed(term.Address)
		hasChild := hasActiveChildProcess(term)
		lastAct := time.UnixMilli(int64(term.CreatedMS))
		if term.StatusMS != nil && *term.StatusMS > 0 {
			lastAct = time.UnixMilli(int64(*term.StatusMS))
		}
		agent := ""
		if term.Status != nil && term.Status.App != "" {
			agent = term.Status.App
		}
		sleepCandidates = append(sleepCandidates, lifecycle.SleepCandidate{
			Address:         term.Address,
			Workspace:       workspace,
			Cwd:             term.Cwd,
			Agent:           agent,
			LastActivityAt:  lastAct,
			IsWorking:       isWorking,
			IsViewed:        isViewed,
			HasChildProcess: hasChild,
		})
		paneState, _ := st.sleep.PaneState(term.Address)
		emergencyCandidates = append(emergencyCandidates, lifecycle.EmergencyArchiveCandidate{
			Address:   term.Address,
			Workspace: workspace,
			Sleeping:  (paneState.Sleeping || paneState.RestingShell) && !isWorking && !hasChild,
			Viewed:    isViewed,
			SleptAt:   paneState.SleptAt,
			CreatedAt: time.UnixMilli(int64(term.CreatedMS)),
		})
	}
	st.sleep.Prune(liveSet)

	if settings.AutoSleepEnabled {
		summary := st.sleep.EvaluateIdleTick(ctx, sleepCandidates)
		for _, restAddr := range summary.RestAddresses {
			if st.isViewed(restAddr) || !st.sleep.IsSleeping(restAddr) {
				continue
			}
			if restCmd, prepErr := st.sleep.PrepareRestShellCommand(restAddr); prepErr == nil {
				if line := lifecycle.RestShellExecLine(restCmd); line != "" {
					_, _ = client.TerminalSend(ctx, herdrcore.TerminalSendParams{
						Terminal: restAddr,
						Text:     line,
					})
				}
			}
		}
	}

	if settings.PTYEmergencyArchiveEnabled {
		usage := d.readHerdrCorePTYUsage()
		decision := lifecycle.EvaluatePTYEmergencyArchive(settings, usage, emergencyCandidates)
		if decision.ShouldArchive && decision.Candidate.Address != "" {
			addr := decision.Candidate.Address
			term, getErr := client.TerminalGet(ctx, herdrcore.TerminalGetParams{Terminal: addr})
			eligible := func() bool {
				return ctx.Err() == nil && !st.isViewed(addr) && st.sleep.IsSleeping(addr) && st.sleep.Settings().PTYEmergencyArchiveEnabled
			}
			if getErr != nil || term.State != herdrcore.TerminalStateLive || term.Address != addr ||
				term.CreatedMS != uint64(decision.Candidate.CreatedAt.UnixMilli()) || herdrCoreTerminalWorkspace(term) != decision.Candidate.Workspace ||
				herdrCoreBusy(term) || hasActiveChildProcess(term) || !eligible() {
				return
			}
			if _, err := st.archive.Archive(ux.ArchiveCreateInput{
				Address: term.Address, Name: derefString(term.Name), Title: term.Title, Cwd: term.Cwd, Labels: term.Labels,
			}); err != nil || !eligible() {
				return
			}
			if _, err := client.TerminalKill(ctx, herdrcore.TerminalKillParams{Terminal: addr}); err == nil {
				_, _ = client.TerminalRemove(ctx, herdrcore.TerminalRemoveParams{Terminal: addr})
			}
		}
	}
}

func herdrCoreBusy(term herdrcore.Terminal) bool {
	return term.Status != nil && (term.Status.State == herdrcore.StatusWorking || term.Status.State == herdrcore.StatusBlocked)
}

func herdrCoreTerminalWorkspace(term herdrcore.Terminal) string {
	if term.Labels != nil {
		if ws := strings.TrimSpace(term.Labels["herdr.space"]); ws != "" {
			return ws
		}
		if room := strings.TrimSpace(term.Labels["linger.room"]); room != "" {
			return room
		}
	}
	return strings.TrimSpace(term.Cwd)
}

func hasActiveChildProcess(term herdrcore.Terminal) bool {
	if term.Foreground == nil || term.Foreground.PID <= 0 {
		return false
	}
	if term.PID != nil && int32(*term.PID) == term.Foreground.PID {
		return false
	}
	name := strings.ToLower(strings.TrimSpace(term.Foreground.Name))
	switch name {
	case "", "sh", "zsh", "bash", "fish", "claude", "codex", "pi", "omp":
		return false
	default:
		return true
	}
}

// ObserveHerdrCoreOutput verifies any HMAC-SHA256-signed OSC 7577 rest/wake
// beacon present in terminal output and updates sleeping state accordingly.
// Forged, cross-pane, or replayed beacons are rejected cleanly.
func (d *Daemon) ObserveHerdrCoreOutput(address, output string) (string, bool) {
	if strings.TrimSpace(address) == "" || !strings.Contains(output, "\x1b]7577;") {
		return "", false
	}
	return d.getHerdrCoreUX().sleep.VerifyRestBeacon(address, output)
}

func (s *herdrCoreUXState) isViewed(address string) bool {
	s.viewedMu.Lock()
	defer s.viewedMu.Unlock()
	return s.viewedCounts[strings.TrimSpace(address)] > 0
}

func (d *Daemon) onHerdrCoreViewerAttach(address string) {
	addr := strings.TrimSpace(address)
	if addr == "" {
		return
	}
	st := d.getHerdrCoreUX()
	st.viewedMu.Lock()
	st.viewedCounts[addr]++
	st.viewedMu.Unlock()
	st.holds.Release(addr)
}

func (d *Daemon) onHerdrCoreViewerDetach(address string, cols, rows uint16, mobile bool) {
	addr := strings.TrimSpace(address)
	if addr == "" {
		return
	}
	st := d.getHerdrCoreUX()
	st.viewedMu.Lock()
	if cur := st.viewedCounts[addr]; cur <= 1 {
		delete(st.viewedCounts, addr)
	} else {
		st.viewedCounts[addr] = cur - 1
	}
	st.viewedMu.Unlock()
	st.holds.Park(addr, cols, rows, mobile)
}

// IsHerdrCoreMuted reports whether address or workspace is muted so B1's
// PhoneAlertGate can suppress phone pushes without dropping TeamHub state.
func (d *Daemon) IsHerdrCoreMuted(address, workspace string) bool {
	return d.getHerdrCoreUX().mutesPins.IsMuted(address, workspace)
}

func (d *Daemon) enrichHerdrCoreTerminalMap(term herdrcore.Terminal, out map[string]any) map[string]any {
	st := d.getHerdrCoreUX()
	workspace := ""
	if term.Labels != nil {
		if ws := strings.TrimSpace(term.Labels["herdr.space"]); ws != "" {
			workspace = ws
		} else if room := strings.TrimSpace(term.Labels["linger.room"]); room != "" {
			workspace = room
		}
	}
	if workspace == "" {
		workspace = strings.TrimSpace(term.Cwd)
	}
	if st.mutesPins.IsMuted(term.Address, workspace) {
		out["muted"] = true
	}
	if st.mutesPins.IsPinned(term.Address) {
		out["pinned"] = true
	}
	if st.sleep.IsSleeping(term.Address) {
		out["sleeping"] = true
	}
	if mode, ok := st.permissions.Get(term.Address); ok && mode.Valid() {
		out["permission_mode"] = string(mode)
	}
	return out
}

func (d *Daemon) callHerdrCoreUX(ctx context.Context, name string, arguments json.RawMessage) map[string]any {
	switch name {
	case "sleep_settings_get":
		return structToMap(d.getHerdrCoreUX().sleep.Settings())
	case "sleep_settings_set":
		return d.herdrCoreSleepSettingsSet(arguments)
	case "archive_list":
		return d.herdrCoreArchiveList(ctx)
	case "archive_create":
		return d.herdrCoreArchiveCreate(ctx, arguments)
	case "archive_conversation":
		return d.herdrCoreArchiveConversation(ctx, arguments)
	case "archive_reopen":
		return d.herdrCoreArchiveReopen(ctx, arguments)
	case "archive_delete":
		return d.herdrCoreArchiveDelete(arguments)
	case "rewind_points":
		return d.herdrCoreRewindPoints(ctx, arguments)
	case "rewind_preview":
		return d.herdrCoreRewindPreview(ctx, arguments)
	case "rewind":
		return d.herdrCoreRewindExecute(ctx, arguments)
	case "branch":
		return d.herdrCoreBranchExecute(ctx, arguments)
	case "search":
		return d.herdrCoreSearch(ctx, arguments)
	case "mutes_set":
		return d.herdrCoreMutesSet(arguments)
	case "pins_set":
		return d.herdrCorePinsSet(arguments)
	case "scheduled_send_list":
		return d.herdrCoreScheduledSendList(arguments)
	case "scheduled_send_set":
		return d.herdrCoreScheduledSendSet(arguments)
	case "scheduled_send_delete":
		return d.herdrCoreScheduledSendDelete(arguments)
	case "schedule_resume_set":
		return d.herdrCoreScheduleResumeSet(arguments)
	case "schedule_resume_delete":
		return d.herdrCoreScheduleResumeDelete(arguments)
	case "models_list":
		return d.herdrCoreModelsList(arguments)
	case "permission_mode_set":
		return d.herdrCorePermissionModeSet(arguments)
	case "recap_get":
		return d.herdrCoreRecap(ctx, arguments, false)
	case "recap_generate":
		return d.herdrCoreRecap(ctx, arguments, true)
	case "replies_generate":
		return d.herdrCoreReplies(ctx, arguments)
	case "landed_check":
		return d.herdrCoreLandedCheck(ctx, arguments)
	default:
		return map[string]any{"status": "invalid_request", "detail": "Unsupported herdr_core UX tool: " + name}
	}
}

func (d *Daemon) herdrCoreSleepSettingsSet(arguments json.RawMessage) map[string]any {
	current := d.getHerdrCoreUX().sleep.Settings()
	var req struct {
		AutoSleepEnabled           *bool `json:"auto_sleep_enabled"`
		PTYEmergencyArchiveEnabled *bool `json:"pty_emergency_archive_enabled"`
		IdleTimeoutSeconds         *int  `json:"idle_timeout_seconds"`
		RestShellTimeoutSeconds    *int  `json:"rest_shell_timeout_seconds"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid sleep_settings arguments"}
	}
	if req.AutoSleepEnabled != nil {
		current.AutoSleepEnabled = *req.AutoSleepEnabled
	}
	if req.PTYEmergencyArchiveEnabled != nil {
		current.PTYEmergencyArchiveEnabled = *req.PTYEmergencyArchiveEnabled
	}
	if req.IdleTimeoutSeconds != nil {
		current.IdleTimeoutSeconds = *req.IdleTimeoutSeconds
	}
	if req.RestShellTimeoutSeconds != nil {
		current.RestShellTimeoutSeconds = *req.RestShellTimeoutSeconds
	}
	updated, err := d.getHerdrCoreUX().sleep.UpdateSettings(current)
	if err != nil {
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	return structToMap(updated)
}

func (d *Daemon) herdrCoreArchiveList(ctx context.Context) map[string]any {
	st := d.getHerdrCoreUX()
	entries := st.archive.List(ctx)
	if ctx.Err() == nil {
		st.indexArchives(entries, true)
	}
	return uxStructToMap(map[string]any{"entries": entries})
}

func (s *herdrCoreUXState) indexArchives(entries []ux.ArchiveEntry, past bool) {
	keep := make(map[string]bool, len(entries))
	for i := len(entries) - 1; i >= 0; i-- {
		entry := entries[i]
		if entry.ReadOnly != past {
			continue
		}
		key := "archive:" + entry.ID
		keep[key] = true
		if past || !s.search.Has(key) {
			s.search.Upsert(ux.IndexedSession{
				SessionKey: "archive:" + entry.ID,
				ArchiveID:  entry.ID,
				Address:    entry.Address,
				Title:      entry.Title,
				Agent:      entry.Agent,
				Cwd:        entry.Cwd,
				Docs: []ux.SearchDocument{
					{MessageID: "preview", RawText: entry.Title + " " + entry.Preview},
				},
			})
		}
	}

	prefix := "archive:arc-"
	if past {
		prefix = "archive:ps-"
	}
	s.search.Prune(prefix, keep)
}

func (d *Daemon) herdrCoreArchiveCreate(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Address   string            `json:"address"`
		Name      string            `json:"name"`
		Title     string            `json:"title"`
		Preview   string            `json:"preview"`
		Agent     string            `json:"agent"`
		SessionID string            `json:"session_id"`
		Cwd       string            `json:"cwd"`
		ResumeCmd string            `json:"resume_cmd"`
		Labels    map[string]string `json:"labels"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid archive arguments"}
	}
	addr := strings.TrimSpace(req.Address)
	if addr == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "address is required"}
	}
	input := ux.ArchiveCreateInput{
		Address:   addr,
		Name:      req.Name,
		Title:     req.Title,
		Preview:   req.Preview,
		Agent:     req.Agent,
		SessionID: req.SessionID,
		Cwd:       req.Cwd,
		ResumeCmd: req.ResumeCmd,
		Labels:    req.Labels,
	}
	// Enrich from live terminal when available.
	if client := d.resolveHerdrCoreClient(false); client != nil {
		if term, err := client.TerminalGet(ctx, herdrcore.TerminalGetParams{Terminal: addr}); err == nil {
			if input.Cwd == "" {
				input.Cwd = term.Cwd
			}
			if input.Title == "" {
				input.Title = term.Title
			}
			if input.Name == "" {
				input.Name = derefString(term.Name)
			}
			if len(input.Labels) == 0 && len(term.Labels) > 0 {
				input.Labels = term.Labels
			}
			if page, err := d.getHerdrCoreTranscript().ReadConversation(ctx, herdrcore.TerminalContextFromTerminal(term), transcript.PageOptions{Limit: 10}); err == nil && page.Supported {
				if input.Agent == "" {
					input.Agent = page.Agent
				}
				if input.SessionID == "" {
					input.SessionID = page.SessionID
				}
				input.SourcePath = page.SourcePath
				if input.Preview == "" && len(page.Items) > 0 {
					input.Preview = page.Items[len(page.Items)-1].Text
				}
			}
		}
	}
	entry, err := d.getHerdrCoreUX().archive.Archive(input)
	if err != nil {
		if errors.Is(err, ux.ErrUnsafeResumeSpec) {
			return map[string]any{"status": "invalid_arguments", "detail": err.Error()}
		}
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	return uxStructToMap(map[string]any{"entry": entry})
}

func (d *Daemon) herdrCoreArchiveConversation(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		ID     string `json:"id"`
		Before *int64 `json:"before"`
		Limit  int    `json:"limit"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid archive_conversation arguments"}
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "id is required"}
	}
	if req.Before != nil && *req.Before < 0 {
		return map[string]any{"status": "invalid_arguments", "detail": "before must be >= 0"}
	}
	if req.Limit < 0 || req.Limit > ux.MaxArchiveConversationLimit {
		return map[string]any{"status": "invalid_arguments", "detail": "limit must be between 1 and 200"}
	}
	page, err := d.getHerdrCoreUX().archive.ReadConversation(ctx, id, req.Before, req.Limit, d.herdrCoreImageURLBase(false))
	if err != nil {
		if errors.Is(err, ux.ErrArchiveNotFound) {
			return map[string]any{"status": "not_found", "detail": "Archive entry not found"}
		}
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	return conversationPageToMap(page)
}

func (d *Daemon) herdrCoreArchiveReopen(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		ID  string `json:"id"`
		Cwd string `json:"cwd"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid archive_reopen arguments"}
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "id is required"}
	}
	entry, ok := d.getHerdrCoreUX().archive.Get(ctx, id)
	if !ok {
		return map[string]any{"status": "not_found", "detail": "Archive entry not found"}
	}
	targetCwd := strings.TrimSpace(req.Cwd)
	if targetCwd == "" {
		targetCwd = entry.Cwd
	}
	validCwd, err := ux.ValidateReopenCwd(targetCwd)
	if err != nil {
		return map[string]any{"status": "invalid_arguments", "detail": "Reopen working directory does not exist or is invalid"}
	}
	client := d.resolveHerdrCoreClient(false)
	if client == nil {
		return map[string]any{"status": herdrcore.AnswerUnavailable, "detail": "herdr-core is not installed on this Computer"}
	}
	resumeArgv, err := ux.ResolveReopenArgv(entry)
	if err != nil {
		return map[string]any{"status": "invalid_arguments", "detail": "Archive entry contains an unsafe session_id or resume command"}
	}
	params := herdrcore.TerminalRunParams{
		Cwd:  &validCwd,
		Argv: resumeArgv,
		Labels: map[string]string{
			"linger.reopened_from": entry.ID,
		},
	}
	if entry.Name != "" {
		name := entry.Name
		params.Name = &name
	}
	res, err := client.TerminalRun(ctx, params)
	if err != nil {
		if lifecycle.IsPTYExhaustedError(err) {
			return map[string]any{
				"status": lifecycle.PTYExhaustedCode,
				"detail": lifecycle.FormatPTYExhaustedMessage(d.readHerdrCorePTYUsage()),
			}
		}
		return herdrCoreErrorResult(err, true)
	}
	d.recordHerdrCoreLaunch(res.Terminal)
	return map[string]any{
		"reopened_id": entry.ID,
		"cwd":         validCwd,
		"terminal":    d.enrichHerdrCoreTerminalMap(res.Terminal, serializeHerdrCoreTerminal(res.Terminal)),
	}
}

func (d *Daemon) herdrCoreArchiveDelete(arguments json.RawMessage) map[string]any {
	var req struct {
		ID string `json:"id"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid archive_delete arguments"}
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "id is required"}
	}
	err := d.getHerdrCoreUX().archive.Delete(id)
	if err != nil {
		if errors.Is(err, ux.ErrExternalSessionReadOnly) {
			return map[string]any{"status": "forbidden", "detail": err.Error()}
		}
		if errors.Is(err, ux.ErrArchiveNotFound) {
			return map[string]any{"status": "not_found", "detail": "Archive entry not found"}
		}
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	return map[string]any{"deleted": true, "id": id}
}

func (d *Daemon) resolveTerminalRepoRoot(ctx context.Context, address, explicitCwd string) string {
	if cwd := strings.TrimSpace(explicitCwd); cwd != "" {
		return cwd
	}
	if client := d.resolveHerdrCoreClient(false); client != nil && strings.TrimSpace(address) != "" {
		if term, err := client.TerminalGet(ctx, herdrcore.TerminalGetParams{Terminal: address}); err == nil {
			if term.Foreground != nil && strings.TrimSpace(term.Foreground.Cwd) != "" {
				return term.Foreground.Cwd
			}
			if strings.TrimSpace(term.Cwd) != "" {
				return term.Cwd
			}
		}
	}
	return ""
}

func (d *Daemon) herdrCoreRewindPoints(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Address string `json:"address"`
		Cwd     string `json:"cwd"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid rewind_points arguments"}
	}
	addr := strings.TrimSpace(req.Address)
	if addr == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "address is required"}
	}
	repoRoot := d.resolveTerminalRepoRoot(ctx, addr, req.Cwd)
	points, err := d.getHerdrCoreUX().rewind.Points(repoRoot, addr)
	if err != nil {
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	if points == nil {
		points = []ux.CheckpointPoint{}
	}
	return uxStructToMap(map[string]any{"address": addr, "points": points})
}

func (d *Daemon) herdrCoreRewindPreview(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Address   string `json:"address"`
		MessageID string `json:"message_id"`
		Cwd       string `json:"cwd"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid rewind_preview arguments"}
	}
	addr := strings.TrimSpace(req.Address)
	msgID := strings.TrimSpace(req.MessageID)
	if addr == "" || msgID == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "address and message_id are required"}
	}
	repoRoot := d.resolveTerminalRepoRoot(ctx, addr, req.Cwd)
	summary, err := d.getHerdrCoreUX().rewind.Preview(ctx, repoRoot, addr, msgID)
	if err != nil {
		if errors.Is(err, ux.ErrCheckpointNotFound) {
			return map[string]any{"status": "not_found", "detail": "Checkpoint not found"}
		}
		if errors.Is(err, ux.ErrNotGitRepo) {
			return map[string]any{"status": "invalid_arguments", "detail": "Terminal working directory is not a Git repository"}
		}
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	return structToMap(summary)
}

func (d *Daemon) herdrCoreRewindExecute(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Address   string `json:"address"`
		MessageID string `json:"message_id"`
		Mode      string `json:"mode"`
		Cwd       string `json:"cwd"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid rewind arguments"}
	}
	mode := ux.RewindMode(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = ux.RewindModeBoth
	}
	if !mode.Valid() || strings.TrimSpace(req.Address) == "" || strings.TrimSpace(req.MessageID) == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "address, message_id, and valid mode (both|conversation|code) are required"}
	}
	repoRoot := d.resolveTerminalRepoRoot(ctx, req.Address, req.Cwd)
	res, err := d.getHerdrCoreUX().rewind.Execute(ctx, ux.RewindRequest{
		Address:   strings.TrimSpace(req.Address),
		MessageID: strings.TrimSpace(req.MessageID),
		Mode:      mode,
		RepoRoot:  repoRoot,
	})
	if err != nil {
		if errors.Is(err, ux.ErrCheckpointNotFound) {
			return map[string]any{"status": "not_found", "detail": "Checkpoint not found"}
		}
		if errors.Is(err, ux.ErrNotGitRepo) {
			return map[string]any{"status": "invalid_arguments", "detail": "Terminal working directory is not a Git repository"}
		}
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	return structToMap(res)
}

func (d *Daemon) herdrCoreBranchExecute(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Address   string `json:"address"`
		MessageID string `json:"message_id"`
		Mode      string `json:"mode"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid branch arguments"}
	}
	mode := ux.BranchMode(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = ux.BranchModeAfter
	}
	addr := strings.TrimSpace(req.Address)
	msgID := strings.TrimSpace(req.MessageID)
	if addr == "" || msgID == "" || !mode.Valid() {
		return map[string]any{"status": "invalid_arguments", "detail": "address, message_id, and mode (after|before) are required"}
	}

	client := d.resolveHerdrCoreClient(false)
	if client == nil {
		return map[string]any{"status": herdrcore.AnswerUnavailable, "detail": errHerdrCoreUnavailable.Error()}
	}

	term, err := client.TerminalGet(ctx, herdrcore.TerminalGetParams{Terminal: addr})
	if err != nil {
		return herdrCoreErrorResult(err, false)
	}
	cwd := term.Cwd
	var agent, sid string
	var items []transcript.Item
	if page, err := d.getHerdrCoreTranscript().ReadConversation(ctx, herdrcore.TerminalContextFromTerminal(term), transcript.PageOptions{Limit: 200}); err == nil && page.Supported {
		agent = page.Agent
		sid = page.SessionID
		items = page.Items
	}
	res, err := ux.ExecuteBranch(ctx, ux.BranchRequest{
		Address:   addr,
		MessageID: msgID,
		Mode:      mode,
		Cwd:       cwd,
		Agent:     agent,
		SessionID: sid,
		Items:     items,
	}, d.daemonClock(), func(launchCtx context.Context, plan ux.BranchPlan) (string, error) {
		runClient := d.resolveHerdrCoreClient(false)
		if runClient == nil {
			return "", errHerdrCoreUnavailable
		}
		params := herdrcore.TerminalRunParams{
			Labels: plan.Labels,
		}
		if plan.Cwd != "" {
			c := plan.Cwd
			params.Cwd = &c
		}
		runRes, err := runClient.TerminalRun(launchCtx, params)
		if err != nil {
			return "", err
		}
		d.recordHerdrCoreLaunch(runRes.Terminal)
		return runRes.Terminal.Address, nil
	})
	if err != nil {
		if errors.Is(err, ux.ErrInvalidBranchRequest) {
			return map[string]any{"status": "invalid_arguments", "detail": err.Error()}
		}
		if errors.Is(err, ux.ErrBranchAnchorNotFound) {
			return map[string]any{"status": "not_found", "detail": err.Error()}
		}
		if errors.Is(err, errHerdrCoreUnavailable) {
			return map[string]any{"status": herdrcore.AnswerUnavailable, "detail": err.Error()}
		}
		if lifecycle.IsPTYExhaustedError(err) {
			return map[string]any{
				"status": lifecycle.PTYExhaustedCode,
				"detail": lifecycle.FormatPTYExhaustedMessage(d.readHerdrCorePTYUsage()),
			}
		}
		return herdrCoreErrorResult(err, true)
	}
	return structToMap(res)
}

func (d *Daemon) herdrCoreSearch(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Query string `json:"q"`
		Limit int    `json:"limit"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid search arguments"}
	}
	q := strings.TrimSpace(req.Query)
	if q == "" {
		return map[string]any{"query": "", "hits": []ux.SearchHit{}}
	}
	st := d.getHerdrCoreUX()
	st.indexArchives(st.archive.Saved(), false)
	// Ensure live panes not yet in ChatTextIndex are lazily indexed without
	// re-reading already-indexed panes from disk.
	if client := d.resolveHerdrCoreClient(false); client != nil {
		if listed, err := client.TerminalList(ctx, herdrcore.TerminalListParams{All: false}); err == nil {
			keep := make(map[string]bool)
			for _, term := range listed.Terminals {
				if term.State != herdrcore.TerminalStateLive {
					continue
				}
				key := "pane:" + term.Address
				keep[key] = true
				var statusMS uint64
				if term.StatusMS != nil {
					statusMS = *term.StatusMS
				}
				revision := fmt.Sprintf("%d/%d/%d/%q/%q/%q", term.CreatedMS, term.Turn, statusMS, term.Identity, term.Cwd, term.Title)
				if st.search.HasRevision(key, revision) {
					continue
				}
				var docs []ux.SearchDocument
				if page, err := d.getHerdrCoreTranscript().ReadConversation(ctx, herdrcore.TerminalContextFromTerminal(term), transcript.PageOptions{Limit: 60}); err == nil && page.Supported {
					for _, item := range page.Items {
						docs = append(docs, ux.SearchDocument{
							MessageID: item.ID,
							Kind:      item.Kind,
							Time:      item.Time,
							RawText:   item.Text,
						})
					}
				} else if term.Title != "" {
					docs = append(docs, ux.SearchDocument{MessageID: "title", RawText: term.Title})
				}
				st.search.Upsert(ux.IndexedSession{
					Revision: revision, SessionKey: key,
					Address: term.Address,
					Title:   term.Title,
					Cwd:     term.Cwd,
					Docs:    docs,
				})
			}
			st.search.Prune("pane:", keep)
		}
	}
	hits := st.search.Search(q, req.Limit)
	return uxStructToMap(map[string]any{
		"query": q,
		"hits":  hits,
	})
}

func (d *Daemon) herdrCoreMutesSet(arguments json.RawMessage) map[string]any {
	var req ux.MutesUpdateRequest
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid mutes arguments"}
	}
	snap, err := d.getHerdrCoreUX().mutesPins.SetMute(req)
	if err != nil {
		return map[string]any{"status": "invalid_arguments", "detail": err.Error()}
	}
	return structToMap(snap)
}

func (d *Daemon) herdrCorePinsSet(arguments json.RawMessage) map[string]any {
	var req ux.PinsUpdateRequest
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid pins arguments"}
	}
	snap, err := d.getHerdrCoreUX().mutesPins.SetPin(req)
	if err != nil {
		return map[string]any{"status": "invalid_arguments", "detail": err.Error()}
	}
	return structToMap(snap)
}

func (d *Daemon) herdrCoreScheduledSendList(arguments json.RawMessage) map[string]any {
	var req struct {
		Address string `json:"address"`
	}
	if len(arguments) > 0 && !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid scheduled_send_list arguments"}
	}
	return uxStructToMap(map[string]any{
		"items": d.getHerdrCoreUX().scheduler.ListScheduledSends(req.Address),
	})
}

func (d *Daemon) herdrCoreScheduledSendSet(arguments json.RawMessage) map[string]any {
	var req struct {
		ID           string `json:"id"`
		Address      string `json:"address"`
		Text         string `json:"text"`
		ScheduledFor string `json:"scheduled_for"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid scheduled_send arguments"}
	}
	var sendAt time.Time
	if strings.TrimSpace(req.ScheduledFor) != "" {
		parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(req.ScheduledFor))
		if err != nil {
			return map[string]any{"status": "invalid_arguments", "detail": "scheduled_for must be RFC3339"}
		}
		sendAt = parsed
	}
	item, err := d.getHerdrCoreUX().scheduler.PutScheduledSend(req.ID, req.Address, req.Text, sendAt)
	if err != nil {
		return map[string]any{"status": "invalid_arguments", "detail": err.Error()}
	}
	return uxStructToMap(map[string]any{"item": item})
}

func (d *Daemon) herdrCoreScheduledSendDelete(arguments json.RawMessage) map[string]any {
	var req struct {
		ID      string `json:"id"`
		Address string `json:"address"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid scheduled_send_delete arguments"}
	}
	removed, err := d.getHerdrCoreUX().scheduler.DeleteScheduledSend(req.ID, req.Address)
	if err != nil {
		return map[string]any{"status": "invalid_arguments", "detail": err.Error()}
	}
	return map[string]any{"deleted": removed > 0, "removed_count": removed}
}

func (d *Daemon) herdrCoreScheduleResumeSet(arguments json.RawMessage) map[string]any {
	var req struct {
		Address       string `json:"address"`
		ResumeCmd     string `json:"resume_cmd"`
		ResetAt       string `json:"reset_at"`
		WindowKind    string `json:"window_kind"`
		SnoozeSeconds int    `json:"snooze_seconds"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid schedule_resume arguments"}
	}
	item, err := d.getHerdrCoreUX().scheduler.ScheduleResume(req.Address, req.ResumeCmd, req.ResetAt, req.WindowKind, req.SnoozeSeconds)
	if err != nil {
		return map[string]any{"status": "invalid_arguments", "detail": err.Error()}
	}
	return uxStructToMap(map[string]any{"resume": item})
}

func (d *Daemon) herdrCoreScheduleResumeDelete(arguments json.RawMessage) map[string]any {
	var req struct {
		Address string `json:"address"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid schedule_resume_delete arguments"}
	}
	deleted, err := d.getHerdrCoreUX().scheduler.DeleteScheduledResume(req.Address)
	if err != nil {
		return map[string]any{"status": "invalid_arguments", "detail": err.Error()}
	}
	return map[string]any{"deleted": deleted}
}

func (d *Daemon) herdrCoreModelsList(arguments json.RawMessage) map[string]any {
	var req struct {
		Agent string `json:"agent"`
		Cwd   string `json:"cwd"`
		Fast  bool   `json:"fast"`
	}
	if len(arguments) > 0 && !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid models arguments"}
	}
	return structToMap(d.getHerdrCoreUX().models.List(req.Agent, req.Cwd, req.Fast))
}

func (d *Daemon) herdrCorePermissionModeSet(arguments json.RawMessage) map[string]any {
	var req struct {
		Address string `json:"address"`
		Mode    string `json:"mode"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid permission_mode arguments"}
	}
	rec, err := d.getHerdrCoreUX().permissions.Set(req.Address, ux.PermissionMode(strings.TrimSpace(req.Mode)))
	if err != nil {
		return map[string]any{"status": "invalid_arguments", "detail": err.Error()}
	}
	return structToMap(rec)
}

func (d *Daemon) herdrCoreRecap(ctx context.Context, arguments json.RawMessage, force bool) map[string]any {
	var req struct {
		Address     string `json:"address"`
		AwaySeconds int64  `json:"away_seconds"`
		Force       bool   `json:"force"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid recap arguments"}
	}
	addr := strings.TrimSpace(req.Address)
	if addr == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "address is required"}
	}
	input := ux.RecapInput{
		Address:     addr,
		AwaySeconds: req.AwaySeconds,
		Force:       force || req.Force,
	}
	if client := d.resolveHerdrCoreClient(false); client != nil {
		if term, err := client.TerminalGet(ctx, herdrcore.TerminalGetParams{Terminal: addr}); err == nil {
			if term.Status != nil {
				input.StatusState = term.Status.State
				input.StatusMsg = term.Status.Msg
			}
			if page, err := d.getHerdrCoreTranscript().ReadConversation(ctx, herdrcore.TerminalContextFromTerminal(term), transcript.PageOptions{Limit: 20}); err == nil && page.Supported {
				input.Items = page.Items
			}
		}
	}
	return structToMap(d.getHerdrCoreUX().recap.BuildRecap(input))
}

func (d *Daemon) herdrCoreReplies(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Address string `json:"address"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid replies arguments"}
	}
	addr := strings.TrimSpace(req.Address)
	if addr == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "address is required"}
	}
	input := ux.RepliesInput{Address: addr}
	if client := d.resolveHerdrCoreClient(false); client != nil {
		if term, err := client.TerminalGet(ctx, herdrcore.TerminalGetParams{Terminal: addr}); err == nil {
			input.Turn = term.Turn
			if term.Status != nil {
				input.StatusState = term.Status.State
				input.StatusMsg = term.Status.Msg
			}
			if page, err := d.getHerdrCoreTranscript().ReadConversation(ctx, herdrcore.TerminalContextFromTerminal(term), transcript.PageOptions{Limit: 20}); err == nil && page.Supported {
				input.Items = page.Items
			}
		}
	}
	return structToMap(d.getHerdrCoreUX().recap.SuggestReplies(ctx, input))
}

func (d *Daemon) herdrCoreLandedCheck(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Cwd    string `json:"cwd"`
		Branch string `json:"branch"`
		Base   string `json:"base"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid landed arguments"}
	}
	if strings.TrimSpace(req.Cwd) == "" {
		return map[string]any{"status": "invalid_arguments", "detail": "cwd is required"}
	}
	res, err := d.getHerdrCoreUX().landed.Check(ctx, req.Cwd, req.Branch, req.Base)
	if err != nil {
		if errors.Is(err, ux.ErrNotGitRepo) {
			return map[string]any{"status": "invalid_arguments", "detail": "Directory is not a Git repository"}
		}
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	return uxStructToMap(res)
}

func uxStructToMap(v any) map[string]any {
	raw, err := json.Marshal(v)
	if err != nil {
		return map[string]any{}
	}
	var out map[string]any
	if json.Unmarshal(raw, &out) != nil || out == nil {
		return map[string]any{}
	}
	return out
}
