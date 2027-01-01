package daemon

import (
	"context"
	"errors"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const localUnifiedMemoryDeferCap = 8 * time.Second

// isUnifiedMemoryDeferHost reports whether this host shares unified memory
// between local loopback inference and an active foreground Skydive session.
// Overridden in tests.
var isUnifiedMemoryDeferHost = func() bool {
	return runtime.GOOS == "darwin"
}

type externalLeaseController interface {
	AcquireExternalForegroundLease(req localtools.ExternalForegroundLeaseRequest) (localtools.ExternalForegroundLeaseSnapshot, error)
	ReleaseExternalForegroundLease(holderID string) localtools.ExternalForegroundLeaseSnapshot
	ReleaseAllExternalForegroundLeases()
	ExternalForegroundLeaseStatus() localtools.ExternalForegroundLeaseSnapshot
	WaitForLocalUnifiedMemoryWindow(ctx context.Context, maxWait time.Duration) error
}

// ErrExternalLeaseUnavailable reports that no external foreground lease
// controller is attached to the Daemon (for example when local tools are not
// initialized).
var ErrExternalLeaseUnavailable = errors.New("external foreground lease controller is unavailable")

// AcquireExternalForegroundLease acquires or renews the TTL-bounded external
// foreground physical desktop lease (drive mode only).
func (d *Daemon) AcquireExternalForegroundLease(req localtools.ExternalForegroundLeaseRequest) (localtools.ExternalForegroundLeaseSnapshot, error) {
	controller, ok := d.localTools.(externalLeaseController)
	if !ok {
		return localtools.ExternalForegroundLeaseSnapshot{}, ErrExternalLeaseUnavailable
	}
	return controller.AcquireExternalForegroundLease(req)
}

// ReleaseExternalForegroundLease releases the external foreground lease held by
// holderID.
func (d *Daemon) ReleaseExternalForegroundLease(holderID string) localtools.ExternalForegroundLeaseSnapshot {
	controller, ok := d.localTools.(externalLeaseController)
	if !ok {
		return localtools.ExternalForegroundLeaseSnapshot{}
	}
	return controller.ReleaseExternalForegroundLease(holderID)
}

// ReleaseAllExternalForegroundLeases unconditionally releases any active
// external foreground lease (for example on Desktop stdin EOF).
func (d *Daemon) ReleaseAllExternalForegroundLeases() {
	if controller, ok := d.localTools.(externalLeaseController); ok {
		controller.ReleaseAllExternalForegroundLeases()
	}
}

// ExternalForegroundLeaseStatus returns the current external foreground desktop
// lease status snapshot.
func (d *Daemon) ExternalForegroundLeaseStatus() localtools.ExternalForegroundLeaseSnapshot {
	controller, ok := d.localTools.(externalLeaseController)
	if !ok {
		return localtools.ExternalForegroundLeaseSnapshot{}
	}
	return controller.ExternalForegroundLeaseStatus()
}

func isLocalLoopbackKitModel(model string) bool {
	norm := localmodels.NormalizeLocalPiModel(model)
	providerName, id, ok := strings.Cut(norm, "/")
	if !ok || strings.TrimSpace(id) == "" {
		return false
	}
	lowerProvider := strings.ToLower(strings.TrimSpace(providerName))
	return strings.HasPrefix(lowerProvider, "localmodels-lib-") &&
		!strings.HasPrefix(lowerProvider, "localmodels-lib-remote.")
}

// WaitForLocalUnifiedMemoryIdle waits lock-free for up to 8 seconds while an
// active external foreground lease requests unified-memory deferral on Apple
// Silicon for a managed local loopback Kit model. Remote Kits, BYOK, and
// discrete-GPU hosts never defer and rely on PolyStrata BYIELD preemption.
func (d *Daemon) WaitForLocalUnifiedMemoryIdle(ctx context.Context, model string) error {
	if !isUnifiedMemoryDeferHost() || !isLocalLoopbackKitModel(model) {
		return nil
	}
	controller, ok := d.localTools.(externalLeaseController)
	if !ok {
		return nil
	}
	return controller.WaitForLocalUnifiedMemoryWindow(ctx, localUnifiedMemoryDeferCap)
}
