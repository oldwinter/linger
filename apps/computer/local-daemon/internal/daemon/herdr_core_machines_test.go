package daemon

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

func TestHerdrCoreMachinesParityAcrossStatusListAndMachines(t *testing.T) {
	srv := newFakeHerdrCoreServer(t)
	srv.terminals["remote-a/t1"] = herdrcore.Terminal{
		Address:   "remote-a/t1",
		State:     herdrcore.TerminalStateLive,
		Turn:      3,
		Status:    &herdrcore.Status{State: herdrcore.StatusBlocked, App: "codex", Msg: "Approve deploy?"},
		Cwd:       "/srv/a",
		Labels:    map[string]string{"linger.room": "room-1"},
		Cols:      120,
		Rows:      36,
		CreatedMS: 1732670300000,
	}
	srv.terminals["remote-a/t2"] = herdrcore.Terminal{
		Address:   "remote-a/t2",
		State:     herdrcore.TerminalStateLive,
		Turn:      2,
		Status:    &herdrcore.Status{State: herdrcore.StatusWorking, App: "claude"},
		Cwd:       "/srv/a",
		Labels:    map[string]string{"linger.room": "room-2"},
		Cols:      120,
		Rows:      36,
		CreatedMS: 1732670310000,
	}
	srv.terminals["remote-a/t3"] = herdrcore.Terminal{
		Address:   "remote-a/t3",
		State:     herdrcore.TerminalStateFinished,
		Turn:      1,
		Status:    &herdrcore.Status{State: herdrcore.StatusBlocked, App: "codex"},
		Cwd:       "/srv/a",
		Cols:      80,
		Rows:      24,
		CreatedMS: 1732670200000,
	}
	srv.terminals["remote-b/t1"] = herdrcore.Terminal{
		Address:   "remote-b/t1",
		State:     herdrcore.TerminalStateLive,
		Turn:      1,
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "sh"},
		Cwd:       "/srv/b",
		Cols:      80,
		Rows:      24,
		CreatedMS: 1732670320000,
	}
	srv.terminals["t0"] = herdrcore.Terminal{
		Address:   "t0",
		State:     herdrcore.TerminalStateLive,
		Turn:      1,
		Status:    &herdrcore.Status{State: herdrcore.StatusWorking, App: "sh"},
		Cwd:       "/local",
		Cols:      80,
		Rows:      24,
		CreatedMS: 1732670330000,
	}
	srv.machines = []herdrcore.MachineView{
		{ID: "mach-a", Name: "remote-a", Host: "10.0.0.10", State: "connected", Version: "0.1.21"},
		{ID: "mach-b", Name: "remote-b", Host: "10.0.0.11", State: "connected", Version: "0.1.21"},
		{ID: "mach-c", Name: "remote-c", Host: "10.0.0.12", State: "disconnected", Version: "0.1.21"},
	}

	d := &Daemon{
		computerID:       "computer-1",
		owners:           []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		assignments:      assignment.NewMemoryStore(),
		herdrCore:        srv.client(),
		herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
	}
	d.herdrCoreV1.Store(true)

	assertMachines := func(label string, res map[string]any) {
		t.Helper()
		rawMachines, ok := res["machines"].([]any)
		if !ok || len(rawMachines) != 3 {
			t.Fatalf("%s: expected 3 machines, got %+v", label, res["machines"])
		}
		byName := make(map[string]map[string]any, len(rawMachines))
		for _, item := range rawMachines {
			m := item.(map[string]any)
			byName[m["name"].(string)] = m
		}
		cases := []struct {
			name    string
			online  bool
			live    float64
			blocked float64
		}{
			{name: "remote-a", online: true, live: 2, blocked: 1},
			{name: "remote-b", online: true, live: 1, blocked: 0},
			{name: "remote-c", online: false, live: 0, blocked: 0},
		}
		for _, tc := range cases {
			got, exists := byName[tc.name]
			if !exists {
				t.Fatalf("%s: missing machine %q in %+v", label, tc.name, byName)
			}
			if got["online"] != tc.online || got["live_count"] != tc.live || got["blocked_count"] != tc.blocked {
				t.Fatalf("%s[%s]: got online=%v live_count=%v blocked_count=%v, want online=%v live=%v blocked=%v",
					label, tc.name, got["online"], got["live_count"], got["blocked_count"],
					tc.online, tc.live, tc.blocked)
			}
		}
	}

	statusRes := executeComputerTool(t, d, t.Context(), ownerHerdrCoreAgentID, "herdr_core", "status", map[string]any{})
	assertMachines("status", statusRes)

	listAllRes := executeComputerTool(t, d, t.Context(), ownerHerdrCoreAgentID, "herdr_core", "list", map[string]any{"all": true})
	assertMachines("list(all=true)", listAllRes)

	listFilteredRes := executeComputerTool(t, d, t.Context(), ownerHerdrCoreAgentID, "herdr_core", "list", map[string]any{"machine": "remote-b"})
	assertMachines("list(machine=remote-b)", listFilteredRes)

	machinesRes := executeComputerTool(t, d, t.Context(), ownerHerdrCoreAgentID, "herdr_core", "machines", map[string]any{})
	assertMachines("machines", machinesRes)
}

