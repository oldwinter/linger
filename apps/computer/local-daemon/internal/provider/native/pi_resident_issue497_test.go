package native

import (
	"path/filepath"
	"testing"
)

func TestStopParkedPiResidentsForManagedDirOnlyStopsMatchingAgentDir(t *testing.T) {
	managedDir := filepath.Join(t.TempDir(), "pi-home", ".pi", "agent")
	gatewayOverlayDir := filepath.Join(t.TempDir(), "airlock-overlay", ".pi", "agent")
	piWriteAgentSettings(t, managedDir, "{}\n")
	piWriteAgentSettings(t, gatewayOverlayDir, "{}\n")

	managedHome := piNewResidentHome(t, map[string]string{
		"PI_CODING_AGENT_DIR": managedDir,
	})
	gatewayHome := piNewResidentHome(t, map[string]string{
		"PI_CODING_AGENT_DIR": gatewayOverlayDir,
	})

	managedHome.createParked("managed-local-session", RunSpec{
		Model: "localmodels-lib-inkling/inkling",
	})
	gatewayHome.createParked("gateway-overlay-session", RunSpec{
		Model: "extgw-magpie/cursor/grok-4.7@500k",
	})
	if managedHome.lines("spawn") != 1 || gatewayHome.lines("spawn") != 1 {
		t.Fatalf("initial spawns: managed=%d gateway=%d", managedHome.lines("spawn"), gatewayHome.lines("spawn"))
	}

	stopped, err := StopParkedPiResidentsForManagedDir(managedDir, "local_model_unloaded")
	if err != nil {
		t.Fatalf("StopParkedPiResidentsForManagedDir: %v", err)
	}
	if stopped != 1 {
		t.Fatalf("stopped = %d, want 1", stopped)
	}

	// Managed local session must respawn fresh instead of reusing the unloaded local port.
	if _, outcome := managedHome.turn("after unload", RunSpec{
		ResumeID: "managed-local-session",
		Model:    "localmodels-lib-inkling/inkling",
	}); outcome.Status != statusCompleted {
		t.Fatalf("managed follow-up outcome = %+v", outcome)
	}
	if managedHome.lines("spawn") != 2 {
		t.Fatalf("managed spawns after unload = %d, want 2", managedHome.lines("spawn"))
	}

	// Isolated extgw-magpie overlay session must remain warm and avoid respawning.
	if _, outcome := gatewayHome.turn("gateway stays warm", RunSpec{
		ResumeID: "gateway-overlay-session",
		Model:    "extgw-magpie/cursor/grok-4.7@500k",
	}); outcome.Status != statusCompleted {
		t.Fatalf("gateway follow-up outcome = %+v", outcome)
	}
	if gatewayHome.lines("spawn") != 1 {
		t.Fatalf("gateway spawns after local unload = %d, want 1 (stayed warm)", gatewayHome.lines("spawn"))
	}
}
