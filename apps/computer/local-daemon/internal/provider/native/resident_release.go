package native

import (
	"errors"
	"path/filepath"
	"runtime"
	"strings"
)

// residentStore is the provider-independent view of one resident table
// that the cross-provider stop functions use.
type residentStore interface {
	// retireScope marks every matching entry retiring (reason "release")
	// and returns the count and a wait that stops them.
	retireScope(match func(*residency) bool) (int, func() error)
	// retireHome marks every entry bound to homePath retiring and returns the
	// count and a wait that confirms their exit.
	retireHome(reason, homePath string) (int, func() error)
	// hasResidentForHome reports whether a live or retiring resident is bound
	// to homePath.
	hasResidentForHome(homePath string) bool
	// parkedFor reports a live, non-retiring entry of a Context.
	parkedFor(contextKey string) bool
	// touchParkedFor reports a live, non-retiring entry of a Context and
	// renews the idle deadline of matching unadopted prestarts.
	touchParkedFor(contextKey string) bool
	// prestartIdleSeqFor returns the idle timer generation of a live,
	// non-retiring parked prestart for a Context without mutating any timer.
	prestartIdleSeqFor(contextKey string) uint64
}

func cleanRuntimeHome(home string) string {
	trimmed := strings.TrimSpace(home)
	if trimmed == "" {
		return ""
	}
	return filepath.Clean(trimmed)
}

