package localhealth

import (
	"context"
	"sync"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const defaultSummaryFlightTimeout = 30 * time.Second

// GetTenantSummary concurrently gathers lightweight health summaries across the
// viewer's Local Computers without letting offline or legacy Daemons fail the rollup.
// Concurrent requests for the same viewer coalesce in-flight on a detached
// bounded context so canceling the first caller does not abort coalesced peers.
func (o *Orchestrator) GetTenantSummary(
	ctx context.Context,
	viewer ViewerContext,
) (httpapi.TenantLocalHealthSummaryResponse, error) {
	empty := httpapi.TenantLocalHealthSummaryResponse{
		HighestSeverity: httpapi.LocalHealthSummarySeverityNone,
		ActionableCount: 0,
		RegressedCount:  0,
		Computers:       []httpapi.LocalHealthComputerSummary{},
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	if o.agents == nil {
		return empty, nil
	}
	key := viewer.TenantID + "\x00" + viewer.AccountID + "\x00" + viewer.ActorID
	ch := o.summaryFlight.DoChan(key, func() (any, error) {
		flightCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), o.summaryFlightTimeout())
		defer cancel()
		return o.loadTenantSummary(flightCtx, viewer)
	})
	select {
	case <-ctx.Done():
		return empty, ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return empty, res.Err
		}
		return cloneTenantLocalHealthSummaryResponse(res.Val.(httpapi.TenantLocalHealthSummaryResponse)), nil
	}
}

func (o *Orchestrator) summaryFlightTimeout() time.Duration {
	if o.summaryTTL*2 > defaultSummaryFlightTimeout {
		return o.summaryTTL * 2
	}
	return defaultSummaryFlightTimeout
}

func (o *Orchestrator) loadTenantSummary(
	ctx context.Context,
	viewer ViewerContext,
) (httpapi.TenantLocalHealthSummaryResponse, error) {
	resp := httpapi.TenantLocalHealthSummaryResponse{
		HighestSeverity: httpapi.LocalHealthSummarySeverityNone,
		ActionableCount: 0,
		RegressedCount:  0,
		Computers:       []httpapi.LocalHealthComputerSummary{},
	}
	if o.agents == nil {
		return resp, nil
	}
	computers, err := o.agents.ListOwnedComputers(ctx, viewer.TenantID, viewer.ActorID)
	if err != nil {
		return resp, err
	}
	if len(computers) == 0 {
		return resp, nil
	}

	summaries := make([]httpapi.LocalHealthComputerSummary, len(computers))
	sem := make(chan struct{}, maxSummaryConcurrency)
	var wg sync.WaitGroup
	now := o.now()

	for i, comp := range computers {
		isOwner := viewer.ActorID != "" && comp.OwnerActorID == viewer.ActorID
		if !comp.Online || o.daemon == nil {
			summaries[i] = placeholderComputerSummary(comp, false, true, isOwner, now)
			continue
		}
		wg.Add(1)
		go func(idx int, c ComputerInfo, owner bool) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			callCtx, cancel := context.WithTimeout(ctx, o.summaryTTL)
			defer cancel()

			raw, callErr := o.daemon.Dispatch(callCtx, c, "local_health_summary", map[string]any{
				"computer_id": c.ComputerID,
			})
			if callErr != nil {
				if isUnsupportedError(callErr) {
					summaries[idx] = placeholderComputerSummary(c, true, false, owner, now)
					return
				}
				summaries[idx] = placeholderComputerSummary(c, false, true, owner, now)
				return
			}
			decoded, decErr := convertJSON[httpapi.LocalHealthComputerSummary](raw)
			if decErr != nil {
				summaries[idx] = placeholderComputerSummary(c, true, false, owner, now)
				return
			}
			decoded.ComputerId = c.ComputerID
			if decoded.ComputerName == "" {
				decoded.ComputerName = c.DisplayName
			}
			decoded.Online = true
			decoded.Supported = true
			decoded.ViewerIsOwner = owner
			if !owner {
				redactSummaryForNonOwner(&decoded)
			}
			if decoded.EngineKind == "" {
				decoded.EngineKind = httpapi.LocalHealthEngineKindNone
			}
			if decoded.Status == "" {
				decoded.Status = httpapi.LocalHealthStatusCollecting
			}
			if decoded.MinSampleTurns < 1 {
				decoded.MinSampleTurns = defaultMinSampleTurns
			}
			if decoded.UpdatedAtMs <= 0 {
				decoded.UpdatedAtMs = now.UTC().UnixMilli()
			}
			summaries[idx] = decoded
		}(i, comp, isOwner)
	}
	wg.Wait()

	resp.Computers = summaries
	for _, s := range summaries {
		if s.Online && s.Supported && s.ViewerIsOwner {
			resp.ActionableCount += s.ActionableFindingCount
			if s.Status == httpapi.LocalHealthStatusRegressed || s.RollbackRecommended ||
				(s.VerificationVerdict != nil && *s.VerificationVerdict == httpapi.LocalHealthVerificationVerdictRegressed) {
				resp.RegressedCount++
			}
		}
		sev := summarySeverityForComputer(s)
		if severityRank(sev) > severityRank(resp.HighestSeverity) {
			resp.HighestSeverity = sev
		}
	}
	return resp, nil
}

func cloneTenantLocalHealthSummaryResponse(in httpapi.TenantLocalHealthSummaryResponse) httpapi.TenantLocalHealthSummaryResponse {
	out := in
	out.Computers = make([]httpapi.LocalHealthComputerSummary, len(in.Computers))
	for i, c := range in.Computers {
		cloned := c
		cloned.ActiveReportFingerprint = cloneLocalHealthPtr(c.ActiveReportFingerprint)
		cloned.ActiveReportId = cloneLocalHealthPtr(c.ActiveReportId)
		cloned.SnoozedUntilMs = cloneLocalHealthPtr(c.SnoozedUntilMs)
		cloned.TopBottleneckCode = cloneLocalHealthPtr(c.TopBottleneckCode)
		cloned.TopRuleId = cloneLocalHealthPtr(c.TopRuleId)
		cloned.VerificationVerdict = cloneLocalHealthPtr(c.VerificationVerdict)
		out.Computers[i] = cloned
	}
	return out
}

func cloneLocalHealthPtr[T any](in *T) *T {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}
