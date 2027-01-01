package localmodels

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type omlxActiveBench struct {
	id       string
	modelID  string
	servedID string
	baseURL  string
	cancel   context.CancelFunc
	done     chan struct{}
	canceled bool
}

type omlxBenchCoordinator struct {
	mu     sync.Mutex
	active *omlxActiveBench
}

func (b *OMLXBackend) benchCoordinator() *omlxBenchCoordinator {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.bench == nil {
		b.bench = &omlxBenchCoordinator{}
	}
	return b.bench
}

// omlxBenchReservation tracks an in-flight OM6 benchmark admission registered
// under Library.mu so foreground inference leases (AcquireUseCheckedWithError
// and AcquireAuxiliaryUseCheckedWithError) and benchmark dispatch share one
// atomic admission lock without ever blocking foreground chat.
type omlxBenchReservation struct {
	backend               *OMLXBackend
	benchID               string
	gen                   uint64
	preemptCancel         context.CancelFunc
	preemptedByForeground atomic.Bool
	dispatched            bool
}

func (r *omlxBenchReservation) wasPreemptedByForeground() bool {
	return r != nil && r.preemptedByForeground.Load()
}

func (l *Library) activeInferenceLeaseCountLocked() int {
	total := 0
	for _, act := range l.activity {
		if act != nil {
			total += act.activeLeases
		}
	}
	return total
}

func (l *Library) activeForegroundBusyLocked() bool {
	return l.activeInferenceLeaseCountLocked() > 0 || l.supplementalForegroundChats > 0
}

// EnterForegroundChat registers an active supplemental foreground chat session
// under Library.mu, immediately preempts any reserved or in-flight OM6
// benchmark without blocking foreground chat, and returns an idempotent release
// function.
func (l *Library) EnterForegroundChat() (release func()) {
	if l == nil {
		return func() {}
	}
	l.mu.Lock()
	l.supplementalForegroundChats++
	cancels := l.preemptOMLXBenchReservationsLocked()
	l.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			if l.supplementalForegroundChats > 0 {
				l.supplementalForegroundChats--
			}
			l.mu.Unlock()
		})
	}
}

