package main

import (
	"context"
	"errors"
	"strings"

	lingercontrol "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
)

func (c *controlController) ForegroundLeaseStatus(context.Context) (any, error) {
	return map[string]any{
		"lease":                    c.daemon.ExternalForegroundLeaseStatus(),
		"active_computer_use_apps": c.daemon.ActiveComputerUseApps(),
	}, nil
}

func (c *controlController) UpdateForegroundLease(_ context.Context, req lingercontrol.DesktopForegroundLeaseRequest) (any, error) {
	switch req.Action {
	case "acquire", "renew":
		snap, err := c.daemon.AcquireExternalForegroundLease(localtools.ExternalForegroundLeaseRequest{
			Action:                  req.Action,
			HolderID:                req.HolderID,
			OwnerKind:               req.OwnerKind,
			Mode:                    req.Mode,
			TTLMS:                   req.TTLMS,
			DeferLocalUnifiedMemory: req.DeferLocalUnifiedMemory,
		})
		if errors.Is(err, localtools.ErrExternalLeaseConflict) {
			return nil, lingercontrol.ErrForegroundLeaseConflict
		}
		if errors.Is(err, localtools.ErrInvalidExternalLeaseMode) {
			return nil, lingercontrol.ErrInvalidForegroundLeaseMode
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"lease": snap}, nil
	case "release":
		if strings.TrimSpace(req.HolderID) == "" {
			return nil, errors.New("release requires holder_id")
		}
		return map[string]any{"lease": c.daemon.ReleaseExternalForegroundLease(req.HolderID)}, nil
	case "release_all":
		c.daemon.ReleaseAllExternalForegroundLeases()
		return map[string]any{"lease": c.daemon.ExternalForegroundLeaseStatus()}, nil
	default:
		return nil, errors.New("unsupported foreground lease action")
	}
}

func (c *controlController) StopAllDesktopComputerUse(context.Context) (any, error) {
	c.daemon.StopAllComputerUse()
	return map[string]any{"stopped": true}, nil
}