func TestHerdrCoreMachinesDegradesGracefullyWhenTerminalListFails(t *testing.T) {
	client := &herdrcore.Client{
		Dial: func(ctx context.Context) (io.ReadWriteCloser, error) {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			cConn, sConn := net.Pipe()
			go func() {
				defer func() { _ = sConn.Close() }()
				r := bufio.NewReader(sConn)
				for {
					line, err := r.ReadBytes('\n')
					if err != nil {
						return
					}
					var req struct {
						ID     json.RawMessage `json:"id"`
						Method string          `json:"method"`
					}
					if err := json.Unmarshal(line, &req); err != nil {
						return
					}
					var resp map[string]any
					switch req.Method {
					case "hello":
						resp = rpcOK(req.ID, herdrcore.HelloResult{
							Version:    "0.1.21",
							Generation: herdrcore.ProtocolGeneration,
							Core:       herdrcore.CoreInfo{ID: "core-1", Name: "hub"},
						})
					case "machine.list":
						resp = rpcOK(req.ID, herdrcore.MachineListResult{
							Machines: []herdrcore.MachineView{
								{ID: "mach-a", Name: "remote-a", Host: "10.0.0.10", State: "connected", Version: "0.1.21"},
							},
						})
					case "terminal.list":
						resp = rpcErr(req.ID, -32000, herdrcore.ErrKindUnavailable, "temporary list failure")
					default:
						resp = rpcErr(req.ID, -32601, herdrcore.ErrKindInvalidParams, "unexpected method")
					}
					encoded, err := json.Marshal(resp)
					if err != nil {
						return
					}
					if _, err := sConn.Write(append(encoded, '\n')); err != nil {
						return
					}
				}
			}()
			return cConn, nil
		},
	}

	d := &Daemon{
		computerID:       "computer-1",
		owners:           []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		assignments:      assignment.NewMemoryStore(),
		herdrCore:        client,
		herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
	}
	d.herdrCoreV1.Store(true)

	got := executeComputerTool(t, d, t.Context(), ownerHerdrCoreAgentID, "herdr_core", "machines", map[string]any{})
	rawMachines, ok := got["machines"].([]any)
	if !ok || len(rawMachines) != 1 {
		t.Fatalf("expected 1 machine on terminal.list fallback, got %+v", got)
	}
	m := rawMachines[0].(map[string]any)
	if m["name"] != "remote-a" || m["live_count"] != float64(0) || m["blocked_count"] != float64(0) {
		t.Fatalf("unexpected fallback machine: %+v", m)
	}
}
