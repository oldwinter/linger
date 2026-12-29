package corebridge

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestCoreBridgeTargetComputerDemoDisambiguationAndOfflineRetention(t *testing.T) {
	t.Parallel()
	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "ios", DemoMode: true})
	rt, err := Start(cfg, host)
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()

	// 1. computers.list returns two same-named "MacBook Pro" entries with distinct disambiguated labels & statuses.
	listReq, _ := json.Marshal(ActionRequest{Type: "computers.list"})
	raw, err := rt.Dispatch(listReq)
	if err != nil {
		t.Fatalf("computers.list: %v (%s)", err, raw)
	}
	var listResp struct {
		OK   bool                  `json:"ok"`
		Data TargetComputerListDTO `json:"data"`
	}
	if err := json.Unmarshal(raw, &listResp); err != nil || !listResp.OK || !listResp.Data.Demo {
		t.Fatalf("unexpected computers.list response: %s (%v)", raw, err)
	}
	if len(listResp.Data.Computers) != 2 {
		t.Fatalf("expected 2 demo computers, got %d", len(listResp.Data.Computers))
	}
	online := listResp.Data.Computers[0]
	offline := listResp.Data.Computers[1]
	if online.DisplayName != "MacBook Pro" || offline.DisplayName != "MacBook Pro" {
		t.Fatalf("expected duplicate MacBook Pro names, got %q and %q", online.DisplayName, offline.DisplayName)
	}
	if !online.HasDuplicateName || !offline.HasDuplicateName {
		t.Fatalf("expected has_duplicate_name=true on both demo computers: %+v", listResp.Data.Computers)
	}
	if online.DisambiguatedLabel == offline.DisambiguatedLabel || online.ShortID == offline.ShortID {
		t.Fatalf("expected distinct disambiguated labels, got %q vs %q", online.DisambiguatedLabel, offline.DisambiguatedLabel)
	}
	if !online.Available || offline.Available {
		t.Fatalf("expected first available and second offline, got online=%v offline=%v", online.Available, offline.Available)
	}

	// 2. rooms.setDraftMeta persists target_computer_id alongside text and exposes it in rooms.getDraftMeta + room snapshot.
	setMetaReq, _ := json.Marshal(ActionRequest{
		Type: "rooms.setDraftMeta",
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":            "room_acme",
			"text":               "Inspect ~/repo/build.log",
			"target_computer_id": offline.ComputerID,
		}),
	})
	raw, err = rt.Dispatch(setMetaReq)
	if err != nil {
		t.Fatalf("rooms.setDraftMeta: %v (%s)", err, raw)
	}
	getMetaReq, _ := json.Marshal(ActionRequest{
		Type:    "rooms.getDraftMeta",
		Payload: mustMarshalJSON(t, map[string]any{"room_id": "room_acme"}),
	})
	raw, err = rt.Dispatch(getMetaReq)
	if err != nil {
		t.Fatalf("rooms.getDraftMeta: %v (%s)", err, raw)
	}
	var metaResp struct {
		OK   bool             `json:"ok"`
		Data RoomDraftMetaDTO `json:"data"`
	}
	if err := json.Unmarshal(raw, &metaResp); err != nil || !metaResp.OK {
		t.Fatalf("decode getDraftMeta: %s (%v)", raw, err)
	}
	if metaResp.Data.Text != "Inspect ~/repo/build.log" || metaResp.Data.TargetComputerID != offline.ComputerID {
		t.Fatalf("unexpected draft meta: %+v", metaResp.Data)
	}

	// 3. Sending to offline demo computer returns TARGET_COMPUTER_OFFLINE and retains draft + target_computer_id.
	sendOfflineReq, _ := json.Marshal(ActionRequest{
		Type: "rooms.sendMessage",
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":            "room_acme",
			"text":               "Inspect ~/repo/build.log",
			"target_computer_id": offline.ComputerID,
		}),
	})
	raw, _ = rt.Dispatch(sendOfflineReq)
	var errResp ActionResponse
	_ = json.Unmarshal(raw, &errResp)
	if errResp.OK || errResp.Code != api.ErrCodeTargetComputerOffline {
		t.Fatalf("expected TARGET_COMPUTER_OFFLINE, got %+v (%s)", errResp, raw)
	}
	snapReq, _ := json.Marshal(SnapshotRequest{Scopes: []string{"room:room_acme"}})
	snapRaw, _ := rt.Snapshot(snapReq)
	var snapResp struct {
		OK   bool `json:"ok"`
		Data struct {
			Room RoomDetailScopeDTO `json:"room:room_acme"`
		} `json:"data"`
	}
	_ = json.Unmarshal(snapRaw, &snapResp)
	if snapResp.Data.Room.Draft != "Inspect ~/repo/build.log" || snapResp.Data.Room.DraftTargetComputerID != offline.ComputerID {
		t.Fatalf("expected draft & target retained in room snapshot, got draft=%q target=%q", snapResp.Data.Room.Draft, snapResp.Data.Room.DraftTargetComputerID)
	}

	// 4. Sending to online demo computer succeeds with message.target_computer_id stamped.
	sendOnlineReq, _ := json.Marshal(ActionRequest{
		Type: "rooms.sendMessage",
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":            "room_acme",
			"text":               "Inspect on online Mac",
			"target_computer_id": online.ComputerID,
		}),
	})
	raw, err = rt.Dispatch(sendOnlineReq)
	if err != nil {
		t.Fatalf("send online: %v (%s)", err, raw)
	}
	var sentResp struct {
		OK   bool `json:"ok"`
		Data struct {
			Message api.Message `json:"message"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &sentResp); err != nil || !sentResp.OK || sentResp.Data.Message.TargetComputerID != online.ComputerID {
		t.Fatalf("expected target_computer_id=%q on sent message, got %s", online.ComputerID, raw)
	}
}

func TestCoreBridgeTargetComputerLiveRejectsNullDuplicateAndWorkspaceMismatch(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()
	onlineID, offlineID := srv.UseDuplicateNamedComputers()

	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), CacheDir: t.TempDir(), Platform: "android"})
	rt, err := StartWithOptions(cfg, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()

	loginReq, _ := json.Marshal(ActionRequest{
		ID:   "login",
		Type: "auth.loginDirect",
		Payload: mustMarshalJSON(t, map[string]any{
			"url":              srv.URL,
			"email":            "alex@linger.dev",
			"password":         "linger-pass",
			"allow_plain_http": true,
		}),
	})
	if raw, err := rt.Dispatch(loginReq); err != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", err, raw)
	}

	currentWorkspace := func() (string, uint64) {
		snapRaw, _ := rt.Snapshot([]byte(`{"scopes":["core"]}`))
		var snap struct {
			Data struct {
				Core CoreScopeDTO `json:"core"`
			} `json:"data"`
		}
		_ = json.Unmarshal(snapRaw, &snap)
		return snap.Data.Core.WorkspaceScope, snap.Data.Core.WorkspaceGeneration
	}
	wsScope, wsGen := currentWorkspace()

	// 1. Stale workspace scope/generation on computers.list fails closed with WORKSPACE_CHANGED.
	staleReq, _ := json.Marshal(ActionRequest{
		Type:                "computers.list",
		WorkspaceScope:      "wrong_scope",
		WorkspaceGeneration: wsGen + 99,
	})
	staleRaw, _ := rt.Dispatch(staleReq)
	var staleResp ActionResponse
	_ = json.Unmarshal(staleRaw, &staleResp)
	if staleResp.OK || staleResp.Code != "WORKSPACE_CHANGED" {
		t.Fatalf("expected WORKSPACE_CHANGED for stale computers.list, got %s", staleRaw)
	}

	// 2. Explicit null target_computer_id and duplicate target_computer_id keys are rejected with INVALID_PAYLOAD.
	for _, badRaw := range []string{
		`{"room_id":"room_general","text":"hi","target_computer_id":null}`,
		`{"room_id":"room_general","text":"hi","target_computer_id":"` + onlineID + `","target_computer_id":"` + offlineID + `"}`,
	} {
		badReq, _ := json.Marshal(ActionRequest{
			Type:                "rooms.sendMessage",
			WorkspaceScope:      wsScope,
			WorkspaceGeneration: wsGen,
			Payload:             json.RawMessage(badRaw),
		})
		respRaw, _ := rt.Dispatch(badReq)
		var resp ActionResponse
		_ = json.Unmarshal(respRaw, &resp)
		if resp.OK || resp.Code != "INVALID_PAYLOAD" {
			t.Fatalf("expected INVALID_PAYLOAD for %s, got %s", badRaw, respRaw)
		}
	}

	// 3. Valid computers.list returns both same-named live computers.
	listReq, _ := json.Marshal(ActionRequest{
		Type:                "computers.list",
		WorkspaceScope:      wsScope,
		WorkspaceGeneration: wsGen,
	})
	listRaw, err := rt.Dispatch(listReq)
	if err != nil {
		t.Fatalf("live computers.list: %v (%s)", err, listRaw)
	}
	var listResp struct {
		OK   bool                  `json:"ok"`
		Data TargetComputerListDTO `json:"data"`
	}
	if err := json.Unmarshal(listRaw, &listResp); err != nil || !listResp.OK || len(listResp.Data.Computers) != 2 {
		t.Fatalf("unexpected live computers.list: %s (%v)", listRaw, err)
	}

	// 4. Live mismatch returns exact TARGET_COMPUTER_MISMATCH (never masked as SEND_REJECTED even with observe_delivery=true).
	srv.SetTargetComputerMismatchRoom("room_general", true)
	mismatchReq, _ := json.Marshal(ActionRequest{
		Type:                "rooms.sendMessage",
		WorkspaceScope:      wsScope,
		WorkspaceGeneration: wsGen,
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":            "room_general",
			"text":               "Mismatch test",
			"target_computer_id": onlineID,
			"observe_delivery":   true,
		}),
	})
	mismatchRaw, _ := rt.Dispatch(mismatchReq)
	var mismatchResp ActionResponse
	_ = json.Unmarshal(mismatchRaw, &mismatchResp)
	if mismatchResp.OK || mismatchResp.Code != api.ErrCodeTargetComputerMismatch {
		t.Fatalf("expected TARGET_COMPUTER_MISMATCH, got %s", mismatchRaw)
	}
}

func TestCoreBridgeRevalidateTargetComputerOutboxOnlineRecoveryAndExplicitReplacement(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	onlineID, offlineID := srv.UseDuplicateNamedComputers()

	host := newFakeHostBridge()
	dataDir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{DataDir: dataDir, CacheDir: dataDir, Platform: "ios", DemoMode: false})
	rt, err := Start(cfg, host)
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()

	loginReq, _ := json.Marshal(ActionRequest{
		ID:   "login",
		Type: "auth.loginDirect",
		Payload: mustMarshalJSON(t, map[string]any{
			"url":              srv.URL,
			"email":            "alex@linger.dev",
			"password":         "linger-pass",
			"allow_plain_http": true,
		}),
	})
	if raw, err := rt.Dispatch(loginReq); err != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", err, raw)
	}

	currentWorkspace := func() (string, uint64) {
		snapRaw, _ := rt.Snapshot([]byte(`{"scopes":["core"]}`))
		var snap struct {
			Data struct {
				Core CoreScopeDTO `json:"core"`
			} `json:"data"`
		}
		_ = json.Unmarshal(snapRaw, &snap)
		return snap.Data.Core.WorkspaceScope, snap.Data.Core.WorkspaceGeneration
	}
	wsScope, wsGen := currentWorkspace()

	// 0. Stale workspace fails closed; explicit null / duplicate keys return INVALID_PAYLOAD.
	staleReq, _ := json.Marshal(ActionRequest{
		Type:                "computers.revalidateOutbox",
		WorkspaceScope:      "stale_scope",
		WorkspaceGeneration: wsGen + 10,
		Payload:             json.RawMessage(`{"room_id":"room_general"}`),
	})
	staleRaw, _ := rt.Dispatch(staleReq)
	var staleResp ActionResponse
	_ = json.Unmarshal(staleRaw, &staleResp)
	if staleResp.OK || staleResp.Code != "WORKSPACE_CHANGED" {
		t.Fatalf("expected WORKSPACE_CHANGED for stale revalidateOutbox, got %s", staleRaw)
	}

	for _, badRaw := range []string{
		`{"room_id":"room_general","replacement_computer_id":null}`,
		`{"room_id":"room_general","target_computer_id":null}`,
		`{"room_id":"room_general","replacement_computer_id":"` + onlineID + `","replacement_computer_id":"` + offlineID + `"}`,
	} {
		badReq, _ := json.Marshal(ActionRequest{
			Type:                "computers.revalidateOutbox",
			WorkspaceScope:      wsScope,
			WorkspaceGeneration: wsGen,
			Payload:             json.RawMessage(badRaw),
		})
		respRaw, _ := rt.Dispatch(badReq)
		var resp ActionResponse
		_ = json.Unmarshal(respRaw, &resp)
		if resp.OK || resp.Code != "INVALID_PAYLOAD" {
			t.Fatalf("expected INVALID_PAYLOAD for %s, got %s", badRaw, respRaw)
		}
	}

	// Case A: Same-computer online recovery via computers.revalidateOutbox.
	ctx := context.Background()
	rt.store.SetCachedComputersForTest([]api.LocalComputer{
		{ComputerID: onlineID, DisplayName: "MacBook Pro", Status: "online"},
		{ComputerID: offlineID, DisplayName: "MacBook Pro", Status: "offline"},
	}, true)
	rt.store.SetOnline(false)
	if _, err := rt.store.SendMessageWithOptions(ctx, "room_general", "Recover on same Mac", nil, nil, state.SendMessageOptions{
		TargetComputerID: onlineID,
	}); err != nil {
		t.Fatalf("offline enqueue case A: %v", err)
	}
	srv.SetComputerStatus(onlineID, "offline", false)
	rt.store.SetOnline(true)
	waitCtxA, cancelA := context.WithTimeout(ctx, 5*time.Second)
	defer cancelA()
	if err := rt.store.WaitBackgroundDrains(waitCtxA); err != nil {
		t.Fatalf("WaitBackgroundDrains case A: %v", err)
	}
	if sent, drainErr := rt.store.DrainMessageOutbox(ctx); sent != 0 || !api.IsTargetComputerError(drainErr) {
		t.Fatalf("expected pause on offline computer, got sent=%d err=%v", sent, drainErr)
	}

	// Revalidating while STILL offline fails closed without unpausing or substituting.
	wsScope, wsGen = currentWorkspace()
	stillOfflineReq, _ := json.Marshal(ActionRequest{
		Type:                "computers.revalidateOutbox",
		WorkspaceScope:      wsScope,
		WorkspaceGeneration: wsGen,
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":            "room_general",
			"target_computer_id": onlineID,
		}),
	})
	stillOfflineRaw, _ := rt.Dispatch(stillOfflineReq)
	var stillOfflineResp ActionResponse
	_ = json.Unmarshal(stillOfflineRaw, &stillOfflineResp)
	if stillOfflineResp.OK || stillOfflineResp.Code != api.ErrCodeTargetComputerOffline {
		t.Fatalf("expected TARGET_COMPUTER_OFFLINE while still offline, got %s", stillOfflineRaw)
	}

	// Bring onlineID back online -> computers.revalidateOutbox unpauses and drains item 1 cleanly!
	srv.SetComputerStatus(onlineID, "online", false)
	recoverRaw, err := rt.Dispatch(stillOfflineReq)
	if err != nil {
		t.Fatalf("recover dispatch: %v (%s)", err, recoverRaw)
	}
	var recoverResp struct {
		OK   bool                              `json:"ok"`
		Data TargetComputerRevalidateOutboxDTO `json:"data"`
	}
	if err := json.Unmarshal(recoverRaw, &recoverResp); err != nil || !recoverResp.OK {
		t.Fatalf("expected ok revalidateOutbox recovery, got %s (%v)", recoverRaw, err)
	}
	if recoverResp.Data.RevalidatedCount != 1 || recoverResp.Data.DrainedCount != 1 {
		t.Fatalf("expected revalidated=1 drained=1, got %+v", recoverResp.Data)
	}
	if srv.LastCreateMessageTargetID != onlineID {
		t.Fatalf("expected same target_computer_id=%q preserved, got %q", onlineID, srv.LastCreateMessageTargetID)
	}

	// Case B: Explicit replacement after user confirmation.
	// Enqueue while offlineID was online, then take offlineID offline before reconnect.
	srv.SetComputerStatus(offlineID, "online", false)
	rt.store.SetCachedComputersForTest([]api.LocalComputer{
		{ComputerID: onlineID, DisplayName: "MacBook Pro", Status: "online"},
		{ComputerID: offlineID, DisplayName: "MacBook Pro", Status: "online"},
	}, true)
	rt.store.SetOnline(false)
	if _, err := rt.store.SendMessageWithOptions(ctx, "room_general", "Switch to replacement Mac", nil, nil, state.SendMessageOptions{
		TargetComputerID: offlineID,
	}); err != nil {
		t.Fatalf("offline enqueue case B: %v", err)
	}
	srv.SetComputerStatus(offlineID, "offline", false)
	rt.store.SetOnline(true)
	waitCtxB, cancelB := context.WithTimeout(ctx, 5*time.Second)
	defer cancelB()
	if err := rt.store.WaitBackgroundDrains(waitCtxB); err != nil {
		t.Fatalf("WaitBackgroundDrains case B: %v", err)
	}
	if sent, drainErr := rt.store.DrainMessageOutbox(ctx); sent != 0 || !api.IsTargetComputerError(drainErr) {
		t.Fatalf("expected pause on offlineID, got sent=%d err=%v", sent, drainErr)
	}

	wsScope, wsGen = currentWorkspace()
	replaceReq, _ := json.Marshal(ActionRequest{
		Type:                "computers.revalidateOutbox",
		WorkspaceScope:      wsScope,
		WorkspaceGeneration: wsGen,
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":                 "room_general",
			"target_computer_id":      offlineID,
			"replacement_computer_id": onlineID,
		}),
	})
	replaceRaw, err := rt.Dispatch(replaceReq)
	if err != nil {
		t.Fatalf("replace dispatch: %v (%s)", err, replaceRaw)
	}
	var replaceResp struct {
		OK   bool                              `json:"ok"`
		Data TargetComputerRevalidateOutboxDTO `json:"data"`
	}
	if err := json.Unmarshal(replaceRaw, &replaceResp); err != nil || !replaceResp.OK {
		t.Fatalf("expected ok revalidateOutbox replacement, got %s (%v)", replaceRaw, err)
	}
	if replaceResp.Data.RevalidatedCount != 1 || replaceResp.Data.DrainedCount != 1 {
		t.Fatalf("expected revalidated=1 drained=1 on replacement, got %+v", replaceResp.Data)
	}
	if srv.LastCreateMessageTargetID != onlineID {
		t.Fatalf("expected explicit replacement target_computer_id=%q, got %q", onlineID, srv.LastCreateMessageTargetID)
	}
}
