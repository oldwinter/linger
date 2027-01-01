package main

import (
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
)

// daemonDesktopStatusSource composes Daemon operation/model status with live
// Unified Gateway request activity and in-memory local model download/load
// status so Desktop's PowerAwakeGuard observes every local workload in both
// Full Mode and Gateway Mode without polling remote services or requiring the
// Unified Gateway listener to be open.
type daemonDesktopStatusSource struct {
	daemon         *daemon.Daemon
	unifiedGateway *unifiedgateway.Service
	localModels    *localmodels.Library
	localSpeech    *localmodels.SpeechLibrary
	localTts       *localmodels.TtsLibrary
	herdrAwake     *herdrCoreAwakeTracker
	notifyCh       chan struct{}
}

func newDaemonDesktopStatusSource(
	d *daemon.Daemon,
	gw *unifiedgateway.Service,
	models *localmodels.Library,
	speech *localmodels.SpeechLibrary,
	tts *localmodels.TtsLibrary,
	herdrAwake *herdrCoreAwakeTracker,
) *daemonDesktopStatusSource {
	src := &daemonDesktopStatusSource{
		daemon:         d,
		unifiedGateway: gw,
		localModels:    models,
		localSpeech:    speech,
		localTts:       tts,
		herdrAwake:     herdrAwake,
		notifyCh:       make(chan struct{}, 1),
	}
	if d != nil {
		d.SetHumanWaitChangeHook(src.Notify)
		if herdrAwake != nil {
			herdrAwake.SetPaneHealth(d.HerdrCorePaneHealth())
		}
	}
	if herdrAwake != nil {
		herdrAwake.SetNotify(src.Notify)
	}
	if gw != nil {
		gw.SetActivityHook(src.Notify)
	}
	return src
}

func (s *daemonDesktopStatusSource) HerdrCoreWorkingIDs() []string {
	if s.herdrAwake == nil {
		return nil
	}
	ids, _ := s.herdrAwake.Snapshot()
	return ids
}

func (s *daemonDesktopStatusSource) HerdrCoreWatchOnline() *bool {
	if s.herdrAwake == nil {
		return nil
	}
	_, online := s.herdrAwake.Snapshot()
	return &online
}

func (s *daemonDesktopStatusSource) Notify() {
	select {
	case s.notifyCh <- struct{}{}:
	default:
	}
}

func (s *daemonDesktopStatusSource) StatusNotify() <-chan struct{} {
	return s.notifyCh
}

func (s *daemonDesktopStatusSource) GatewayState() string {
	return s.daemon.GatewayState()
}

func (s *daemonDesktopStatusSource) DaemonMode() string {
	return s.daemon.DaemonMode()
}

func (s *daemonDesktopStatusSource) ActiveOperationCount() int {
	return s.daemon.ActiveOperationCount()
}

func (s *daemonDesktopStatusSource) ActiveExecutingOperationCount() int {
	return s.daemon.ActiveExecutingOperationCount()
}

func (s *daemonDesktopStatusSource) ActiveModelInvokeCount() int {
	return s.daemon.ActiveModelInvokeCount()
}

func (s *daemonDesktopStatusSource) ExternalForegroundLeaseStatus() localtools.ExternalForegroundLeaseSnapshot {
	return s.daemon.ExternalForegroundLeaseStatus()
}

func (s *daemonDesktopStatusSource) ActiveComputerUseApps() []localtools.ComputerUseApp {
	return s.daemon.ActiveComputerUseApps()
}

func (s *daemonDesktopStatusSource) ActiveGatewayRequestCount() int {
	if s.unifiedGateway == nil {
		return 0
	}
	return s.unifiedGateway.ActiveRequestCount()
}

func (s *daemonDesktopStatusSource) LocalModelBusyIDs() []string {
	seen := make(map[string]struct{})
	add := func(id string) {
		trimmed := strings.TrimSpace(id)
		if trimmed != "" {
			seen[trimmed] = struct{}{}
		}
	}
	if s.localModels != nil {
		for _, id := range s.localModels.BusyModelIDs() {
			add(id)
		}
	}
	if s.localSpeech != nil {
		for _, id := range s.localSpeech.BusyModelIDs() {
			add("speech:" + id)
		}
	}
	if s.localTts != nil {
		for _, id := range s.localTts.BusyModelIDs() {
			add("tts:" + id)
		}
	}
	if s.unifiedGateway != nil {
		for _, id := range s.unifiedGateway.ActiveModelIDs() {
			add("gateway:" + id)
		}
	}
	if len(seen) == 0 {
		return nil
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	return ids
}
