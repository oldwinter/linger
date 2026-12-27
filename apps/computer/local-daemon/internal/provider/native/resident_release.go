package native

import (
	"errors"
	"log/slog"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

// ParkedResidentSnapshot describes one currently parked idle resident process
// for lightweight Resource Manager observability without inspecting process handles.
type ParkedResidentSnapshot struct {
	Provider    string
	AgentID     string
	ContextKey  string
	LineageOpID string
	RuntimeHome string
	Prestart    bool
}

// LiveResidentSnapshot describes any currently live resident process — whether
// parked idle in a resident table OR checked out and actively serving an
// Operation — so Resource Manager and operation hygiene never misclassify a
// reused resident as an orphan.
type LiveResidentSnapshot struct {
	PID          int
	Provider     string
	AgentID      string
	ContextKey   string
	LineageOpID  string
	ConsumerOpID string
	RuntimeHome  string
	Parked       bool
	Prestart     bool
}

// LiveResidentSnapshots returns metadata for all currently live (parked or
// actively leased) resident processes across all providers.
func LiveResidentSnapshots() []LiveResidentSnapshot {
	liveResidentMu.Lock()
	candidates := make([]*residency, 0, len(liveResidentEntries))
	for r := range liveResidentEntries {
		candidates = append(candidates, r)
	}
	liveResidentMu.Unlock()

	var dead []*residency
	out := make([]LiveResidentSnapshot, 0, len(candidates))
	for _, r := range candidates {
		if r.isConfirmedStopped() {
			dead = append(dead, r)
			continue
		}
		r.mu.Lock()
		pid := r.pid
		provider := r.provider
		agentID := r.agentID
		contextKey := r.contextKey
		lineageOpID := r.lineageOpID
		consumerOpID := r.consumerOpID
		runtimeHome := r.runtimeHome
		parked := r.parked
		prestart := r.prestart
		aliveFn := r.aliveFn
		r.mu.Unlock()
		if aliveFn != nil && !aliveFn() {
			dead = append(dead, r)
			continue
		}
		out = append(out, LiveResidentSnapshot{
			PID:          pid,
			Provider:     provider,
			AgentID:      agentID,
			ContextKey:   contextKey,
			LineageOpID:  lineageOpID,
			ConsumerOpID: consumerOpID,
			RuntimeHome:  runtimeHome,
			Parked:       parked,
			Prestart:     prestart,
		})
	}
	if len(dead) > 0 {
		for _, r := range dead {
			r.unregisterLineageOp()
		}
	}
	return out
}

type idleResidentCandidate struct {
	store         residentStore
	key           string
	parkSeq       uint64
	globalParkSeq uint64
	prestart      bool
}

// residentStore is the provider-independent view of one resident table
// that the cross-provider stop functions use.
type residentStore interface {
	// retireScope marks every matching entry retiring (reason "release")
	// and returns the count and a wait that stops them.
	retireScope(match func(*residency) bool) (int, func() error)
	// retireHome marks every entry bound to homePath retiring and returns the
	// count and a wait that confirms their exit.
	retireHome(reason, homePath string) (int, func() error)
	// retireIdle marks every currently parked non-retiring entry retiring and
	// returns the requested count and a wait returning confirmed stops.
	retireIdle(reason string) (int, func() (int, error))
	// idleCandidates lists currently parked non-retiring entries for daemon-wide cap checks.
	idleCandidates() []idleResidentCandidate
	// evictIdleCandidate retires one parked entry asynchronously if key and parkSeq still match.
	evictIdleCandidate(key string, parkSeq uint64, reason string) bool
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
	// setParkedIdle updates the run-parked idle TTL for future and re-armed parks.
	setParkedIdle(idle time.Duration) time.Duration
	// parkedSnapshots returns metadata for currently parked non-retiring residents.
	parkedSnapshots() []ParkedResidentSnapshot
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
	case "acp":
		if store := acpExternalResidentStore(); store != nil {
			return []residentStore{store}
		}
		return nil
	default:
		return nil
	}
}

// residentStoreForRuntime returns the primary interactive resident store for
// runtimeType. A runtime may expose more than one store, so callers that need
// to retire every store use residentStoresForProvider directly.
func residentStoreForRuntime(runtimeType string) residentStore {
	stores := residentStoresForProvider(runtimeType)
	if len(stores) == 0 {
		return nil
	}
	return stores[0]
}

// residentStores lists the provider tables in stop order: Codex, Claude,
// Pi, Antigravity, ACP. A provider without a table yet contributes nil.
func residentStores() []residentStore {
	stores := []residentStore{codexResidents, claudeResidents, claudeModelResidents, piResidentStore(), antigravityResidentStore(), antigravityPrintResidents, acpExternalResidentStore()}
	out := stores[:0]
	for _, store := range stores {
		if store != nil {
			out = append(out, store)
		}
	}
	return out
}