func sameRuntimeHomePath(left, right string) bool {
	a, b := cleanRuntimeHome(left), cleanRuntimeHome(right)
	if a == "" || b == "" {
		return false
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func codexRuntimeHomePath(specRuntimeHome, codexHome string) string {
	if clean := cleanRuntimeHome(specRuntimeHome); clean != "" {
		return clean
	}
	return cleanRuntimeHome(codexHome)
}

func claudeRuntimeHomePath(specRuntimeHome, sessionRoot string) string {
	if clean := cleanRuntimeHome(specRuntimeHome); clean != "" {
		return clean
	}
	root := cleanRuntimeHome(sessionRoot)
	if root != "" && filepath.Base(root) == "sessions" {
		return filepath.Dir(root)
	}
	return ""
}

func piRuntimeHomePath(specRuntimeHome, sessionDir string) string {
	if clean := cleanRuntimeHome(specRuntimeHome); clean != "" {
		return clean
	}
	dir := cleanRuntimeHome(sessionDir)
	if dir == "" {
		return ""
	}
	parent := filepath.Dir(dir)
	if filepath.Base(parent) == "sessions" {
		return filepath.Dir(parent)
	}
	return ""
}

func residentStoresForProvider(provider string) []residentStore {
	switch strings.TrimSpace(provider) {
	case "":
		return residentStores()
	case "codex":
		return []residentStore{codexResidents}
	case "claude":
		return []residentStore{claudeResidents}
	case "pi":
		if store := piResidentStore(); store != nil {
			return []residentStore{store}
		}
		return nil
	case "antigravity":
		var out []residentStore
		if store := antigravityResidentStore(); store != nil {
			out = append(out, store)
		}
		if antigravityPrintResidents != nil {
			out = append(out, antigravityPrintResidents)
		}
		return out
	default:
		return nil
	}
}

// residentStores lists the provider tables in stop order: Codex, Claude,
// Pi, Antigravity. A provider without a table yet contributes nil.
func residentStores() []residentStore {
	stores := []residentStore{codexResidents, claudeResidents, claudeModelResidents, piResidentStore(), antigravityResidentStore(), antigravityPrintResidents}
	out := stores[:0]
	for _, store := range stores {
		if store != nil {
			out = append(out, store)
		}
	}
	return out
}

// retireScopes marks the matching entries of every provider and returns
// the wait that stops them all. A failure in one provider never skips the
// others.
func retireScopes(match func(*residency) bool) func() (int, error) {
	type pending struct {
		count int
		wait  func() error
	}
	var marked []pending
	for _, store := range residentStores() {
		count, wait := store.retireScope(match)
		marked = append(marked, pending{count, wait})
	}
	return func() (int, error) {
		total := 0
		var errs []error
		for _, entry := range marked {
			total += entry.count
			if err := entry.wait(); err != nil {
				errs = append(errs, err)
			}
		}
		return total, errors.Join(errs...)
	}
}

// RetireParkedResidentsForContext stops reuse of a Context's parked
// processes at once and returns the wait that confirms their exit. A turn
// of the Context that settles later refuses to park.
func RetireParkedResidentsForContext(contextKey string) func() (int, error) {
	if contextKey == "" {
		return func() (int, error) { return 0, nil }
	}
	advanceContextRelease(contextKey)
	return retireScopes(func(r *residency) bool { return r.contextKey == contextKey })
}

// StopParkedResidentsForContext stops a Context's parked processes of every
// provider and waits for their exit.
func StopParkedResidentsForContext(contextKey string) (int, error) {
	if contextKey == "" {
		return 0, nil
	}
	return RetireParkedResidentsForContext(contextKey)()
}

// StopParkedResidentsForAgent stops an Agent's parked processes of every
// provider and waits for their exit.
func StopParkedResidentsForAgent(agentID string) (int, error) {
	if agentID == "" {
		return 0, nil
	}
	advanceAgentRelease(agentID)
	return retireScopes(func(r *residency) bool { return r.agentID == agentID })()
}

// ContextHasParkedResident reports whether a live process of any provider is
// parked for a Context, ready for its next Run.
func ContextHasParkedResident(contextKey string) bool {
	if contextKey == "" {
		return false
	}
	for _, store := range residentStores() {
		if store.parkedFor(contextKey) {
			return true
		}
	}
	return false
}

// TouchParkedResidentForContext reports whether a live process of any provider
// is parked for a Context, and renews the idle reclaim deadline of every
// matching unadopted prestart without short-circuiting across providers.
func TouchParkedResidentForContext(contextKey string) bool {
	if contextKey == "" {
		return false
	}
	found := false
	for _, store := range residentStores() {
		if store.touchParkedFor(contextKey) {
			found = true
		}
	}
	return found
}

// PrestartIdleSeqForContext returns the idle timer generation of a live,
// non-retiring parked prestart for a Context, or 0 when none is parked (or
// when the parked process is run-parked), without mutating any timer.
func PrestartIdleSeqForContext(contextKey string) uint64 {
	if contextKey == "" {
		return 0
	}
	for _, store := range residentStores() {
		if seq := store.prestartIdleSeqFor(contextKey); seq != 0 {
			return seq
		}
	}
	return 0
}

// StopParkedResidentForHome stops any parked or retiring resident process
// bound to homePath for provider (codex, claude, pi, antigravity). An empty
// provider checks every provider table.
func StopParkedResidentForHome(provider, homePath string) error {
	clean := cleanRuntimeHome(homePath)
	if clean == "" {
		return nil
	}
	stores := residentStoresForProvider(provider)
	if len(stores) == 0 {
		return nil
	}
	waits := make([]func() error, 0, len(stores))
	for _, store := range stores {
		_, wait := store.retireHome("runtime_home_prune", clean)
		waits = append(waits, wait)
	}
	var errs []error
	for _, wait := range waits {
		if err := wait(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// HasParkedResidentForHome reports whether a live or retiring resident of
// provider (or any provider when empty) is bound to homePath.
func HasParkedResidentForHome(provider, homePath string) bool {
	clean := cleanRuntimeHome(homePath)
	if clean == "" {
		return false
	}
	for _, store := range residentStoresForProvider(provider) {
		if store.hasResidentForHome(clean) {
			return true
		}
	}
	return false
}

// StopAllParkedResidents stops every parked process of every provider. The
// Daemon calls it at shutdown.
func StopAllParkedResidents() (int, error) {
	advanceGlobalRelease()
	return retireScopes(func(*residency) bool { return true })()
}
