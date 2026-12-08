package native

import (
	"path/filepath"
	"testing"
)

func TestStopParkedPiResidentsForManagedDirOnlyStopsLocalAndManagedResidents(t *testing.T) {
	managedDir := filepath.Join(t.TempDir(), "pi-home", ".pi", "agent")
	personalDir := filepath.Join(t.TempDir(), "personal", ".pi", "agent")
	piWriteAgentSettings(t, managedDir, "{}\n")
	piWriteAgentSettings(t, personalDir, "{}\n")

	managedHome := piNewResidentHome(t, map[string]string{
		"PI_CODING_AGENT_DIR": managedDir,
	})
	personalHome := piNewResidentHome(t, map[string]string{
		"PI_CODING_AGENT_DIR": personalDir,
	})

	managedHome.createParked("managed-local-session", RunSpec{
		Model: "localmodels-lib-inkling/inkling",
	})
	personalHome.createParked("personal-remote-session", RunSpec{
		Model: "magpie/cursor/grok-4.7@500k",
	})
	if managedHome.lines("spawn") != 1 || personalHome.lines("spawn") != 1 {
		t.Fatalf("initial spawns: managed=%d personal=%d", managedHome.lines("spawn"), personalHome.lines("spawn"))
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

	// Personal remote session must remain warm and avoid respawning.
	if _, outcome := personalHome.turn("remote stays warm", RunSpec{
		ResumeID: "personal-remote-session",
		Model:    "magpie/cursor/grok-4.7@500k",
	}); outcome.Status != statusCompleted {
		t.Fatalf("personal follow-up outcome = %+v", outcome)
	}
	if personalHome.lines("spawn") != 1 {
		t.Fatalf("personal spawns after local unload = %d, want 1 (stayed warm)", personalHome.lines("spawn"))
	}
}
