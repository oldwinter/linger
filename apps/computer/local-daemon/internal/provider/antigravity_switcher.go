package provider

import (
	"errors"
	"log/slog"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// AntigravityAccountSwitcherOptions configures a provider-wired Antigravity
// native credential compare-and-swap switcher.
type AntigravityAccountSwitcherOptions struct {
	Cooldown         *QuotaCooldownTracker
	ResolveStore     func(environment map[string]string) (localworkspace.AntigravityCredentialStore, error)
	Revision         func(environment map[string]string) string
	EvictResidents   func() error
	AfterInvalidated func(result localworkspace.AntigravityCredentialSwitchResult) error
	Logger           *slog.Logger
}

// NewAntigravityAccountSwitcher returns a serialized Antigravity native
// credential CAS switcher that automatically clears active Antigravity quota
// cooldowns and evicts parked `agy acp` resident processes immediately after
// every verified credential switch.
func NewAntigravityAccountSwitcher(opts AntigravityAccountSwitcherOptions) *localworkspace.AntigravityCredentialSwitcher {
	evict := opts.EvictResidents
	if evict == nil {
		evict = native.StopParkedAntigravityResidentsForCredentials
	}
	return localworkspace.NewAntigravityCredentialSwitcher(localworkspace.AntigravityCredentialSwitcherOptions{
		ResolveStore: opts.ResolveStore,
		Revision:     opts.Revision,
		Logger:       opts.Logger,
		OnSwitched: func(result localworkspace.AntigravityCredentialSwitchResult) error {
			if opts.Cooldown != nil {
				opts.Cooldown.ClearRuntime("antigravity")
			}
			var errs []error
			if err := evict(); err != nil {
				errs = append(errs, err)
			}
			if opts.AfterInvalidated != nil {
				if err := opts.AfterInvalidated(result); err != nil {
					errs = append(errs, err)
				}
			}
			return errors.Join(errs...)
		},
	})
}
