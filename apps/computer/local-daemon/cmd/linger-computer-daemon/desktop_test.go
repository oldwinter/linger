package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
)

type fakeStatusSource struct {
	mu              sync.Mutex
	state           string
	active          int
	modelInvokes    int
	computerUseApps []localtools.ComputerUseApp
}

func (f *fakeStatusSource) GatewayState() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.state
}

func (f *fakeStatusSource) ActiveOperationCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.active
}

func (f *fakeStatusSource) ActiveModelInvokeCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.modelInvokes
}

func (f *fakeStatusSource) ActiveComputerUseApps() []localtools.ComputerUseApp {
	f.mu.Lock()
	defer f.mu.Unlock()
	return cloneComputerUseApps(f.computerUseApps)
}

func (f *fakeStatusSource) set(state string, active int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state, f.active = state, active
}

func (f *fakeStatusSource) setModelInvokes(modelInvokes int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.modelInvokes = modelInvokes
}

func (f *fakeStatusSource) setComputerUseApps(apps []localtools.ComputerUseApp) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.computerUseApps = cloneComputerUseApps(apps)
}

func TestDesktopChannelShutsDownOnStdinEOF(t *testing.T) {
	reader, writer := io.Pipe()
	channel := newDesktopChannel(io.Discard)
	done := make(chan struct{})
	go channel.read(reader, func() { close(done) })
	if _, err := writer.Write([]byte(`{"type":"hello","features":["permissions.v1"]}` + "\nnot json\n")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
		t.Fatal("shutdown before stdin closed")
	case <-time.After(20 * time.Millisecond):
	}
	_ = writer.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not follow stdin EOF")
	}
	if _, err := channel.LingerPermissions(t.Context(), "status", ""); !errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
		t.Fatalf("a closed channel accepted a request: %v", err)
	}
}

