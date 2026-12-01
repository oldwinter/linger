package testutil

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// VNextFakeState holds programmable fixtures for Companion vNext endpoints,
// System Telemetry, Local Speech, and Room Run History on FakeServer.
type VNextFakeState struct {
	Health           api.CompanionHealth
	Devices          []api.CompanionDevice
	Workspaces       []api.WorkspaceSummary
	Trees            map[string]map[string]api.WorkspaceTreeResponse // wsID -> relPath -> tree
	Files            map[string]map[string]api.WorkspaceFileResponse // wsID -> relPath -> file
	GitByWS          map[string]api.WorkspaceGitResponse
	SensitiveFiles   map[string]bool // relPath -> blocked 403
	SystemTelemetry  api.SystemTelemetryView
	LocalSpeech      api.LocalSpeechView
	RoomRuns         map[string][]api.RuntimePresentationRun
	TelemetryStreams int
}

func newDefaultVNextState(hostID, hostName, desktopVersion, deviceID string) *VNextFakeState {
	now := time.Date(2026, 11, 24, 14, 5, 0, 0, time.UTC)
	cpuLoad := float32(34.5)
	gpuUtil := float32(42.0)
	gpuFreq := float32(1280)
	socTemp := float32(58.4)
	fanRpm := float32(2100)
	pkgW := float32(28.5)
	cpuW := float32(11.2)
	gpuW := float32(14.8)
	diskTotal := int64(1000 << 30)
	diskFree := int64(412 << 30)
	cacheBytes := int64(18 << 30)
	kvPct := float32(24.5)
	ttft := float32(142)
	pressure := "nominal"
	thermalState := "nominal"
	adds := 18
	dels := 4
	speechModelID := "sensevoice-small"
	speechEngine := "onnx"
	speechDev := "gpu"
	speechVer := "0.4.2"

	return &VNextFakeState{
		Health: api.CompanionHealth{
			OK:                  true,
			HostID:              hostID,
			HostName:            hostName,
			DesktopVersion:      desktopVersion,
			DeviceID:            deviceID,
			ServerTimeMs:        now.UnixMilli(),
			UptimeSec:           7240,
			ActiveConnections:   api.CompanionConnectionCounts{Total: 2, SSE: 1, WS: 1},
			HerdrCoreAvailable:  true,
			WorkspacesAvailable: 2,
			HostTelemetry: api.CompanionHostTelemetry{
				Platform:         "darwin",
				Arch:             "arm64",
				Hostname:         "studio-mac.local",
				CPUCount:         12,
				LoadAvg1m:        2.15,
				LoadAvg5m:        1.88,
				LoadAvg15m:       1.42,
				MemoryTotalBytes: 32 << 30,
				MemoryFreeBytes:  14 << 30,
				MemoryUsedBytes:  18 << 30,
				UptimeSec:        86400,
			},
		},
		Devices: []api.CompanionDevice{
			{
				DeviceID:          deviceID,
				DeviceName:        "Alex's iPhone",
				Platform:          "ios",
				AppVersion:        "0.2.0",
				CreatedAt:         now.Add(-48 * time.Hour).Format(time.RFC3339),
				LastSeenAt:        now.Format(time.RFC3339),
				SessionMode:       "dedicated",
				IsCurrent:         true,
				ActiveConnections: 2,
				ActiveSSE:         1,
				ActiveWS:          1,
			},
			{
				DeviceID:          "dev_tablet_02",
				DeviceName:        "Studio iPad",
				Platform:          "ios",
				AppVersion:        "0.2.0",
				CreatedAt:         now.Add(-72 * time.Hour).Format(time.RFC3339),
				LastSeenAt:        now.Add(-20 * time.Minute).Format(time.RFC3339),
				SessionMode:       "dedicated",
				IsCurrent:         false,
				ActiveConnections: 1,
				ActiveSSE:         1,
				ActiveWS:          0,
			},
		},
		Workspaces: []api.WorkspaceSummary{
			{
				ID:          "ws_linger_main",
				Name:        "linger",
				RootName:    "linger",
				DisplayPath: "~/code/linger",
				Source:      "herdr",
				IsGit:       true,
				Branch:      "feat/mobile-vnext",
				HeadSHA:     "a1b2c3d4",
				HeadSubject: "feat(mobile): add companion vNext remote control",
				DirtyCount:  2,
				Ahead:       1,
				Behind:      0,
			},
			{
				ID:          "ws_docs_kit",
				Name:        "design-kit",
				RootName:    "design-kit",
				DisplayPath: "~/code/design-kit",
				Source:      "configured",
				IsGit:       true,
				Branch:      "main",
				HeadSHA:     "9f8e7d6c",
				HeadSubject: "docs: refresh architecture notes",
				DirtyCount:  0,
			},
		},
		Trees: map[string]map[string]api.WorkspaceTreeResponse{
			"ws_linger_main": {
				"": {
					WorkspaceID:  "ws_linger_main",
					Path:         "",
					ParentPath:   "",
					TotalEntries: 3,
					Entries: []api.WorkspaceTreeEntry{
						{Name: "mobile", Path: "mobile", Kind: "dir", ModifiedAt: now.Format(time.RFC3339)},
						{Name: "README.md", Path: "README.md", Kind: "file", SizeBytes: 1280, ModifiedAt: now.Format(time.RFC3339)},
						{Name: ".env", Path: ".env", Kind: "file", SizeBytes: 64, ModifiedAt: now.Format(time.RFC3339), Restricted: true},
					},
				},
				"mobile": {
					WorkspaceID:  "ws_linger_main",
					Path:         "mobile",
					ParentPath:   "",
					TotalEntries: 1,
					Entries: []api.WorkspaceTreeEntry{
						{Name: "main.go", Path: "mobile/main.go", Kind: "file", SizeBytes: 420, ModifiedAt: now.Format(time.RFC3339)},
					},
				},
			},
			"ws_docs_kit": {
				"": {
					WorkspaceID:  "ws_docs_kit",
					Path:         "",
					ParentPath:   "",
					TotalEntries: 1,
					Entries: []api.WorkspaceTreeEntry{
						{Name: "README.md", Path: "README.md", Kind: "file", SizeBytes: 512, ModifiedAt: now.Format(time.RFC3339)},
					},
				},
			},
		},
		Files: map[string]map[string]api.WorkspaceFileResponse{
			"ws_linger_main": {
				"README.md": {
					WorkspaceID: "ws_linger_main",
					Path:        "README.md",
					Name:        "README.md",
					SizeBytes:   42,
					LineCount:   3,
					Language:    "markdown",
					Content:     "# Linger\n\nHuman and agent collaboration.\n",
				},
				"mobile/main.go": {
					WorkspaceID: "ws_linger_main",
					Path:        "mobile/main.go",
					Name:        "main.go",
					SizeBytes:   64,
					LineCount:   5,
					Language:    "go",
					Content:     "package main\n\nfunc main() {\n\tprintln(\"linger\")\n}\n",
				},
			},
			"ws_docs_kit": {
				"README.md": {
					WorkspaceID: "ws_docs_kit",
					Path:        "README.md",
					Name:        "README.md",
					SizeBytes:   28,
					LineCount:   1,
					Language:    "markdown",
					Content:     "# Design Kit\n",
				},
			},
		},
		GitByWS: map[string]api.WorkspaceGitResponse{
			"ws_linger_main": {
				WorkspaceID: "ws_linger_main",
				IsGit:       true,
				Branch:      "feat/mobile-vnext",
				HeadSHA:     "a1b2c3d4",
				HeadSubject: "feat(mobile): add companion vNext remote control",
				Ahead:       1,
				Behind:      0,
				DirtyCount:  2,
				Files: []api.WorkspaceGitFileChange{
					{
						Path:           "mobile/main.go",
						IndexStatus:    ".",
						WorktreeStatus: "M",
						Staged:         false,
						Untracked:      false,
						Additions:      &adds,
						Deletions:      &dels,
					},
					{
						Path:           "README.md",
						IndexStatus:    "M",
						WorktreeStatus: ".",
						Staged:         true,
						Untracked:      false,
						Additions:      &adds,
						Deletions:      &dels,
					},
				},
				Commits: []api.WorkspaceGitCommit{
					{
						SHA:         "a1b2c3d4e5f60001",
						ShortSHA:    "a1b2c3d4",
						Subject:     "feat(mobile): add companion vNext remote control",
						Author:      "Alex Rivera",
						CommittedAt: now.Add(-15 * time.Minute).Format(time.RFC3339),
					},
					{
						SHA:         "1122334455667788",
						ShortSHA:    "11223344",
						Subject:     "fix(companion): harden TLS pinning",
						Author:      "Alex Rivera",
						CommittedAt: now.Add(-3 * time.Hour).Format(time.RFC3339),
					},
				},
				Diff: "diff --git a/mobile/main.go b/mobile/main.go\n--- a/mobile/main.go\n+++ b/mobile/main.go\n@@ -1,4 +1,5 @@\n package main\n \n func main() {\n-\tprintln(\"old\")\n+\tprintln(\"linger\")\n }\n",
			},
			"ws_docs_kit": {
				WorkspaceID: "ws_docs_kit",
				IsGit:       true,
				Branch:      "main",
				HeadSHA:     "9f8e7d6c",
				HeadSubject: "docs: refresh architecture notes",
				DirtyCount:  0,
				Commits: []api.WorkspaceGitCommit{
					{
						SHA:         "9f8e7d6c5b4a3210",
						ShortSHA:    "9f8e7d6c",
						Subject:     "docs: refresh architecture notes",
						Author:      "Alex Rivera",
						CommittedAt: now.Add(-24 * time.Hour).Format(time.RFC3339),
					},
				},
			},
		},
		SensitiveFiles: map[string]bool{
			".env": true,
		},
		SystemTelemetry: api.SystemTelemetryView{
			ComputerID:    "comp_mac_1",
			DisplayName:   "Studio Mac",
			Online:        true,
			Supported:     true,
			ViewerIsOwner: true,
			Telemetry: &api.SystemTelemetrySnapshot{
				ObservedAt: now,
				Hardware: api.SystemTelemetryHardware{
					Hostname:     "studio-mac.local",
					Platform:     "darwin",
					Arch:         "arm64",
					Architecture: "uma",
					OsLabel:      "macOS 15.4",
					ChipName:     "Apple M4 Pro",
					Cpu: api.SystemTelemetryCpu{
						TotalCores: 12,
						LoadPct:    &cpuLoad,
					},
					Gpu: api.SystemTelemetryGpu{
						UtilPct: &gpuUtil,
						FreqMhz: &gpuFreq,
					},
					Memory: api.SystemTelemetryMemory{
						TotalBytes:        32 << 30,
						UsedBytes:         18 << 30,
						FreeHeadroomBytes: 14 << 30,
						ModelWeightsBytes: 6 << 30,
						KvCacheBytes:      1 << 30,
						MemoryPressure:    &pressure,
					},
					Thermal: api.SystemTelemetryThermal{
						State:      &thermalState,
						Throttling: false,
						SocTempC:   &socTemp,
						FanRpm:     &fanRpm,
					},
					Power: api.SystemTelemetryPower{
						CpuW:     &cpuW,
						GpuW:     &gpuW,
						PackageW: &pkgW,
					},
					Disk: api.SystemTelemetryDisk{
						TotalBytes:      &diskTotal,
						FreeBytes:       &diskFree,
						ModelCacheBytes: &cacheBytes,
					},
				},
				Inference: api.SystemTelemetryInference{
					ActiveRequestsCount:   1,
					QueuedRequestsCount:   0,
					ActiveSlots:           1,
					TotalSlots:            4,
					DecodeTokS:            68.4,
					PrefillTokS:           412.0,
					KvCacheTokensUsed:     8192,
					KvCacheTokensCapacity: 32768,
					KvCacheUsedPct:        &kvPct,
					TtftLiveMs:            &ttft,
					TotalTokensSession:    24500,
					Bottleneck: api.SystemTelemetryBottleneck{
						Kind:       "memory_bandwidth",
						Severity:   "low",
						ReasonCode: "nominal",
					},
					LoadedModels: []api.SystemTelemetryLoadedModel{
						{
							ID:            "qwen3-4b:Q4_K_M",
							Name:          "Qwen3 4B",
							Quant:         "Q4_K_M",
							Engine:        "llama.cpp",
							Status:        "ready",
							Slots:         4,
							ActiveSlots:   1,
							ContextWindow: 32768,
							VramBytes:     3400000000,
						},
					},
				},
			},
		},
		LocalSpeech: api.LocalSpeechView{
			Available:     true,
			Computer:      api.LocalModelsComputer{ComputerID: "comp_mac_1", DisplayName: "Studio Mac", Status: "online"},
			ViewerIsOwner: true,
			ToolVersion:   &speechVer,
			ObservedAt:    &now,
			Config: &api.LocalSpeechConfig{
				KeepLoadedSeconds: 900,
				Language:          "auto",
				ModelID:           &speechModelID,
				UseGPU:            true,
			},
			Runtime: &api.LocalSpeechRuntime{
				ActiveModel:       &speechModelID,
				ActiveSessions:    0,
				EffectiveDevice:   &speechDev,
				Engine:            &speechEngine,
				KeepLoadedSeconds: 900,
				RamUsedBytes:      512 << 20,
				RequestedDevice:   "gpu",
				Running:           true,
				State:             "ready",
				VramUsedBytes:     640 << 20,
			},
			Models: []api.LocalSpeechModel{
				{
					ID:                "sensevoice-small",
					Name:              "SenseVoice Small",
					Engine:            "onnx",
					State:             "loaded",
					Active:            true,
					GPUSupported:      true,
					QualityRating:     "high",
					DiskSizeBytes:     240 << 20,
					RamEstimateBytes:  512 << 20,
					VramEstimateBytes: 640 << 20,
					LanguageCount:     5,
					Languages:         []string{"zh", "en", "ja", "ko", "yue"},
				},
				{
					ID:                "whisper-large-v3-turbo",
					Name:              "Whisper Large v3 Turbo",
					Engine:            "whisper.cpp",
					State:             "absent",
					Active:            false,
					GPUSupported:      true,
					QualityRating:     "highest",
					DiskSizeBytes:     1600 << 20,
					RamEstimateBytes:  2048 << 20,
					VramEstimateBytes: 2200 << 20,
					LanguageCount:     99,
					Languages:         []string{"auto", "en", "zh"},
				},
			},
		},
		RoomRuns: map[string][]api.RuntimePresentationRun{
			"room_general": {
				{
					RunID:                   "run_1",
					Status:                  "active",
					PublishedThroughOrdinal: 2,
					Agent:                   &api.ActorRef{ID: "agent_codex", Kind: "agent", DisplayName: "Codex"},
				},
				{
					RunID:                   "run_prev_0",
					Status:                  "completed",
					PublishedThroughOrdinal: 4,
					Agent:                   &api.ActorRef{ID: "agent_codex", Kind: "agent", DisplayName: "Codex"},
				},
			},
		},
	}
}

