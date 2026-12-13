package corebridge

import (
	"strings"

	"github.com/oldwinter/linger/mobile/internal/herdr"
)

func normalizeHerdrMachineKey(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || strings.EqualFold(trimmed, "local") {
		return "local"
	}
	return trimmed
}

func cloneBoolPtr(v *bool) *bool {
	if v == nil {
		return nil
	}
	cp := *v
	return &cp
}

func clampMachineCount(v int) int {
	if v < 0 {
		return 0
	}
	return v
}

func mergeHerdrMachines(groups ...[]herdr.MachineView) []herdr.MachineView {
	seen := map[string]int{}
	var out []herdr.MachineView
	for _, g := range groups {
		for _, m := range g {
			name := strings.TrimSpace(m.Name)
			if name == "" {
				continue
			}
			key := normalizeHerdrMachineKey(name)
			if idx, ok := seen[key]; ok {
				if strings.TrimSpace(out[idx].ID) == "" && strings.TrimSpace(m.ID) != "" {
					out[idx].ID = strings.TrimSpace(m.ID)
				}
				if strings.TrimSpace(out[idx].Host) == "" && strings.TrimSpace(m.Host) != "" {
					out[idx].Host = strings.TrimSpace(m.Host)
				}
				if strings.TrimSpace(out[idx].Target) == "" && strings.TrimSpace(m.Target) != "" {
					out[idx].Target = strings.TrimSpace(m.Target)
				}
				if strings.TrimSpace(out[idx].Version) == "" && strings.TrimSpace(m.Version) != "" {
					out[idx].Version = strings.TrimSpace(m.Version)
				}
				if out[idx].EffectiveState() == "" && m.EffectiveState() != "" {
					out[idx].State = m.EffectiveState()
				}
				if out[idx].Online == nil && m.Online != nil {
					out[idx].Online = cloneBoolPtr(m.Online)
				}
				if strings.TrimSpace(out[idx].Error) == "" && strings.TrimSpace(m.Error) != "" {
					out[idx].Error = strings.TrimSpace(m.Error)
				}
				if m.Via {
					out[idx].Via = true
				}
				if m.Temporary {
					out[idx].Temporary = true
				}
				if live := clampMachineCount(m.LiveCount); live > out[idx].LiveCount {
					out[idx].LiveCount = live
				}
				if blocked := clampMachineCount(m.BlockedCount); blocked > out[idx].BlockedCount {
					out[idx].BlockedCount = blocked
				}
				continue
			}
			cp := m
			cp.Name = name
			cp.ID = strings.TrimSpace(m.ID)
			cp.Host = strings.TrimSpace(m.Host)
			cp.Target = strings.TrimSpace(m.Target)
			cp.Version = strings.TrimSpace(m.Version)
			cp.Error = strings.TrimSpace(m.Error)
			cp.Online = cloneBoolPtr(m.Online)
			cp.KeepsRunningAfterLogout = cloneBoolPtr(m.KeepsRunningAfterLogout)
			cp.LiveCount = clampMachineCount(m.LiveCount)
			cp.BlockedCount = clampMachineCount(m.BlockedCount)
			seen[key] = len(out)
			out = append(out, cp)
		}
	}
	return out
}

func isHerdrTerminalLive(term herdr.Terminal) bool {
	switch strings.ToLower(strings.TrimSpace(term.State)) {
	case "live":
		return true
	case "finished", "exited", "stopped":
		return false
	default:
		return !term.IsFinished()
	}
}

func applyTerminalMachineCounts(machines []herdr.MachineView, terminals []herdr.Terminal) []herdr.MachineView {
	if len(machines) == 0 || len(terminals) == 0 {
		return machines
	}
	liveByMachine := map[string]int{}
	blockedByMachine := map[string]int{}
	for _, term := range terminals {
		if !isHerdrTerminalLive(term) {
			continue
		}
		key := normalizeHerdrMachineKey(term.EffectiveMachine())
		liveByMachine[key]++
		if term.IsBlocked() {
			blockedByMachine[key]++
		}
	}
	for i := range machines {
		key := normalizeHerdrMachineKey(machines[i].Name)
		if live := liveByMachine[key]; live > machines[i].LiveCount {
			machines[i].LiveCount = live
		}
		if blocked := blockedByMachine[key]; blocked > machines[i].BlockedCount {
			machines[i].BlockedCount = blocked
		}
	}
	return machines
}
