package localmodels

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTrashDeleteRefusesNoncanonicalShardPaths(t *testing.T) {
	cases := []struct {
		name  string
		shard func(shardPath string) string
	}{
		{name: "trailing space", shard: func(p string) string { return p + " " }},
		{name: "dotdot segment", shard: func(p string) string {
			sep := string(filepath.Separator)
			return filepath.Dir(p) + sep + "missing" + sep + ".." + sep + filepath.Base(p)
		}},
		{name: "blank path", shard: func(string) string { return "" }},
		{name: "whitespace only path", shard: func(string) string { return "   " }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			trashHomeForTest(t)
			fake := newFakeTool(t)
			entry := storageModelEntry(t, fake, "idle", true)
			dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
			weights := filepath.Join(dir, "model.gguf")
			unrelated := filepath.Join(dir, "shard-00002.bin")
			writeModelFile(t, unrelated, "unrelated")
			entry["storage"].(map[string]any)["files"] = []any{
				map[string]any{"path": weights, "role": "weights", "size_bytes": 7, "present": true},
				map[string]any{"path": tc.shard(unrelated), "role": "weights", "size_bytes": 10, "present": true},
			}
			fake.write("status.json", status(entry))
			library := newLibrary(t, fake, &recorder{}, time.Second)
			library.Refresh(context.Background())

			if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
				t.Fatalf("err = %v, want ErrModelStorageUnknown (fail closed on malformed inventory)", err)
			}
			if _, err := os.Stat(unrelated); err != nil {
				t.Fatalf("unrelated file must be preserved: %v", err)
			}
			if _, err := os.Stat(weights); err != nil {
				t.Fatalf("primary weights must be preserved: %v", err)
			}
			if _, err := os.Stat(dir); err != nil {
				t.Fatalf("dedicated dir must be preserved: %v", err)
			}
		})
	}
}

func TestTrashDeleteMalformedInventoryReturnsHTTP409(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
	weights := filepath.Join(dir, "model.gguf")
	unrelated := filepath.Join(dir, "part-2.bin")
	writeModelFile(t, unrelated, "unrelated")
	entry["storage"].(map[string]any)["files"] = []any{
		map[string]any{"path": weights, "role": "weights", "size_bytes": 7, "present": true},
		map[string]any{"path": unrelated + " ", "role": "weights", "size_bytes": 9, "present": true},
	}
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	handler := NewModelStorageHTTPHandler(ModelStorageOptions{Library: library})
	rec := httptest.NewRecorder()
	body := strings.NewReader(`{"model_id":"` + storageTestModel + `","permanent":false}`)
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/trash-delete", body))
	if rec.Code != http.StatusConflict {
		t.Fatalf("HTTP = %d %s, want 409", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Fatalf("unrelated file must be preserved: %v", err)
	}
}
