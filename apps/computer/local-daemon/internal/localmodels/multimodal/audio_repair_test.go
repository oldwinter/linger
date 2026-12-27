package multimodal

import "testing"

func TestAudioRepairReconcilesOnlyCompletedEngineFailures(t *testing.T) {
	t.Parallel()
	model := ManagedModelStatus{State: "installed", Installed: true}
	engine := ManagedEngineStatus{ID: EngineMLXAudio, State: "failed", CanInstall: true}
	failure := audioDownloadView{failed: true, engineFailed: true, errCode: "DOWNLOAD_FAILED"}
	state, issue := deriveAudioModelSnapshotState(model, engine, true, failure, false)
	if state != "failed" || issue == nil || issue.Code != failure.errCode {
		t.Fatalf("unresolved engine failure: %s, %+v", state, issue)
	}
	engine.State, engine.Installed = "installed", true
	if state, _ := deriveAudioModelSnapshotState(model, engine, false, failure, false); state != "failed" {
		t.Fatal("a missing probe cannot confirm engine recovery")
	}
	state, issue = deriveAudioModelSnapshotState(model, engine, true, failure, false)
	if state != "idle" || issue != nil {
		t.Fatalf("after independent engine repair: %s, %+v", state, issue)
	}
	failure.engineFailed = false
	if state, _ := deriveAudioModelSnapshotState(model, engine, true, failure, false); state != "failed" {
		t.Fatal("installing an engine must not mask a model failure")
	}
}
