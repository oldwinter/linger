package api_test

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestCompanionVNextHealthDevicesAndWorkspaces(t *testing.T) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Companion Health
	health, err := cl.GetCompanionHealth(ctx)
	if err != nil {
		t.Fatalf("GetCompanionHealth: %v", err)
	}
	if !health.OK || health.HostTelemetry.CPUCount <= 0 || health.HostTelemetry.MemoryTotalBytes <= 0 {
		t.Fatalf("unexpected health payload: %+v", health)
	}

	// 2. Companion Devices & Remote Revocation
	devs, err := cl.ListCompanionDevices(ctx)
	if err != nil {
		t.Fatalf("ListCompanionDevices: %v", err)
	}
	if len(devs.Devices) != 2 || devs.CurrentDeviceID != srv.DeviceID {
		t.Fatalf("unexpected devices list: %+v", devs)
	}
	rev, err := cl.RevokeCompanionDevice(ctx, "dev_tablet_02")
	if err != nil || !rev.Revoked || rev.DeviceID != "dev_tablet_02" {
		t.Fatalf("RevokeCompanionDevice: %+v (%v)", rev, err)
	}
	devsAfter, err := cl.ListCompanionDevices(ctx)
	if err != nil || len(devsAfter.Devices) != 1 {
		t.Fatalf("ListCompanionDevices after revoke: %+v (%v)", devsAfter, err)
	}

	// 3. Confined Workspaces, Tree, File, Git, and Sensitive File denial
	wss, err := cl.ListCompanionWorkspaces(ctx)
	if err != nil || len(wss) < 2 {
		t.Fatalf("ListCompanionWorkspaces: %+v (%v)", wss, err)
	}
	tree, err := cl.GetCompanionWorkspaceTree(ctx, "ws_linger_main", "", "")
	if err != nil || len(tree.Entries) < 2 {
		t.Fatalf("GetCompanionWorkspaceTree: %+v (%v)", tree, err)
	}
	filtered, err := cl.GetCompanionWorkspaceTree(ctx, "ws_linger_main", "", "readme")
	if err != nil || len(filtered.Entries) != 1 || filtered.Entries[0].Name != "README.md" {
		t.Fatalf("filtered tree: %+v (%v)", filtered, err)
	}
	fileRes, err := cl.GetCompanionWorkspaceFile(ctx, "ws_linger_main", "mobile/main.go", 0)
	if err != nil || fileRes.Language != "go" || fileRes.Content == "" {
		t.Fatalf("GetCompanionWorkspaceFile: %+v (%v)", fileRes, err)
	}
	_, envErr := cl.GetCompanionWorkspaceFile(ctx, "ws_linger_main", ".env", 0)
	var apiErr *api.APIError
	if !errors.As(envErr, &apiErr) || apiErr.StatusCode != http.StatusForbidden || apiErr.Code != "SENSITIVE_FILE_BLOCKED" {
		t.Fatalf("expected 403 SENSITIVE_FILE_BLOCKED for .env, got %v", envErr)
	}
	gitRes, err := cl.GetCompanionWorkspaceGit(ctx, "ws_linger_main", "", false)
	if err != nil || !gitRes.IsGit || gitRes.Branch == "" || len(gitRes.Files) == 0 || len(gitRes.Commits) == 0 {
		t.Fatalf("GetCompanionWorkspaceGit: %+v (%v)", gitRes, err)
	}
}

func TestSystemTelemetryStreamAndLocalSpeechControls(t *testing.T) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. One-shot System Telemetry
	view, err := cl.GetLocalComputerSystemTelemetry(ctx, "ten_1", "comp_mac_1")
	if err != nil || !view.Online || view.Telemetry == nil || view.Telemetry.Hardware.ChipName != "Apple M4 Pro" {
		t.Fatalf("GetLocalComputerSystemTelemetry: %+v (%v)", view, err)
	}

	// 2. Live SSE System Telemetry Stream (stops cleanly after receiving 2 frames)
	frames := 0
	streamCtx, streamCancel := context.WithTimeout(ctx, 3*time.Second)
	defer streamCancel()
	err = cl.StreamLocalComputerSystemTelemetry(streamCtx, "ten_1", "comp_mac_1", func(v api.SystemTelemetryView) bool {
		if v.Telemetry != nil {
			frames++
		}
		return frames < 2
	})
	if err != nil {
		t.Fatalf("StreamLocalComputerSystemTelemetry: %v", err)
	}
	if frames < 2 {
		t.Fatalf("expected >=2 telemetry SSE frames, got %d", frames)
	}

	// 3. Local Speech GET, Refresh, Configure (GPU + Language), Download, Load, Unload
	speech, err := cl.GetLocalComputerSpeech(ctx, "ten_1", "comp_mac_1")
	if err != nil || !speech.Available || len(speech.Models) < 2 {
		t.Fatalf("GetLocalComputerSpeech: %+v (%v)", speech, err)
	}
	if err := cl.RefreshLocalComputerSpeech(ctx, "ten_1", "comp_mac_1"); err != nil {
		t.Fatalf("RefreshLocalComputerSpeech: %v", err)
	}
	useGPU := false
	lang := "zh"
	if err := cl.ActOnLocalComputerSpeech(ctx, "ten_1", "comp_mac_1", api.LocalSpeechActionRequest{
		Action:   "configure",
		UseGPU:   &useGPU,
		Language: &lang,
	}); err != nil {
		t.Fatalf("ActOnLocalComputerSpeech(configure): %v", err)
	}
	updated, err := cl.GetLocalComputerSpeech(ctx, "ten_1", "comp_mac_1")
	if err != nil || updated.Config == nil || updated.Config.UseGPU || updated.Config.Language != "zh" {
		t.Fatalf("expected updated local speech config, got %+v (%v)", updated, err)
	}
	modelID := "whisper-large-v3-turbo"
	if err := cl.ActOnLocalComputerSpeech(ctx, "ten_1", "comp_mac_1", api.LocalSpeechActionRequest{
		Action:  "download",
		ModelID: &modelID,
	}); err != nil {
		t.Fatalf("ActOnLocalComputerSpeech(download): %v", err)
	}
	if err := cl.ActOnLocalComputerSpeech(ctx, "ten_1", "comp_mac_1", api.LocalSpeechActionRequest{
		Action:  "load",
		ModelID: &modelID,
	}); err != nil {
		t.Fatalf("ActOnLocalComputerSpeech(load): %v", err)
	}
	loaded, err := cl.GetLocalComputerSpeech(ctx, "ten_1", "comp_mac_1")
	if err != nil || loaded.Runtime == nil || loaded.Runtime.ActiveModel == nil || *loaded.Runtime.ActiveModel != modelID {
		t.Fatalf("expected loaded speech model %s, got %+v (%v)", modelID, loaded, err)
	}
}
