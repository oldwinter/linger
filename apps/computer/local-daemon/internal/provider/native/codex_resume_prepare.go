package native

import (
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
)

// One quiet Room presence window. Expiry also covers configuration sources
// that are not reflected in the projected home. Skips never extend it.
const codexResumePrepareDelay = 5 * time.Minute

type codexResumeScope struct {
	home, contextKey, threadID string
}

type codexResumePrepare struct {
	scope            codexResumeScope
	fingerprint      string
	program, version string
	retryAt          time.Time
}

var codexResumePrepares = struct {
	sync.Mutex
	entries map[codexResumeScope]*codexResumePrepare
}{entries: make(map[codexResumeScope]*codexResumePrepare)}

func beginCodexResumePrepare(profile Profile, spec RunSpec, now time.Time) (*codexResumePrepare, error) {
	home := strings.TrimSpace(profile.Env["CODEX_HOME"])
	if home == "" || spec.ResumeID == "" || spec.WarmMCP {
		return nil, nil
	}
	scope := codexResumeScope{home, profile.ContextKey, spec.ResumeID}
	// The Run can carry different instructions and tools from a prepare.
	// Only compare inputs that affect the selected provider configuration.
	args := codexLaunchConfigArgs(profile, spec, home, slog.New(slog.DiscardHandler))
	fingerprint := codexBindingFingerprint(home, profile.CodexConfigDigest, profile.CodexModelProvider, args,
		RunSpec{Dir: spec.Dir, Model: spec.Model, Effort: spec.Effort})
	codexResumePrepares.Lock()
	defer codexResumePrepares.Unlock()
	entries := codexResumePrepares.entries
	// A Run can supply an operation-scoped gateway binding. Always let it
	// try and make its result supersede any older prepare.
	old := entries[scope]
	if spec.providerPrepare() && old != nil && old.fingerprint == fingerprint && old.program == profile.Program && old.version == profile.RuntimeVersion {
		if old.retryAt.IsZero() {
			return nil, fmt.Errorf("%w: Codex resume already in progress", ErrProviderPrepareNotEligible)
		}
		if now.Before(old.retryAt) {
			return nil, fmt.Errorf("%w: restore the original Codex model provider configuration to resume this thread", ErrProviderPrepareNotEligible)
		}
	}
	if old == nil && len(entries) >= codexThreadProviderLimit {
		var oldest *codexResumePrepare
		for _, entry := range entries {
			if !entry.retryAt.IsZero() && (oldest == nil || entry.retryAt.Before(oldest.retryAt)) {
				oldest = entry
			}
		}
		if oldest == nil {
			return nil, nil
		}
		delete(entries, oldest.scope)
	}
	entry := &codexResumePrepare{scope: scope, fingerprint: fingerprint, program: profile.Program, version: profile.RuntimeVersion}
	entries[scope] = entry
	return entry, nil
}

func (p *codexResumePrepare) finish(missing bool, now time.Time) {
	if p == nil {
		return
	}
	codexResumePrepares.Lock()
	defer codexResumePrepares.Unlock()
	if codexResumePrepares.entries[p.scope] != p {
		// A newer configuration or explicit Run superseded this prepare.
		return
	}
	if missing {
		p.retryAt = now.Add(codexResumePrepareDelay)
	} else {
		delete(codexResumePrepares.entries, p.scope)
	}
}
