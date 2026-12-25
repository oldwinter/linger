package daemon

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestPiCompactionThresholdOfflinePersistence(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "pi-home", ".pi", "agent")
	const model = "localmodels-omlx-qwen3/qwen3-8b"
	defer native.DeletePiCompactionTuningOverride(model)
	models := &fakeLocalModels{managedPiDir: dir, effectiveWindow: 32768}
	d := &Daemon{localModels: models, localModelsStateDir: root}
	request := func(percent int) map[string]any {
		t.Helper()
		req := map[string]any{"model": model, "context_window": models.effectiveWindow}
		if percent >= 0 {
			req["threshold_percent"] = percent
		}
		b, _ := json.Marshal(req)
		reply, err := d.piCompactionThreshold(b)
		if err != nil {
			t.Fatal(err)
		}
		return reply
	}
	d.activeOperations = map[string]*activeOperation{"run": {}}
	if got := request(75); got["status"] != "busy" {
		t.Fatalf("running: %v", got)
	}
	d.activeOperations = nil
	for _, pct := range []int{60, 85, 75} {
		if got := request(pct); got["status"] != "configured" || got["threshold_percent"] != pct || got["compaction_threshold_tokens"] != 32768*pct/100 {
			t.Fatalf("configure: %v", got)
		}
	}
	native.DeletePiCompactionTuningOverride(model)
	models.effectiveWindow = 65536
	if err := native.SyncPiCompactionModelOverride(dir, model, 65536, root); err != nil {
		t.Fatal(err)
	}
	if got := request(-1); got["status"] != "inspected" || got["threshold_percent"] != 75 || got["compaction_threshold_tokens"] != 49152 {
		t.Fatalf("restart: %v", got)
	}
	if got := request(0); got["status"] != "configured" || got["threshold_percent"] != 0 {
		t.Fatalf("reset: %v", got)
	}
}
