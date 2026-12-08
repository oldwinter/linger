package app

import (
	"math"
	"net/http"

	"github.com/gin-gonic/gin"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getAgentSystemStatus(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "system_status")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	view, err := a.sampleSystemTelemetryView(c.Request.Context(), computer, auth.SponsorActorID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "System telemetry is temporarily unavailable")
		return
	}
	resp := projectAgentSystemStatus(view)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func projectAgentSystemStatus(view httpapi.SystemTelemetryView) teamhubagentapi.AgentSystemStatusResponse {
	resp := teamhubagentapi.AgentSystemStatusResponse{
		ComputerId:        view.ComputerId,
		Online:            view.Online,
		Supported:         view.Supported,
		MemoryPressure:    teamhubagentapi.AgentSystemMemoryPressureUnknown,
		MemoryUsedGb:      0,
		MemoryTotalGb:     0,
		DiskFreeGb:        0,
		ThermalState:      teamhubagentapi.AgentSystemThermalStateUnknown,
		Bottleneck:        teamhubagentapi.AgentSystemBottleneckUnknown,
		ActiveModelsCount: 0,
	}
	if view.Telemetry == nil {
		return resp
	}
	mem := view.Telemetry.Hardware.Memory
	resp.MemoryUsedGb = bytesToGB1(mem.UsedBytes)
	resp.MemoryTotalGb = bytesToGB1(mem.TotalBytes)
	if mem.MemoryPressure != nil {
		switch *mem.MemoryPressure {
		case httpapi.SystemTelemetryMemoryPressureNormal:
			resp.MemoryPressure = teamhubagentapi.AgentSystemMemoryPressureNormal
		case httpapi.SystemTelemetryMemoryPressureWarning:
			resp.MemoryPressure = teamhubagentapi.AgentSystemMemoryPressureWarning
		case httpapi.SystemTelemetryMemoryPressureCritical:
			resp.MemoryPressure = teamhubagentapi.AgentSystemMemoryPressureCritical
		}
	}
	if view.Telemetry.Hardware.Disk.FreeBytes != nil {
		resp.DiskFreeGb = bytesToGB1(*view.Telemetry.Hardware.Disk.FreeBytes)
	}
	if view.Telemetry.Hardware.Thermal.State != nil {
		switch *view.Telemetry.Hardware.Thermal.State {
		case httpapi.SystemTelemetryThermalStateNominal:
			resp.ThermalState = teamhubagentapi.AgentSystemThermalStateNominal
		case httpapi.SystemTelemetryThermalStateFair:
			resp.ThermalState = teamhubagentapi.AgentSystemThermalStateFair
		case httpapi.SystemTelemetryThermalStateSerious:
			resp.ThermalState = teamhubagentapi.AgentSystemThermalStateSerious
		case httpapi.SystemTelemetryThermalStateCritical:
			resp.ThermalState = teamhubagentapi.AgentSystemThermalStateCritical
		}
	}
	switch view.Telemetry.Inference.Bottleneck.Kind {
	case httpapi.SystemTelemetryBottleneckIdle:
		resp.Bottleneck = teamhubagentapi.AgentSystemBottleneckIdle
	case httpapi.SystemTelemetryBottleneckHealthy:
		resp.Bottleneck = teamhubagentapi.AgentSystemBottleneckHealthy
	case httpapi.SystemTelemetryBottleneckMemoryBwBound:
		resp.Bottleneck = teamhubagentapi.AgentSystemBottleneckMemoryBwBound
	case httpapi.SystemTelemetryBottleneckKvCacheBound:
		resp.Bottleneck = teamhubagentapi.AgentSystemBottleneckKvCacheBound
	case httpapi.SystemTelemetryBottleneckVramPressure:
		resp.Bottleneck = teamhubagentapi.AgentSystemBottleneckVramPressure
	case httpapi.SystemTelemetryBottleneckThermalThrottled:
		resp.Bottleneck = teamhubagentapi.AgentSystemBottleneckThermalThrottled
	case httpapi.SystemTelemetryBottleneckPrefillComputeBound:
		resp.Bottleneck = teamhubagentapi.AgentSystemBottleneckPrefillComputeBound
	}
	resp.ActiveModelsCount = len(view.Telemetry.Inference.LoadedModels)
	return resp
}

func bytesToGB1(bytes int64) float32 {
	if bytes <= 0 {
		return 0
	}
	gb := float64(bytes) / (1024 * 1024 * 1024)
	return float32(math.Round(gb*10) / 10)
}
