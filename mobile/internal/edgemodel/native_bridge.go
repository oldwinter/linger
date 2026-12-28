package edgemodel

import (
	"context"
	"errors"
	"strings"
	"sync"
)

// BridgeCandidate describes one loopback HTTP or unix:// IPC endpoint probed
// during local native inference bridge discovery.
type BridgeCandidate struct {
	Name        string      `json:"name,omitempty"`
	Backend     BackendKind `json:"backend"`
	URL         string      `json:"url"`
	BearerToken string      `json:"-"`
}

// NativeBridgeInfo describes the host platform's native on-device inference
// runtime capabilities and prioritized loopback bridge candidates.
type NativeBridgeInfo struct {
	Platform             string            `json:"platform"` // "ios" | "android" | runtime.GOOS
	PrimaryBackend       BackendKind       `json:"primary_backend"`
	SupportedBackends    []BackendKind     `json:"supported_backends"`
	SupportsAppGroupUnix bool              `json:"supports_app_group_unix"`
	AppGroupSocketPath   string            `json:"app_group_socket_path,omitempty"`
	DefaultCandidates    []BridgeCandidate `json:"default_candidates"`
}

// BridgeProbeAttempt records the outcome of validating and probing a single candidate.
type BridgeProbeAttempt struct {
	Candidate BridgeCandidate `json:"candidate"`
	Result    ProbeResult     `json:"result"`
	Rejected  bool            `json:"rejected,omitempty"`
	Error     string          `json:"error,omitempty"`
}

// DiscoveryResult contains the winning local loopback bridge engine (if found)
// along with per-candidate attempts in priority order.
type DiscoveryResult struct {
	Engine    *LocalBridgeEngine   `json:"-"`
	Candidate BridgeCandidate      `json:"candidate"`
	Probe     ProbeResult          `json:"probe"`
	Attempts  []BridgeProbeAttempt `json:"attempts"`
}

var (
	appGroupSocketMu   sync.RWMutex
	appGroupSocketPath string
)

// ConfigureAppGroupSocket sets or clears an optional local Unix domain socket
// path (for example inside an iOS App Group container or Android private app
// directory) prepended to DefaultPlatformBridgeCandidates.
func ConfigureAppGroupSocket(socketPath string) error {
	trimmed := strings.TrimSpace(socketPath)
	if trimmed == "" {
		appGroupSocketMu.Lock()
		appGroupSocketPath = ""
		appGroupSocketMu.Unlock()
		return nil
	}
	if !strings.HasPrefix(strings.ToLower(trimmed), "unix://") {
		trimmed = "unix://" + trimmed
	}
	cleaned, err := ValidateLoopbackBridgeURL(trimmed)
	if err != nil {
		return err
	}
	appGroupSocketMu.Lock()
	appGroupSocketPath = cleaned
	appGroupSocketMu.Unlock()
	return nil
}

// ConfiguredAppGroupSocket returns the currently registered unix:// app-group socket URL, if any.
func ConfiguredAppGroupSocket() string {
	appGroupSocketMu.RLock()
	defer appGroupSocketMu.RUnlock()
	return appGroupSocketPath
}

// CurrentNativeBridgeInfo returns the build-platform NativeBridgeInfo snapshot.
func CurrentNativeBridgeInfo() NativeBridgeInfo {
	return platformNativeBridgeInfo(ConfiguredAppGroupSocket())
}

// DefaultPlatformBridgeCandidates returns the host platform's prioritized loopback
// endpoints (including any configured unix:// app-group socket).
func DefaultPlatformBridgeCandidates() []BridgeCandidate {
	info := CurrentNativeBridgeInfo()
	return append([]BridgeCandidate(nil), info.DefaultCandidates...)
}

// IOSBridgeCandidates builds the prioritized iOS loopback bridge candidate list:
// optional app-group unix socket, Apple Foundation Models (11435), and MLX-Swift (11436).
func IOSBridgeCandidates(appGroupSocket string) []BridgeCandidate {
	out := make([]BridgeCandidate, 0, 3)
	if sock := normalizeOptionalUnixCandidate(appGroupSocket); sock != "" {
		out = append(out, BridgeCandidate{
			Name:    "ios-app-group-ipc",
			Backend: BackendAppleFM,
			URL:     sock,
		})
	}
	out = append(out,
		BridgeCandidate{
			Name:    "ios-apple-fm",
			Backend: BackendAppleFM,
			URL:     DefaultLocalBridgeURL,
		},
		BridgeCandidate{
			Name:    "ios-mlx-swift",
			Backend: BackendMLXSwift,
			URL:     DefaultMLXSwiftBridgeURL,
		},
	)
	return out
}

