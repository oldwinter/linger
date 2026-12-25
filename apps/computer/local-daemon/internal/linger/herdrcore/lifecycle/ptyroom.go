package lifecycle

import (
	"strings"
	"time"
)

// EmergencyArchiveCandidate describes one live terminal considered for Tier 3
// PTY-pressure emergency archiving.
type EmergencyArchiveCandidate struct {
	Address   string
	Workspace string
	Sleeping  bool
	Viewed    bool
	SleptAt   time.Time
	CreatedAt time.Time
}

// EmergencyArchiveDecision records whether Tier 3 PTY pressure should
// recoverably archive an already-sleeping tab.
type EmergencyArchiveDecision struct {
	ShouldArchive bool
	Candidate     EmergencyArchiveCandidate
	FreePTYs      int
	Reserve       int
	Reason        string
}

// EvaluatePTYEmergencyArchive enforces Tier 3 safety invariants (Invariant I1
// & Owner Decision #2):
//   - Disabled unless settings.PTYEmergencyArchiveEnabled == true.
//   - Triggers only when host free PTYs drop strictly below reserve = max(96, max/5).
//   - Selects ONLY the oldest already-sleeping tab.
//   - Strictly skips active/non-sleeping tabs, the last tab of any workspace,
//     and currently viewed tabs.
func EvaluatePTYEmergencyArchive(
	settings SleepSettings,
	usage *PTYUsage,
	candidates []EmergencyArchiveCandidate,
) EmergencyArchiveDecision {
	if !settings.PTYEmergencyArchiveEnabled {
		return EmergencyArchiveDecision{
			ShouldArchive: false,
			Reason:        "disabled_by_default",
		}
	}
	if usage == nil || usage.Max <= 0 {
		return EmergencyArchiveDecision{
			ShouldArchive: false,
			Reason:        "pty_usage_unavailable",
		}
	}
	reserve := usage.Reserve
	if reserve <= 0 {
		reserve = ComputePTYReserve(usage.Max)
	}
	freePTYs := usage.Max - usage.Used
	if freePTYs < 0 {
		freePTYs = 0
	}
	if freePTYs >= reserve {
		return EmergencyArchiveDecision{
			ShouldArchive: false,
			FreePTYs:      freePTYs,
			Reserve:       reserve,
			Reason:        "pty_headroom_sufficient",
		}
	}

	// Count live tabs per workspace so we never archive the last tab of any workspace.
	workspaceCounts := make(map[string]int, len(candidates))
	for _, c := range candidates {
		ws := strings.TrimSpace(c.Workspace)
		if ws == "" {
			ws = "_default"
		}
		workspaceCounts[ws]++
	}

	var best *EmergencyArchiveCandidate
	for i := range candidates {
		c := candidates[i]
		if strings.TrimSpace(c.Address) == "" {
			continue
		}
		if !c.Sleeping || c.Viewed {
			continue
		}
		ws := strings.TrimSpace(c.Workspace)
		if ws == "" {
			ws = "_default"
		}
		if workspaceCounts[ws] <= 1 {
			continue
		}
		if best == nil || isOlderSleepCandidate(c, *best) {
			cp := c
			best = &cp
		}
	}
	if best == nil {
		return EmergencyArchiveDecision{
			ShouldArchive: false,
			FreePTYs:      freePTYs,
			Reserve:       reserve,
			Reason:        "no_eligible_sleeping_tab",
		}
	}
	return EmergencyArchiveDecision{
		ShouldArchive: true,
		Candidate:     *best,
		FreePTYs:      freePTYs,
		Reserve:       reserve,
		Reason:        "pty_below_reserve",
	}
}

func isOlderSleepCandidate(a, b EmergencyArchiveCandidate) bool {
	aTime := a.SleptAt
	if aTime.IsZero() {
		aTime = a.CreatedAt
	}
	bTime := b.SleptAt
	if bTime.IsZero() {
		bTime = b.CreatedAt
	}
	if !aTime.Equal(bTime) {
		return aTime.Before(bTime)
	}
	return a.Address < b.Address
}
