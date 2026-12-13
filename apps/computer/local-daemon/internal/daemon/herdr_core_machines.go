package daemon

import (
	"strings"

	hc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

type herdrCoreMachineCounts struct {
	liveByMachine    map[string]int
	blockedByMachine map[string]int
	totalBlocked     int
	totalWorking     int
}

func normalizeHerdrCoreMachineKey(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || strings.EqualFold(trimmed, "local") {
		return "local"
	}
	return trimmed
}

func countHerdrCoreMachineTerminals(terminals []hc.Terminal) herdrCoreMachineCounts {
	counts := herdrCoreMachineCounts{
		liveByMachine:    make(map[string]int),
		blockedByMachine: make(map[string]int),
	}
	for _, t := range terminals {
		if !strings.EqualFold(strings.TrimSpace(t.State), hc.TerminalStateLive) {
			continue
		}
		machine := normalizeHerdrCoreMachineKey(machineFromAddress(t.Address))
		counts.liveByMachine[machine]++
		if t.Status == nil {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(t.Status.State)) {
		case hc.StatusBlocked:
			counts.blockedByMachine[machine]++
			counts.totalBlocked++
		case hc.StatusWorking:
			counts.totalWorking++
		}
	}
	return counts
}

func serializeHerdrCoreMachines(machines []hc.MachineView, counts herdrCoreMachineCounts) []map[string]any {
	out := make([]map[string]any, 0, len(machines))
	for _, m := range machines {
		online := strings.EqualFold(m.State, "connected") ||
			strings.EqualFold(m.State, "ready") ||
			strings.EqualFold(m.State, "online")
		key := normalizeHerdrCoreMachineKey(m.Name)
		item := map[string]any{
			"name":          m.Name,
			"host":          m.Host,
			"status":        m.State,
			"state":         m.State,
			"online":        online,
			"version":       m.Version,
			"live_count":    counts.liveByMachine[key],
			"blocked_count": counts.blockedByMachine[key],
		}
		if m.ID != "" {
			item["id"] = m.ID
		}
		if m.Target != "" {
			item["target"] = m.Target
		}
		if m.Via {
			item["via"] = true
		}
		if m.Temporary {
			item["temporary"] = true
		}
		if m.Why != nil && *m.Why != "" {
			item["error"] = *m.Why
		}
		out = append(out, item)
	}
	return out
}