// AndroidBridgeCandidates builds the prioritized Android loopback bridge candidate list:
// optional app-local unix socket, primary loopback bridge (11435), and LiteRT port (11437).
func AndroidBridgeCandidates(appGroupSocket string) []BridgeCandidate {
	out := make([]BridgeCandidate, 0, 3)
	if sock := normalizeOptionalUnixCandidate(appGroupSocket); sock != "" {
		out = append(out, BridgeCandidate{
			Name:    "android-local-ipc",
			Backend: BackendLiteRT,
			URL:     sock,
		})
	}
	out = append(out,
		BridgeCandidate{
			Name:    "android-primary",
			Backend: BackendLiteRT,
			URL:     DefaultLocalBridgeURL,
		},
		BridgeCandidate{
			Name:    "android-litert",
			Backend: BackendLiteRT,
			URL:     DefaultLiteRTBridgeURL,
		},
	)
	return out
}

// OtherBridgeCandidates builds the prioritized desktop/dev loopback candidate list:
// optional local unix socket, primary port (11435), MLX-Swift (11436), and LiteRT (11437).
func OtherBridgeCandidates(appGroupSocket string) []BridgeCandidate {
	out := make([]BridgeCandidate, 0, 4)
	if sock := normalizeOptionalUnixCandidate(appGroupSocket); sock != "" {
		out = append(out, BridgeCandidate{
			Name:    "local-unix-ipc",
			Backend: BackendAuto,
			URL:     sock,
		})
	}
	out = append(out,
		BridgeCandidate{
			Name:    "local-primary",
			Backend: BackendAuto,
			URL:     DefaultLocalBridgeURL,
		},
		BridgeCandidate{
			Name:    "local-mlx-swift",
			Backend: BackendMLXSwift,
			URL:     DefaultMLXSwiftBridgeURL,
		},
		BridgeCandidate{
			Name:    "local-litert",
			Backend: BackendLiteRT,
			URL:     DefaultLiteRTBridgeURL,
		},
	)
	return out
}

func normalizeOptionalUnixCandidate(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if !strings.HasPrefix(strings.ToLower(trimmed), "unix://") {
		trimmed = "unix://" + trimmed
	}
	cleaned, err := ValidateLoopbackBridgeURL(trimmed)
	if err != nil {
		return ""
	}
	return cleaned
}