// VNextState returns (initializing lazily if needed) the programmable vNext fixture state.
func (f *FakeServer) VNextState() *VNextFakeState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ensureVNextLocked()
}

func (f *FakeServer) ensureVNextLocked() *VNextFakeState {
	if f.vnext == nil {
		f.vnext = newDefaultVNextState(f.HostID, f.HostName, f.DesktopVersion, f.DeviceID)
	}
	return f.vnext
}

func (f *FakeServer) serveVNextRoute(w http.ResponseWriter, r *http.Request) bool {
	p := r.URL.Path

	switch {
	case p == "/companion/v1/health" && r.Method == http.MethodGet:
		f.mu.Lock()
		st := f.ensureVNextLocked().Health
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, st)
		return true

	case p == "/companion/v1/devices" && r.Method == http.MethodGet:
		f.mu.Lock()
		vn := f.ensureVNextLocked()
		devs := append([]api.CompanionDevice(nil), vn.Devices...)
		curID := f.DeviceID
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, api.CompanionDeviceList{
			CurrentDeviceID: curID,
			Devices:         devs,
		})
		return true

	case strings.HasPrefix(p, "/companion/v1/devices/") && strings.HasSuffix(p, "/revoke") && r.Method == http.MethodPost:
		devID := extractMiddleSegment(p, "/companion/v1/devices/", "/revoke")
		f.mu.Lock()
		vn := f.ensureVNextLocked()
		found := false
		filtered := make([]api.CompanionDevice, 0, len(vn.Devices))
		for _, d := range vn.Devices {
			if d.DeviceID == devID {
				found = true
				continue
			}
			filtered = append(filtered, d)
		}
		vn.Devices = filtered
		f.mu.Unlock()
		if !found {
			writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "Paired device not found.")
			return true
		}
		writeJSON(w, http.StatusOK, api.CompanionRevokeDeviceResponse{Revoked: true, DeviceID: devID})
		return true

	case p == "/companion/v1/workspaces" && r.Method == http.MethodGet:
		f.mu.Lock()
		ws := append([]api.WorkspaceSummary(nil), f.ensureVNextLocked().Workspaces...)
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, api.WorkspaceListResponse{Workspaces: ws})
		return true

	case strings.HasPrefix(p, "/companion/v1/workspaces/") && strings.HasSuffix(p, "/tree") && r.Method == http.MethodGet:
		wsID := extractMiddleSegment(p, "/companion/v1/workspaces/", "/tree")
		rel := strings.TrimSpace(r.URL.Query().Get("path"))
		q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
		if strings.Contains(rel, "..") {
			writeJSONError(w, http.StatusBadRequest, "INVALID_PATH", "Path traversal segments are not permitted.")
			return true
		}
		f.mu.Lock()
		vn := f.ensureVNextLocked()
		wsTrees, ok := vn.Trees[wsID]
		if !ok {
			f.mu.Unlock()
			writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "Workspace not found.")
			return true
		}
		tree, ok := wsTrees[rel]
		f.mu.Unlock()
		if !ok {
			writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "Directory not found.")
			return true
		}
		if q != "" {
			var filtered []api.WorkspaceTreeEntry
			for _, e := range tree.Entries {
				if strings.Contains(strings.ToLower(e.Name), q) {
					filtered = append(filtered, e)
				}
			}
			tree.Entries = filtered
			tree.TotalEntries = len(filtered)
		}
		writeJSON(w, http.StatusOK, tree)
		return true

	case strings.HasPrefix(p, "/companion/v1/workspaces/") && strings.HasSuffix(p, "/file") && r.Method == http.MethodGet:
		wsID := extractMiddleSegment(p, "/companion/v1/workspaces/", "/file")
		rel := strings.TrimSpace(r.URL.Query().Get("path"))
		if strings.Contains(rel, "..") {
			writeJSONError(w, http.StatusBadRequest, "INVALID_PATH", "Path traversal segments are not permitted.")
			return true
		}
		f.mu.Lock()
		vn := f.ensureVNextLocked()
		if vn.SensitiveFiles[rel] {
			f.mu.Unlock()
			writeJSONError(w, http.StatusForbidden, "SENSITIVE_FILE_BLOCKED", "Sensitive credential files cannot be read over companion gateway.")
			return true
		}
		wsFiles, ok := vn.Files[wsID]
		if !ok {
			f.mu.Unlock()
			writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "Workspace not found.")
			return true
		}
		fileRes, ok := wsFiles[rel]
		f.mu.Unlock()
		if !ok {
			writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "File not found.")
			return true
		}
		writeJSON(w, http.StatusOK, fileRes)
		return true

	case strings.HasPrefix(p, "/companion/v1/workspaces/") && strings.HasSuffix(p, "/git") && r.Method == http.MethodGet:
		wsID := extractMiddleSegment(p, "/companion/v1/workspaces/", "/git")
		diffPath := strings.TrimSpace(r.URL.Query().Get("path"))
		staged := r.URL.Query().Get("staged") == "true"
		f.mu.Lock()
		vn := f.ensureVNextLocked()
		if diffPath != "" && vn.SensitiveFiles[diffPath] {
			f.mu.Unlock()
			writeJSONError(w, http.StatusForbidden, "SENSITIVE_FILE_BLOCKED", "Sensitive credential files cannot be diffed over companion gateway.")
			return true
		}
		gitRes, ok := vn.GitByWS[wsID]
		f.mu.Unlock()
		if !ok {
			writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "Workspace not found.")
			return true
		}
		gitRes.DiffPath = diffPath
		gitRes.Staged = staged
		writeJSON(w, http.StatusOK, gitRes)
		return true

	case strings.HasSuffix(p, "/system-telemetry") && r.Method == http.MethodGet:
		f.mu.Lock()
		view := f.ensureVNextLocked().SystemTelemetry
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, view)
		return true

	case strings.HasSuffix(p, "/system-telemetry/stream") && r.Method == http.MethodGet:
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		_, _ = fmt.Fprint(w, ": connected\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		f.mu.Lock()
		vn := f.ensureVNextLocked()
		vn.TelemetryStreams++
		view := vn.SystemTelemetry
		f.mu.Unlock()
		if raw, err := json.Marshal(view); err == nil {
			_, _ = fmt.Fprintf(w, "event: telemetry\ndata: %s\n\n", raw)
			if flusher != nil {
				flusher.Flush()
			}
		}
		ticker := time.NewTicker(120 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-r.Context().Done():
				return true
			case <-ticker.C:
				f.mu.Lock()
				cur := f.ensureVNextLocked().SystemTelemetry
				f.mu.Unlock()
				if raw, err := json.Marshal(cur); err == nil {
					if _, err := fmt.Fprintf(w, "event: telemetry\ndata: %s\n\n", raw); err != nil {
						return true
					}
					if flusher != nil {
						flusher.Flush()
					}
				}
			}
		}

	case strings.HasSuffix(p, "/local-speech") && r.Method == http.MethodGet:
		f.mu.Lock()
		view := f.ensureVNextLocked().LocalSpeech
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, view)
		return true

	case strings.HasSuffix(p, "/local-speech") && r.Method == http.MethodPost:
		writeJSON(w, http.StatusAccepted, map[string]string{"computer_id": "comp_mac_1", "action": "refresh"})
		return true

	case strings.HasSuffix(p, "/local-speech/actions") && r.Method == http.MethodPost:
		var req api.LocalSpeechActionRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Action == "" {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Local speech action is invalid")
			return true
		}
		f.mu.Lock()
		vn := f.ensureVNextLocked()
		switch req.Action {
		case "configure":
			if vn.LocalSpeech.Config == nil {
				vn.LocalSpeech.Config = &api.LocalSpeechConfig{Language: "auto", KeepLoadedSeconds: 900}
			}
			if req.UseGPU != nil {
				vn.LocalSpeech.Config.UseGPU = *req.UseGPU
				if vn.LocalSpeech.Runtime != nil {
					dev := "cpu"
					if *req.UseGPU {
						dev = "gpu"
					}
					vn.LocalSpeech.Runtime.RequestedDevice = dev
					vn.LocalSpeech.Runtime.EffectiveDevice = &dev
				}
			}
			if req.Language != nil && *req.Language != "" {
				vn.LocalSpeech.Config.Language = *req.Language
			}
		case "download":
			if req.ModelID != nil {
				for i := range vn.LocalSpeech.Models {
					if vn.LocalSpeech.Models[i].ID == *req.ModelID {
						vn.LocalSpeech.Models[i].State = "idle"
					}
				}
			}
		case "load":
			if req.ModelID != nil {
				id := *req.ModelID
				for i := range vn.LocalSpeech.Models {
					if vn.LocalSpeech.Models[i].ID == id {
						vn.LocalSpeech.Models[i].State = "loaded"
						vn.LocalSpeech.Models[i].Active = true
					} else if vn.LocalSpeech.Models[i].State == "loaded" {
						vn.LocalSpeech.Models[i].State = "idle"
						vn.LocalSpeech.Models[i].Active = false
					}
				}
				if vn.LocalSpeech.Runtime != nil {
					vn.LocalSpeech.Runtime.Running = true
					vn.LocalSpeech.Runtime.State = "ready"
					vn.LocalSpeech.Runtime.ActiveModel = &id
				}
			}
		case "unload":
			for i := range vn.LocalSpeech.Models {
				if vn.LocalSpeech.Models[i].State == "loaded" {
					vn.LocalSpeech.Models[i].State = "idle"
					vn.LocalSpeech.Models[i].Active = false
				}
			}
			if vn.LocalSpeech.Runtime != nil {
				vn.LocalSpeech.Runtime.Running = false
				vn.LocalSpeech.Runtime.State = "idle"
				vn.LocalSpeech.Runtime.ActiveModel = nil
			}
		case "remove":
			if req.ModelID != nil {
				for i := range vn.LocalSpeech.Models {
					if vn.LocalSpeech.Models[i].ID == *req.ModelID {
						vn.LocalSpeech.Models[i].State = "absent"
						vn.LocalSpeech.Models[i].Active = false
					}
				}
			}
		}
		f.mu.Unlock()
		writeJSON(w, http.StatusAccepted, map[string]any{"computer_id": "comp_mac_1", "action": req.Action, "model_id": req.ModelID})
		return true

	case strings.HasPrefix(p, "/v0/rooms/") && strings.HasSuffix(p, "/runtime-presentation-runs") && r.Method == http.MethodGet:
		roomID := extractMiddleSegment(p, "/v0/rooms/", "/runtime-presentation-runs")
		f.mu.Lock()
		runs := append([]api.RuntimePresentationRun(nil), f.ensureVNextLocked().RoomRuns[roomID]...)
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, api.RuntimePresentationRunList{Items: runs})
		return true
	}

	return false
}