// retireStores marks the matching entries of every given store and returns
// the wait that stops them all. A failure in one store never skips the others.
func retireStores(stores []residentStore, match func(*residency) bool) func() (int, error) {
	type pending struct {
		count int
		wait  func() error
	}
	marked := make([]pending, 0, len(stores))
	for _, store := range stores {
		if store == nil {
			continue
		}
		count, wait := store.retireScope(match)
		marked = append(marked, pending{count: count, wait: wait})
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

func isRegisteredResidentStore(target residentStore) bool {
	for _, store := range residentStores() {
		if store == target {
			return true
		}
	}
	return false
}

// enforceSharedResidentIdleCap trims the oldest idle parked residents across
// all provider tables whenever total parked residents exceed the shared cap,
// preferring unadopted prestarts first and sparing the just-parked entry.
func enforceSharedResidentIdleCap(justParked residentStore, justParkedKey string) {
	enforceSharedResidentIdleCapAcross(residentStores(), int(sharedResidentIdleCap.Load()), justParked, justParkedKey)
}

func enforceSharedResidentIdleCapAcross(stores []residentStore, limit int, justParked residentStore, justParkedKey string) {
	if limit < 0 || len(stores) == 0 {
		return
	}
	var all []idleResidentCandidate
	for _, store := range stores {
		if store == nil {
			continue
		}
		all = append(all, store.idleCandidates()...)
	}
	excess := len(all) - limit
	if excess <= 0 {
		return
	}
	victims := make([]idleResidentCandidate, 0, len(all))
	for _, c := range all {
		if limit > 0 && justParked != nil && c.store == justParked && c.key == justParkedKey {
			continue
		}
		victims = append(victims, c)
	}
	sort.Slice(victims, func(i, j int) bool {
		if victims[i].prestart != victims[j].prestart {
			return victims[i].prestart
		}
		return victims[i].globalParkSeq < victims[j].globalParkSeq
	})
	for _, victim := range victims {
		if excess <= 0 {
			break
		}
		if victim.store.evictIdleCandidate(victim.key, victim.parkSeq, "shared_cap") {
			excess--
		}
	}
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

// RetireOtherParkedResidentsForContext marks parked interactive Context
// processes of every Runtime other than keepRuntimeType as retiring and
// returns the wait that stops them. It leaves the Context release fence alone
// so the replacement runtime can park for the same Context.
func RetireOtherParkedResidentsForContext(keepRuntimeType, contextKey string) func() (int, error) {
	if contextKey == "" {
		return func() (int, error) { return 0, nil }
	}
	keep := residentStoreForRuntime(keepRuntimeType)
	var stores []residentStore
	for _, runtimeType := range []string{"codex", "claude", "pi", "antigravity", "acp"} {
		if runtimeType == keepRuntimeType {
			continue
		}
		for _, store := range residentStoresForProvider(runtimeType) {
			if store == nil || store == keep {
				continue
			}
			stores = append(stores, store)
		}
	}
	return retireStores(stores, func(r *residency) bool { return r.contextKey == contextKey })
}

// StopOtherParkedResidentsForContext stops parked processes for a Context
// belonging to every interactive Runtime other than keepRuntimeType.
func StopOtherParkedResidentsForContext(keepRuntimeType, contextKey string) (int, error) {
	if contextKey == "" {
		return 0, nil
	}
	return RetireOtherParkedResidentsForContext(keepRuntimeType, contextKey)()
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

// TouchParkedResidentForContextRuntime reports whether a live process of
// runtimeType is parked for a Context and renews its idle reclaim deadline.
func TouchParkedResidentForContextRuntime(runtimeType, contextKey string) bool {
	if contextKey == "" {
		return false
	}
	found := false
	for _, store := range residentStoresForProvider(runtimeType) {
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

// EvictIdleResidentsDetailed stops all currently parked idle residents across
// all providers and returns (requested, confirmed, err) so callers can
// distinguish partial or failed evictions truthfully.
func EvictIdleResidentsDetailed(reason string) (int, int, error) {
	if strings.TrimSpace(reason) == "" {
		reason = "idle_evict"
	}
	type pending struct {
		count int
		wait  func() (int, error)
	}
	var marked []pending
	requested := 0
	for _, store := range residentStores() {
		count, wait := store.retireIdle(reason)
		if count > 0 {
			requested += count
			marked = append(marked, pending{count: count, wait: wait})
		}
	}
	if len(marked) == 0 {
		return 0, 0, nil
	}
	confirmed := 0
	var errs []error
	for _, entry := range marked {
		done, err := entry.wait()
		confirmed += done
		if err != nil {
			errs = append(errs, err)
		}
	}
	slog.Info("runner.resident.idle_evicted", "reason", reason, "requested", requested, "evicted", confirmed)
	return requested, confirmed, errors.Join(errs...)
}

// EvictIdleResidents stops all currently parked idle residents across all
// providers (for example under host memory pressure) without interrupting
// active turns or advancing global release fences.
func EvictIdleResidents(reason string) (int, error) {
	_, confirmed, err := EvictIdleResidentsDetailed(reason)
	return confirmed, err
}

// SetResidentIdleTTL updates the idle reclamation TTL across all resident
// provider tables and future tables created in this daemon process.
func SetResidentIdleTTL(ttl time.Duration) {
	if ttl <= 0 {
		ttl = DefaultResidentIdleTTL
	}
	sharedResidentIdleTTL.Store(int64(ttl))
	for _, store := range residentStores() {
		store.setParkedIdle(ttl)
	}
}

// ResidentIdleTTL returns the active daemon-wide parked resident idle TTL.
func ResidentIdleTTL() time.Duration {
	if ttl := time.Duration(sharedResidentIdleTTL.Load()); ttl > 0 {
		return ttl
	}
	return DefaultResidentIdleTTL
}

// ParkedResidentSnapshots returns metadata for all currently parked residents
// across every provider table without signaling or inspecting OS processes.
func ParkedResidentSnapshots() []ParkedResidentSnapshot {
	var out []ParkedResidentSnapshot
	for _, store := range residentStores() {
		out = append(out, store.parkedSnapshots()...)
	}
	return out
}

// StopAllParkedResidents stops every parked process of every provider. The
// Daemon calls it at shutdown.
func StopAllParkedResidents() (int, error) {
	advanceGlobalRelease()
	return retireScopes(func(*residency) bool { return true })()
}