func TestDesktopChannelPassesShutdownReasonOnStdinEOF(t *testing.T) {
	reader, writer := io.Pipe()
	channel := newDesktopChannel(io.Discard)
	got := make(chan string, 1)
	go channel.readWithShutdown(reader, func(reason string) { got <- reason })
	if _, err := writer.Write([]byte(`{"type":"shutdown","reason":"desktop_quit_stop_tasks"}` + "\n")); err != nil {
		t.Fatal(err)
	}
	_ = writer.Close()
	select {
	case reason := <-got:
		if reason != "desktop_quit_stop_tasks" {
			t.Fatalf("reason = %q, want desktop_quit_stop_tasks", reason)
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown did not follow stdin EOF")
	}
}

func TestReportDesktopStatusWritesChangesOnly(t *testing.T) {
	source := &fakeStatusSource{state: "connecting"}
	reader, writer := io.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	channel := newDesktopChannel(writer)
	go func() {
		reportDesktopStatus(ctx, channel.encode, source, 5*time.Millisecond)
		_ = writer.Close()
	}()
	lines := bufio.NewScanner(reader)
	next := func() desktopStatus {
		t.Helper()
		if !lines.Scan() {
			t.Fatal("status stream ended")
		}
		var status desktopStatus
		if err := json.Unmarshal(lines.Bytes(), &status); err != nil {
			t.Fatalf("line %q: %v", lines.Text(), err)
		}
		return status
	}
	if got := next(); !desktopStatusEqual(got, desktopStatus{Type: "status", GatewayState: "connecting"}) {
		t.Fatalf("first = %+v", got)
	}
	source.set("connected", 0)
	if got := next(); got.GatewayState != "connected" || got.ActiveOperations != 0 {
		t.Fatalf("second = %+v", got)
	}
	source.set("connected", 2)
	if got := next(); got.ActiveOperations != 2 || got.ActiveModelInvokes != 0 {
		t.Fatalf("third = %+v", got)
	}
	source.setModelInvokes(1)
	if got := next(); got.ActiveOperations != 2 || got.ActiveModelInvokes != 1 {
		t.Fatalf("fourth = %+v", got)
	}
	source.setModelInvokes(0)
	if got := next(); got.ActiveOperations != 2 || got.ActiveModelInvokes != 0 {
		t.Fatalf("fifth = %+v", got)
	}
	source.setComputerUseApps([]localtools.ComputerUseApp{
		{BundleID: "com.apple.Notes", AppName: "Notes", PID: 101, WindowIDs: []uint32{42}},
	})
	if got := next(); len(got.ComputerUseApps) != 1 || got.ComputerUseApps[0].BundleID != "com.apple.Notes" {
		t.Fatalf("sixth = %+v", got)
	}
	source.setComputerUseApps(nil)
	if got := next(); len(got.ComputerUseApps) != 0 {
		t.Fatalf("seventh = %+v", got)
	}
	cancel()
	if lines.Scan() {
		t.Fatalf("unchanged state was repeated: %q", lines.Text())
	}
}

func TestDesktopChannelDispatchesComputerUseStopCommands(t *testing.T) {
	desktop := startFakeDesktop(t, time.Second)
	type stopAppCall struct {
		bundleID string
		pid      int
	}
	stoppedApp := make(chan stopAppCall, 1)
	stoppedAll := make(chan struct{}, 1)
	desktop.channel.onStopComputerUseApp = func(bundleID string, pid int) {
		stoppedApp <- stopAppCall{bundleID: bundleID, pid: pid}
	}
	desktop.channel.onStopAllComputerUse = func() {
		stoppedAll <- struct{}{}
	}

	desktop.send(t, `{"type":"computer_use.stop_app","bundle_id":"com.apple.Notes","pid":123}`)
	select {
	case got := <-stoppedApp:
		if got.bundleID != "com.apple.Notes" || got.pid != 123 {
			t.Fatalf("stop_app = %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for computer_use.stop_app callback")
	}

	desktop.send(t, `{"type":"computer_use.stop_all"}`)
	select {
	case <-stoppedAll:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for computer_use.stop_all callback")
	}
}

func TestDesktopChannelDispatchesWorldRadioAirGapCommand(t *testing.T) {
	desktop := startFakeDesktop(t, time.Second)
	toggles := make(chan bool, 4)
	desktop.channel.onSetWorldRadioAirGapped = func(enabled bool) {
		toggles <- enabled
	}

	desktop.send(t, `{"type":"world_radio.set_air_gapped","id":"ag-1","enabled":true}`)
	select {
	case got := <-toggles:
		if !got {
			t.Fatal("expected enabled=true")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for world_radio.set_air_gapped true")
	}
	select {
	case line := <-desktop.lines:
		if line["type"] != "world_radio.air_gap_ack" || line["id"] != "ag-1" || line["enabled"] != true {
			t.Fatalf("unexpected ack line: %+v", line)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for world_radio.air_gap_ack")
	}

	desktop.send(t, `{"type":"world_radio.set_air_gapped","enabled":false}`)
	select {
	case got := <-toggles:
		if got {
			t.Fatal("expected enabled=false")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for world_radio.set_air_gapped false")
	}
}

// fakeDesktop plays the Desktop app on the other end of the stdio pipes.
type fakeDesktop struct {
	channel *desktopChannel
	stdin   *io.PipeWriter
	lines   chan map[string]any
	done    chan struct{}
}

func startFakeDesktop(t *testing.T, timeout time.Duration) *fakeDesktop {
	t.Helper()
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	desktop := &fakeDesktop{channel: newDesktopChannel(stdoutWriter), stdin: stdinWriter, lines: make(chan map[string]any, 64), done: make(chan struct{})}
	desktop.channel.timeout = timeout
	go desktop.channel.read(stdinReader, func() { close(desktop.done) })
	go func() {
		scanner := bufio.NewScanner(stdoutReader)
		for scanner.Scan() {
			var line map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &line); err != nil {
				t.Errorf("stdout line %q is not one JSON object: %v", scanner.Text(), err)
				continue
			}
			desktop.lines <- line
		}
	}()
	t.Cleanup(func() {
		_ = stdinWriter.Close()
		_ = stdoutWriter.Close()
	})
	return desktop
}

func (f *fakeDesktop) send(t *testing.T, line string) {
	t.Helper()
	if _, err := f.stdin.Write([]byte(line + "\n")); err != nil {
		t.Fatal(err)
	}
}

// request returns the next permission request, skipping status lines.
func (f *fakeDesktop) request(t *testing.T) map[string]any {
	t.Helper()
	for {
		select {
		case line := <-f.lines:
			if line["type"] == "permission.request" {
				return line
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no permission request")
		}
	}
}

func TestDesktopBundledKitRequest(t *testing.T) {
	f := startFakeDesktop(t, time.Second)
	if tool, err := f.channel.prepareBundledKit(t.Context()); tool != nil || err != nil {
		t.Fatal("older Desktop should use signed channel")
	}
	f.channel.receive(desktopLine{Type: "hello", Features: []string{"localmodels.prepare.v1"}})
	go func() {
		line := <-f.lines
		f.channel.receive(desktopLine{Type: "localmodels.prepared", ID: line["id"].(string), OK: line["type"] == "localmodels.prepare", Python: "python", ModuleDirectory: "module"})
	}()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if tool, err := f.channel.prepareBundledKit(ctx); err != nil || tool == nil || tool.Python != "python" || tool.ModuleDirectory != "module" {
		t.Fatalf("tool=%v err=%v", tool, err)
	}
}

func TestDesktopChannelWithoutHelloReportsUnavailable(t *testing.T) {
	desktop := startFakeDesktop(t, time.Second)
	if _, err := desktop.channel.LingerPermissions(t.Context(), "status", ""); !errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
		t.Fatalf("err = %v", err)
	}
	desktop.send(t, `{"type":"hello","features":["other"]}`)
	time.Sleep(20 * time.Millisecond)
	if _, err := desktop.channel.LingerPermissions(t.Context(), "status", ""); !errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
		t.Fatalf("a hello without permissions.v1 enabled requests: %v", err)
	}
	// The permission service then reports the app's permissions as unknown.
	service := localtools.NewComputerPermissions(localtools.ComputerPermissionOptions{Platform: "darwin", Desktop: true, Linger: desktop.channel})
	status, err := service.ComputerPermission(t.Context(), "status", "", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range status.Subjects[0].Permissions {
		if item.State != "unknown" || item.Prompt != "settings_only" {
			t.Fatalf("linger = %+v", status.Subjects[0])
		}
	}
}

func (f *fakeDesktop) awaitPermissions(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		f.channel.mu.Lock()
		ready := f.channel.permissions
		f.channel.mu.Unlock()
		if ready {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("desktop channel did not record permissions.v1 hello")
}

func TestDesktopChannelRoundTripsRequestsBesideStatusLines(t *testing.T) {
	desktop := startFakeDesktop(t, 5*time.Second)
	desktop.send(t, `{"type":"hello","features":["permissions.v1"]}`)
	desktop.awaitPermissions(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	source := &fakeStatusSource{state: "connecting"}
	go reportDesktopStatus(ctx, desktop.channel.encode, source, time.Millisecond)
	go func() {
		for i := 0; ctx.Err() == nil; i++ {
			source.set("connecting", i)
			time.Sleep(time.Millisecond)
		}
	}()

	type answer struct {
		permissions []localtools.LingerPermission
		err         error
	}
	answers := make(chan answer, 2)
	go func() {
		permissions, err := desktop.channel.LingerPermissions(ctx, "prompt", "screen_recording")
		answers <- answer{permissions, err}
	}()
	first := desktop.request(t)
	if first["op"] != "prompt" || first["permission"] != "screen_recording" || first["id"] == "" {
		t.Fatalf("request = %v", first)
	}
	go func() {
		permissions, err := desktop.channel.LingerPermissions(ctx, "status", "")
		answers <- answer{permissions, err}
	}()
	second := desktop.request(t)
	if _, ok := second["permission"]; ok || second["op"] != "status" {
		t.Fatalf("status request = %v", second)
	}
	// Answers arrive out of order; each reaches its own request.
	desktop.send(t, `{"type":"permission.response","id":"`+second["id"].(string)+`","ok":false,"error":"busy"}`)
	desktop.send(t, `{"type":"permission.response","id":"unknown","ok":true,"permissions":[]}`)
	desktop.send(t, `{"type":"permission.response","id":"`+first["id"].(string)+`","ok":true,"permissions":[{"id":"screen_recording","state":"denied","relaunch_required":true},{"id":"accessibility","state":"granted","relaunch_required":false}]}`)
	var refused *localtools.LingerBridgeError
	for range 2 {
		got := <-answers
		switch {
		case errors.As(got.err, &refused):
			if refused.Code != "busy" {
				t.Fatalf("refusal = %+v", refused)
			}
		case got.err != nil:
			t.Fatal(got.err)
		case len(got.permissions) != 2 || got.permissions[0] != (localtools.LingerPermission{ID: "screen_recording", State: "denied", RelaunchRequired: true}):
			t.Fatalf("permissions = %+v", got.permissions)
		}
	}
	if refused == nil {
		t.Fatal("the refusal did not reach its request")
	}
}

func TestDesktopChannelRequestTimesOut(t *testing.T) {
	desktop := startFakeDesktop(t, 30*time.Millisecond)
	desktop.send(t, `{"type":"hello","features":["permissions.v1"]}`)
	desktop.awaitPermissions(t)
	result := make(chan error, 1)
	go func() {
		_, err := desktop.channel.LingerPermissions(t.Context(), "status", "")
		result <- err
	}()
	request := desktop.request(t)
	if err := <-result; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v", err)
	}
	// A late answer finds no waiter and changes nothing.
	desktop.send(t, `{"type":"permission.response","id":"`+request["id"].(string)+`","ok":true,"permissions":[]}`)
	desktop.channel.mu.Lock()
	pending := len(desktop.channel.pending)
	desktop.channel.mu.Unlock()
	if pending != 0 {
		t.Fatalf("pending = %d", pending)
	}

	desktop.channel.timeout = 2 * time.Second
	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		_, err := desktop.channel.LingerPermissions(ctx, "status", "")
		result <- err
	}()
	desktop.request(t)
	cancel()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("a canceled request kept waiting: %v", err)
	}
}

func TestDesktopChannelFailsPendingRequestsAtEOF(t *testing.T) {
	desktop := startFakeDesktop(t, 5*time.Second)
	desktop.send(t, `{"type":"hello","features":["permissions.v1"]}`)
	desktop.awaitPermissions(t)
	result := make(chan error, 1)
	go func() {
		_, err := desktop.channel.LingerPermissions(t.Context(), "relaunch", "")
		result <- err
	}()
	desktop.request(t)
	_ = desktop.stdin.Close()
	select {
	case err := <-result:
		if err == nil || !strings.Contains(err.Error(), "closed") {
			t.Fatalf("err = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("the request outlived stdin")
	}
	<-desktop.done
}

func TestParseDaemonArgs(t *testing.T) {
	got, err := parseDaemonArgs([]string{"--config", "/tmp/c.json"})
	if err != nil || got.configPath != "/tmp/c.json" || got.desktopSocket != "" {
		t.Fatalf("config only = %+v, err=%v", got, err)
	}
	got, err = parseDaemonArgs([]string{"--config", "/tmp/c.json", "--desktop-socket", "/tmp/bridge.sock"})
	if err != nil || got.configPath != "/tmp/c.json" || got.desktopSocket != "/tmp/bridge.sock" {
		t.Fatalf("config + socket = %+v, err=%v", got, err)
	}
	got, err = parseDaemonArgs([]string{"--desktop-socket", "/tmp/bridge.sock", "--config", "/tmp/c.json"})
	if err != nil || got.configPath != "/tmp/c.json" || got.desktopSocket != "/tmp/bridge.sock" {
		t.Fatalf("reversed order = %+v, err=%v", got, err)
	}
	if _, err := parseDaemonArgs([]string{"--desktop-socket", "/tmp/bridge.sock"}); err == nil {
		t.Fatal("expected error when --config is omitted")
	}
	if _, err := parseDaemonArgs([]string{"--config", "/tmp/c.json", "--desktop-socket", ""}); err == nil {
		t.Fatal("expected error for empty --desktop-socket")
	}
	if _, err := parseDaemonArgs([]string{"--config", "/tmp/c.json", "--unknown"}); err == nil {
		t.Fatal("expected error for unknown flag")
	}
}
func TestDesktopChannelDispatchesPrepareShutdownBeforeEOF(t *testing.T) {
	reader, writer := io.Pipe()
	channel := newDesktopChannel(io.Discard)
	var events []string
	var mu sync.Mutex
	done := make(chan struct{})
	channel.onPrepareShutdown = func(stopManaged bool) {
		mu.Lock()
		if stopManaged {
			events = append(events, "prepare:stop_managed")
		} else {
			events = append(events, "prepare:keep_managed")
		}
		mu.Unlock()
	}
	go channel.read(reader, func() {
		mu.Lock()
		events = append(events, "shutdown")
		mu.Unlock()
		close(done)
	})

	if _, err := writer.Write([]byte(`{"type":"shutdown","stop_managed_services":true}` + "\n")); err != nil {
		t.Fatal(err)
	}
	_ = writer.Close()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for desktop channel shutdown")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(events) != 2 || events[0] != "prepare:stop_managed" || events[1] != "shutdown" {
		t.Fatalf("events = %v, want [prepare:stop_managed shutdown]", events)
	}
}

func TestDesktopChannelDispatchesForegroundLeaseAndReleasesOnEOF(t *testing.T) {
	desktop := startFakeDesktop(t, time.Second)
	leaseCalls := make(chan localtools.ExternalForegroundLeaseRequest, 2)
	releasedAll := make(chan struct{}, 1)
	desktop.channel.onForegroundLease = func(req localtools.ExternalForegroundLeaseRequest) {
		leaseCalls <- req
	}
	desktop.channel.onForegroundLeaseReleaseAll = func() {
		select {
		case releasedAll <- struct{}{}:
		default:
		}
	}

	desktop.send(t, `{"type":"desktop.foreground_lease","action":"acquire","holder_id":"live-skydive-1","owner_kind":"skydive","mode":"drive","ttl_ms":15000,"defer_local_unified_memory":true}`)
	select {
	case got := <-leaseCalls:
		if got.Action != "acquire" || got.HolderID != "live-skydive-1" || got.Mode != "drive" || !got.DeferLocalUnifiedMemory {
			t.Fatalf("foreground_lease = %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for desktop.foreground_lease callback")
	}

	_ = desktop.stdin.Close()
	select {
	case <-releasedAll:
	case <-time.After(2 * time.Second):
		t.Fatal("stdin EOF did not release external foreground leases")
	}
	<-desktop.done

	// Verify strict FIFO ordering on rapid acquire -> release -> acquire -> EOF
	// against a real Manager so no goroutine race can leave a lease stuck held.
	manager, err := localtools.New(localtools.Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatalf("localtools.New: %v", err)
	}
	t.Cleanup(func() { _ = manager.Close() })
	fifoDesktop := startFakeDesktop(t, time.Second)
	fifoDesktop.channel.onForegroundLease = func(req localtools.ExternalForegroundLeaseRequest) {
		switch req.Action {
		case "acquire", "renew":
			_, _ = manager.AcquireExternalForegroundLease(req)
		case "release":
			manager.ReleaseExternalForegroundLease(req.HolderID)
		case "release_all":
			manager.ReleaseAllExternalForegroundLeases()
		}
	}
	fifoDesktop.channel.onForegroundLeaseReleaseAll = manager.ReleaseAllExternalForegroundLeases
	for range 20 {
		fifoDesktop.send(t, `{"type":"desktop.foreground_lease","action":"acquire","holder_id":"s1","mode":"drive","ttl_ms":15000}`)
		fifoDesktop.send(t, `{"type":"desktop.foreground_lease","action":"release","holder_id":"s1"}`)
	}
	fifoDesktop.send(t, `{"type":"desktop.foreground_lease","action":"acquire","holder_id":"s1","mode":"drive","ttl_ms":15000}`)
	_ = fifoDesktop.stdin.Close()
	<-fifoDesktop.done
	if snap := manager.ExternalForegroundLeaseStatus(); snap.Active {
		t.Fatalf("FIFO/EOF race left external foreground lease active: %+v", snap)
	}
}

func TestDesktopStatusForegroundLeaseDeduplicatesVolatileRemainingMS(t *testing.T) {
	expiresAt := time.Date(2026, 12, 26, 12, 0, 15, 0, time.UTC)
	a := desktopStatus{
		Type:         "status",
		GatewayState: "connected",
		ForegroundLease: &localtools.ExternalForegroundLeaseSnapshot{
			Active:      true,
			HolderID:    "live-skydive-1",
			OwnerKind:   "skydive",
			Mode:        "drive",
			ExpiresAt:   expiresAt,
			RemainingMS: 14_500,
		},
	}
	b := a
	leaseB := *a.ForegroundLease
	leaseB.RemainingMS = 14_000
	b.ForegroundLease = &leaseB
	if !desktopStatusEqual(a, b) {
		t.Fatal("desktopStatusEqual treated volatile RemainingMS tick as a status change")
	}
	leaseC := *a.ForegroundLease
	leaseC.ExpiresAt = expiresAt.Add(5 * time.Second)
	c := a
	c.ForegroundLease = &leaseC
	if desktopStatusEqual(a, c) {
		t.Fatal("desktopStatusEqual missed renewed ExpiresAt")
	}
}