// reserveOMLXBenchAdmission atomically verifies that no foreground inference
// lease or supplemental foreground chat is active and registers a preemptible
// benchmark reservation under l.mu before StartBench begins upstream probes.
func (l *Library) reserveOMLXBenchAdmission(
	backend *OMLXBackend,
	benchID string,
	preemptCancel context.CancelFunc,
) (*omlxBenchReservation, error) {
	if l == nil {
		return nil, nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.stoppingCount > 0 {
		return nil, errOMLXDeliberateStop
	}
	if l.activeForegroundBusyLocked() {
		return nil, ErrOMLXBusyActiveChat
	}
	if l.omlxBenchReservations == nil {
		l.omlxBenchReservations = make(map[*OMLXBackend]*omlxBenchReservation)
	}
	if l.omlxBenchReservations[backend] != nil {
		return nil, ErrOMLXBenchAlreadyRunning
	}
	l.omlxBenchGen++
	res := &omlxBenchReservation{
		backend:       backend,
		benchID:       benchID,
		gen:           l.omlxBenchGen,
		preemptCancel: preemptCancel,
	}
	l.omlxBenchReservations[backend] = res
	return res, nil
}

// commitOMLXBenchDispatch atomically verifies under l.mu right before
// dispatching POST /admin/api/bench/start that no foreground inference lease
// arrived or preempted the reservation during preflight probing.
func (l *Library) commitOMLXBenchDispatch(res *omlxBenchReservation) error {
	if l == nil || res == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.stoppingCount > 0 {
		return errOMLXDeliberateStop
	}
	if l.omlxBenchReservations[res.backend] != res {
		return ErrOMLXBusyActiveChat
	}
	if res.preemptedByForeground.Load() || l.activeForegroundBusyLocked() {
		return ErrOMLXBusyActiveChat
	}
	res.dispatched = true
	return nil
}

// releaseOMLXBenchAdmission removes the reservation under l.mu after StartBench
// finishes (including any bounded upstream cancel cleanup).
func (l *Library) releaseOMLXBenchAdmission(res *omlxBenchReservation) {
	if l == nil || res == nil {
		return
	}
	l.mu.Lock()
	if l.omlxBenchReservations != nil && l.omlxBenchReservations[res.backend] == res {
		delete(l.omlxBenchReservations, res.backend)
	}
	l.mu.Unlock()
}

// preemptOMLXBenchReservationsLocked marks every active benchmark reservation
// as preempted by foreground chat and returns non-blocking cancel handles for
// the caller to invoke outside l.mu. Foreground chat never waits on benchmarks.
func (l *Library) preemptOMLXBenchReservationsLocked() []context.CancelFunc {
	if l == nil || len(l.omlxBenchReservations) == 0 {
		return nil
	}
	var cancels []context.CancelFunc
	for _, res := range l.omlxBenchReservations {
		if res == nil {
			continue
		}
		if !res.preemptedByForeground.Swap(true) && res.preemptCancel != nil {
			cancels = append(cancels, res.preemptCancel)
		}
	}
	return cancels
}

func omlxBenchBusyActiveChatResult(modelID, benchID string) OMLXBenchResult {
	return OMLXBenchResult{
		Supported: true,
		Reason:    OMLXDegradeReasonBusyActiveChat,
		BenchID:   benchID,
		ModelID:   modelID,
		Status:    "rejected",
		ErrorCode: OMLXDegradeReasonBusyActiveChat,
	}
}

// isOMLXBenchExplicitRejectStatus reports HTTP status codes that definitively
// prove upstream did not start a benchmark run (so cleanup does not need to
// send POST /admin/api/bench/cancel).
func isOMLXBenchExplicitRejectStatus(statusCode int) bool {
	switch statusCode {
	case http.StatusBadRequest,
		http.StatusUnauthorized,
		http.StatusForbidden,
		http.StatusNotFound,
		http.StatusMethodNotAllowed,
		http.StatusConflict,
		http.StatusUnprocessableEntity,
		http.StatusNotImplemented:
		return true
	default:
		return statusCode >= 300 && statusCode < 400
	}
}

// ValidateAndClampOMLXBenchRequest strictly validates model_id and numeric
// bounds for a local benchmark request, rejecting negative values or illegal
// model identifiers and clamping positive values into safe runtime bounds.
func ValidateAndClampOMLXBenchRequest(req OMLXBenchStartRequest) (OMLXBenchStartRequest, []string, error) {
	if !ValidOMLXServedModelPathSegment(req.ModelID) {
		return OMLXBenchStartRequest{}, nil, ErrInvalidOMLXModelPathSegment
	}
	if req.PromptTokens < 0 || req.OutputTokens < 0 || req.Runs < 0 {
		return OMLXBenchStartRequest{}, nil, ErrInvalidOMLXBenchParams
	}
	var clamped []string
	out := OMLXBenchStartRequest{
		ModelID:      req.ModelID,
		PromptTokens: req.PromptTokens,
		OutputTokens: req.OutputTokens,
		Runs:         req.Runs,
	}
	if out.PromptTokens == 0 {
		out.PromptTokens = DefaultOMLXBenchPromptTokens
	} else if out.PromptTokens < MinOMLXBenchPromptTokens {
		out.PromptTokens = MinOMLXBenchPromptTokens
		clamped = append(clamped, "prompt_tokens")
	} else if out.PromptTokens > MaxOMLXBenchPromptTokens {
		out.PromptTokens = MaxOMLXBenchPromptTokens
		clamped = append(clamped, "prompt_tokens")
	}

	if out.OutputTokens == 0 {
		out.OutputTokens = DefaultOMLXBenchOutputTokens
	} else if out.OutputTokens < MinOMLXBenchOutputTokens {
		out.OutputTokens = MinOMLXBenchOutputTokens
		clamped = append(clamped, "output_tokens")
	} else if out.OutputTokens > MaxOMLXBenchOutputTokens {
		out.OutputTokens = MaxOMLXBenchOutputTokens
		clamped = append(clamped, "output_tokens")
	}

	if out.Runs == 0 {
		out.Runs = DefaultOMLXBenchRuns
	} else if out.Runs < MinOMLXBenchRuns {
		out.Runs = MinOMLXBenchRuns
		clamped = append(clamped, "runs")
	} else if out.Runs > MaxOMLXBenchRuns {
		out.Runs = MaxOMLXBenchRuns
		clamped = append(clamped, "runs")
	}

	return out, clamped, nil
}

func newOMLXBenchID() string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("bench-%d", time.Now().UTC().UnixNano())
	}
	return "bench-" + hex.EncodeToString(raw[:])
}

