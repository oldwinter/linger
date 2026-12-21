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
	notifyCh       chan struct{}
}

func newDaemonDesktopStatusSource(
	d *daemon.Daemon,
	gw *unifiedgateway.Service,
	models *localmodels.Library,
	speech *localmodels.SpeechLibrary,
	tts *localmodels.TtsLibrary,
) *daemonDesktopStatusSource {
	src := &daemonDesktopStatusSource{
		daemon:         d,
		unifiedGateway: gw,
		localModels:    models,
		localSpeech:    speech,
		localTts:       tts,
		notifyCh:       make(chan struct{}, 1),
	}
	if gw != nil {
		gw.SetActivityHook(src.Notify)
	}
	return src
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
		if snap := s.localModels.Snapshot(); snap != nil {
			for _, m := range snap.Models {
				if m.State == "downloading" || m.State == "loading" {
					add(m.ID)
				}
			}
		}
	}
	if s.localSpeech != nil {
		if snap := s.localSpeech.Snapshot(); snap != nil {
			for _, m := range snap.Models {
				if m.State == "downloading" || m.State == "loading" {
					add("speech:" + m.ID)
				}
			}
		}
	}
	if s.localTts != nil {
		if snap := s.localTts.Snapshot(); snap != nil {
			for _, m := range snap.Models {
				if m.State == "downloading" || m.State == "loading" {
					add("tts:" + m.ID)
				}
			}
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
