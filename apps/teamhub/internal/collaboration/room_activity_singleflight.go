package collaboration

import (
	"context"
	"maps"
	"slices"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const roomActivitySingleflightTimeout = 30 * time.Second

// TenantRoomActivity lists the Account's Rooms with a running Agent Run or
// background Task, or with a failed latest Run, together with non-quiet
// background Tasks currently running for visible Rooms; a running Room is not
// also reported failed. Concurrent polls for the same Tenant and Account share
// one in-flight read with a detached bounded context so canceling the first
// caller does not abort coalesced peers.
func (s *Service) TenantRoomActivity(ctx context.Context, accountID, tenantID string) (httpapi.TenantRoomActivity, error) {
	if err := ctx.Err(); err != nil {
		return httpapi.TenantRoomActivity{}, err
	}
	key := tenantID + "\x00" + accountID
	ch := s.activityFlight.DoChan(key, func() (any, error) {
		flightCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), roomActivitySingleflightTimeout)
		defer cancel()
		return s.loadTenantRoomActivity(flightCtx, accountID, tenantID)
	})
	select {
	case <-ctx.Done():
		return httpapi.TenantRoomActivity{}, ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return httpapi.TenantRoomActivity{}, res.Err
		}
		return cloneTenantRoomActivity(res.Val.(httpapi.TenantRoomActivity)), nil
	}
}

func cloneTenantRoomActivity(in httpapi.TenantRoomActivity) httpapi.TenantRoomActivity {
	out := httpapi.TenantRoomActivity{
		RunningRoomIds: slices.Clone(in.RunningRoomIds),
		FailedRoomIds:  slices.Clone(in.FailedRoomIds),
	}
	if in.FailedRooms != nil {
		cloned := make([]httpapi.TenantFailedRoomRun, len(*in.FailedRooms))
		for i, item := range *in.FailedRooms {
			cloned[i] = cloneTenantFailedRoomRun(item)
		}
		out.FailedRooms = &cloned
	}
	if in.RunningTasks != nil {
		cloned := make([]httpapi.TenantRunningTask, len(*in.RunningTasks))
		for i, task := range *in.RunningTasks {
			cloned[i] = cloneTenantRunningTask(task)
		}
		out.RunningTasks = &cloned
	}
	if in.RunningRoomActivities != nil {
		cloned := maps.Clone(*in.RunningRoomActivities)
		out.RunningRoomActivities = &cloned
	}
	return out
}

func cloneTenantFailedRoomRun(in httpapi.TenantFailedRoomRun) httpapi.TenantFailedRoomRun {
	out := in
	out.Failure = cloneAgentRuntimeExecutionFailure(in.Failure)
	out.LatestActivity = cloneOptionalString(in.LatestActivity)
	out.StatusRoomId = cloneOptionalString(in.StatusRoomId)
	out.StatusRoomName = cloneOptionalString(in.StatusRoomName)
	out.VisibilityKind = cloneOptionalValue(in.VisibilityKind)
	out.VisibilityTitle = cloneOptionalString(in.VisibilityTitle)
	return out
}

func cloneAgentRuntimeExecutionFailure(in *httpapi.AgentRuntimeExecutionFailure) *httpapi.AgentRuntimeExecutionFailure {
	if in == nil {
		return nil
	}
	out := *in
	out.AccountEmail = cloneOptionalString(in.AccountEmail)
	out.Detail = cloneOptionalString(in.Detail)
	out.ExecutableOverride = cloneOptionalString(in.ExecutableOverride)
	out.ExecutableOverrideSource = cloneOptionalValue(in.ExecutableOverrideSource)
	out.McpDiagnosis = cloneAgentRuntimeMcpDiagnosis(in.McpDiagnosis)
	out.ProfileId = cloneOptionalString(in.ProfileId)
	out.QuotaResetsAt = cloneOptionalValue(in.QuotaResetsAt)
	out.RuntimeType = cloneOptionalValue(in.RuntimeType)
	out.RuntimeVersion = cloneOptionalString(in.RuntimeVersion)
	return &out
}

func cloneAgentRuntimeMcpDiagnosis(in *httpapi.AgentRuntimeMcpDiagnosis) *httpapi.AgentRuntimeMcpDiagnosis {
	if in == nil {
		return nil
	}
	out := *in
	out.AgentActorId = cloneOptionalString(in.AgentActorId)
	out.SettingsRoute = cloneOptionalString(in.SettingsRoute)
	if in.Servers != nil {
		servers := make([]httpapi.AgentRuntimeMcpServerDiagnosis, len(*in.Servers))
		for i, server := range *in.Servers {
			server.Detail = cloneOptionalString(server.Detail)
			servers[i] = server
		}
		out.Servers = &servers
	}
	return &out
}

func cloneTenantRunningTask(in httpapi.TenantRunningTask) httpapi.TenantRunningTask {
	out := in
	out.AssigneeName = cloneOptionalString(in.AssigneeName)
	out.AssigneeRoomId = cloneOptionalString(in.AssigneeRoomId)
	out.LatestSummary = cloneOptionalString(in.LatestSummary)
	return out
}

func cloneOptionalString(in *string) *string {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

func cloneOptionalValue[T any](in *T) *T {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}