// AutoDiscoverLocalBridge probes platform-ordered loopback endpoints and returns
// the highest-priority reachable LocalBridgeEngine. Every candidate is strictly
// validated with ValidateLoopbackBridgeURL before any dial so zero non-loopback
// network traffic is ever sent.
func AutoDiscoverLocalBridge(ctx context.Context, candidates ...BridgeCandidate) (DiscoveryResult, error) {
	list := candidates
	if len(list) == 0 {
		list = DefaultPlatformBridgeCandidates()
	}

	// Filter empty entries and deduplicate by trimmed URL while keeping priority order.
	deduped := make([]BridgeCandidate, 0, len(list))
	seen := make(map[string]struct{}, len(list))
	for _, c := range list {
		raw := strings.TrimRight(strings.TrimSpace(c.URL), "/")
		if raw == "" {
			continue
		}
		if _, dup := seen[raw]; dup {
			continue
		}
		seen[raw] = struct{}{}
		c.URL = raw
		deduped = append(deduped, c)
	}
	if len(deduped) == 0 {
		return DiscoveryResult{}, ErrNoLocalBridgeFound
	}

	type probeOutcome struct {
		engine  *LocalBridgeEngine
		attempt BridgeProbeAttempt
		done    bool
	}

	outcomes := make([]probeOutcome, len(deduped))
	validIndices := make([]int, 0, len(deduped))
	var rejectErr error

	// Phase 1: Strictly validate every candidate BEFORE creating any engine or socket.
	for i, c := range deduped {
		cleaned, err := ValidateLoopbackBridgeURL(c.URL)
		if err != nil || cleaned == "" {
			if err == nil {
				err = ErrBridgeNotLoopback
			}
			if rejectErr == nil || !errors.Is(rejectErr, ErrBridgeNotLoopback) {
				rejectErr = ErrBridgeNotLoopback
			}
			outcomes[i] = probeOutcome{
				done: true,
				attempt: BridgeProbeAttempt{
					Candidate: c,
					Rejected:  true,
					Error:     redactTokenString(err.Error(), c.BearerToken),
				},
			}
			continue
		}
		c.URL = cleaned
		eng, err := NewLocalBridgeEngineWithToken(c.Backend, cleaned, c.BearerToken)
		if err != nil {
			if rejectErr == nil {
				rejectErr = err
			}
			outcomes[i] = probeOutcome{
				done: true,
				attempt: BridgeProbeAttempt{
					Candidate: c,
					Rejected:  errors.Is(err, ErrBridgeNotLoopback) || errors.Is(err, ErrInvalidBridgeToken),
					Error:     redactTokenString(err.Error(), c.BearerToken),
				},
			}
			continue
		}
		outcomes[i].engine = eng
		outcomes[i].attempt.Candidate = c
		validIndices = append(validIndices, i)
	}

	if len(validIndices) == 0 {
		attempts := make([]BridgeProbeAttempt, len(outcomes))
		for i := range outcomes {
			attempts[i] = outcomes[i].attempt
		}
		if rejectErr != nil {
			return DiscoveryResult{Attempts: attempts}, rejectErr
		}
		return DiscoveryResult{Attempts: attempts}, ErrNoLocalBridgeFound
	}

	if err := ctx.Err(); err != nil {
		attempts := make([]BridgeProbeAttempt, len(outcomes))
		for i := range outcomes {
			attempts[i] = outcomes[i].attempt
			if outcomes[i].engine != nil {
				outcomes[i].engine.Close()
			}
		}
		return DiscoveryResult{Attempts: attempts}, err
	}

	// Phase 2: Probe valid loopback candidates concurrently while resolving the
	// winner strictly by lowest candidate index (highest priority).
	probeCtx, cancelProbes := context.WithCancel(ctx)
	defer cancelProbes()

	var (
		mu   sync.Mutex
		wg   sync.WaitGroup
		done = make(chan int, len(validIndices))
	)

	for _, idx := range validIndices {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			eng := outcomes[i].engine
			token := outcomes[i].attempt.Candidate.BearerToken
			res, err := eng.Probe(probeCtx)
			mu.Lock()
			outcomes[i].attempt.Result = res
			if err != nil {
				outcomes[i].attempt.Error = redactTokenString(err.Error(), token)
			}
			outcomes[i].done = true
			mu.Unlock()
			done <- i
		}(idx)
	}

	winnerIdx := -1
	nextIdx := 0
	completed := 0

	advancePriority := func() bool {
		mu.Lock()
		defer mu.Unlock()
		for nextIdx < len(outcomes) && outcomes[nextIdx].done {
			if !outcomes[nextIdx].attempt.Rejected && outcomes[nextIdx].attempt.Result.Reachable {
				winnerIdx = nextIdx
				return true
			}
			nextIdx++
		}
		return false
	}

	if !advancePriority() {
		for completed < len(validIndices) {
			<-done
			completed++
			if advancePriority() {
				// Cancel any remaining lower-priority probes once our highest-priority
				// candidate has succeeded.
				cancelProbes()
				break
			}
		}
	} else {
		cancelProbes()
	}

	wg.Wait()

	attempts := make([]BridgeProbeAttempt, len(outcomes))
	for i := range outcomes {
		attempts[i] = outcomes[i].attempt
		if i != winnerIdx && outcomes[i].engine != nil {
			outcomes[i].engine.Close()
		}
	}
	if winnerIdx >= 0 {
		win := outcomes[winnerIdx]
		cand := win.attempt.Candidate
		cand.Backend = win.attempt.Result.Backend
		return DiscoveryResult{
			Engine:    win.engine,
			Candidate: cand,
			Probe:     win.attempt.Result,
			Attempts:  attempts,
		}, nil
	}
	if err := ctx.Err(); err != nil {
		return DiscoveryResult{Attempts: attempts}, err
	}
	return DiscoveryResult{Attempts: attempts}, ErrNoLocalBridgeFound
}