func validateOMLXBenchID(id string) bool {
	if id == "" {
		return true
	}
	if len(id) > 64 || id != strings.TrimSpace(id) {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '-' && c != '_' {
			return false
		}
	}
	return true
}

// CancelBench cancels the currently active benchmark on this managed oMLX
// backend, waits boundedly for the exclusive lock to release, and notifies
// upstream POST /admin/api/bench/cancel.
func (b *OMLXBackend) CancelBench(ctx context.Context, benchID string) (OMLXBenchCancelResult, error) {
	trimmedID := strings.TrimSpace(benchID)
	if !validateOMLXBenchID(trimmedID) {
		return OMLXBenchCancelResult{}, ErrInvalidOMLXBenchParams
	}
	if b == nil {
		return OMLXBenchCancelResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Status:    "idle",
		}, nil
	}
	if !b.CanAdminWrite() {
		return OMLXBenchCancelResult{
			Supported: false,
			Reason:    OMLXDegradeReasonReadOnlyExternalEngine,
			Status:    "rejected",
		}, ErrReadOnlyExternalEngine
	}
	if b.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(b.currentBaseURL()) == "" {
		return OMLXBenchCancelResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Status:    "idle",
		}, nil
	}

	coord := b.benchCoordinator()
	coord.mu.Lock()
	active := coord.active
	if active == nil || (trimmedID != "" && active.id != trimmedID) {
		coord.mu.Unlock()
		return OMLXBenchCancelResult{
			Supported:  true,
			Cancelled:  false,
			BenchID:    trimmedID,
			Status:     "idle",
			ObservedAt: time.Now().UTC().Format(time.RFC3339),
		}, nil
	}
	active.canceled = true
	activeID := active.id
	activeBaseURL := active.baseURL
	activeServed := active.servedID
	cancelFn := active.cancel
	doneCh := active.done
	coord.mu.Unlock()

	cancelFn()

	// Wait boundedly for StartBench's deferred cleanup (including upstream cancel
	// and lock release) so lock release is guaranteed before CancelBench returns.
	if ctx == nil {
		ctx = context.Background()
	}
	waitTimeout := defaultOMLXBenchCancelWait + 500*time.Millisecond
	waitCtx, waitCancel := context.WithTimeout(ctx, waitTimeout)
	defer waitCancel()
	select {
	case <-doneCh:
	case <-waitCtx.Done():
		if activeBaseURL != "" {
			sendOMLXBenchCancelLoopback(activeBaseURL, b.apiKey, activeID, activeServed, b.client, defaultOMLXBenchCancelWait)
		}
	}
	return OMLXBenchCancelResult{
		Supported:  true,
		Cancelled:  true,
		BenchID:    activeID,
		Status:     "cancelled",
		ObservedAt: time.Now().UTC().Format(time.RFC3339),
	}, nil
}

// HasActiveBench reports whether a benchmark currently holds the exclusive
// lock on this backend.
func (b *OMLXBackend) HasActiveBench() bool {
	if b == nil {
		return false
	}
	coord := b.benchCoordinator()
	coord.mu.Lock()
	defer coord.mu.Unlock()
	return coord.active != nil
}
