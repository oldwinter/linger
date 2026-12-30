package localmodels

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func reuseTestWeights(t *testing.T, dir string) (string, []byte) {
	t.Helper()
	var data bytes.Buffer
	data.WriteString("GGUF")
	for _, v := range []any{uint32(3), uint64(1), uint64(1)} {
		if err := binary.Write(&data, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	writeGGUFKVString(&data, "general.architecture", "qwen2")
	writeGGUFString(&data, "weight")
	for _, v := range []any{uint32(1), uint64(1), uint32(0), uint64(0)} {
		if err := binary.Write(&data, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	data.Write(make([]byte, (32-data.Len()%32)%32+4))
	path := filepath.Join(dir, "demo.gguf")
	if err := os.WriteFile(path, data.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return path, data.Bytes()
}

func reuseTestRequest(t *testing.T, h http.Handler, req reuseRequest, status int) reuseView {
	t.Helper()
	body, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/storage/reuse", bytes.NewReader(body)))
	if rec.Code != status || bytes.Contains(rec.Body.Bytes(), []byte("private-target")) {
		t.Fatalf("HTTP %d %s", rec.Code, rec.Body.String())
	}
	var reply struct {
		Data reuseView `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	return reply.Data
}

// TestReuseDirectoryIdentityAndRetention checks physical identity, managed precedence and non-destructive removal.
func TestReuseDirectoryIdentityAndRetention(t *testing.T) {
	lib := New(Options{StateDirectory: t.TempDir()})
	defer lib.Close()
	handler := func() http.Handler {
		return NewUnifiedLocalModelsControlHandler(nil, NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib}))
	}
	outer := t.TempDir()
	sub := filepath.Join(outer, "cache")
	if err := os.Mkdir(sub, 0700); err != nil {
		t.Fatal(err)
	}
	file, original := reuseTestWeights(t, sub)
	if err := os.Link(file, filepath.Join(outer, "second.gguf")); err != nil {
		t.Fatal(err)
	}
	h := handler()
	first := reuseTestRequest(t, h, reuseRequest{Action: "add", Path: sub}, 200)
	if len(first.Directories) != 1 || len(first.Models) != 1 || first.Models[0].Bytes != int64(len(original)) || first.Models[0].Source != first.Directories[0].ID {
		t.Fatal(first)
	}
	alias := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(sub, alias); err != nil {
		t.Fatal(err)
	}
	if got := reuseTestRequest(t, h, reuseRequest{Action: "add", Path: alias}, 200); len(got.Directories) != 1 {
		t.Fatal(got)
	}
	got := reuseTestRequest(t, handler(), reuseRequest{Action: "add", Path: outer}, 200)
	if len(got.Directories) != 2 || len(got.Models) != 1 || got.Duplicates != 2 {
		t.Fatal(got)
	}
	id := got.Models[0].ID
	for _, name := range []string{ActionRemove, ActionUnload} {
		if refusal, ok := lib.Act(context.Background(), Action{Name: name, Model: id}, time.Now().Add(time.Second)); !ok || refusal == nil {
			t.Fatalf("%s accepted", name)
		}
	}
	if _, err := lib.TrashDeleteModel(context.Background(), id, true); err == nil {
		t.Fatal("permanent delete accepted")
	}
	if refusal, ok := lib.RemoveModelIfIdle(context.Background(), id, time.Now().Add(time.Second)); !ok || refusal == nil {
		t.Fatal("remove accepted")
	}
	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{{ID: "default", Storage: &wire.LocalModelStorage{PrimaryPath: file}}}}
	lib.mu.Unlock()
	if listed := reuseTestRequest(t, h, reuseRequest{Action: "list"}, 200); len(listed.Models) != 0 || listed.Duplicates != 3 {
		t.Fatal(listed)
	}
	for _, dir := range got.Directories {
		reuseTestRequest(t, h, reuseRequest{Action: "remove", ID: dir.ID}, 200)
	}
	if listed := reuseTestRequest(t, handler(), reuseRequest{Action: "list"}, 200); len(listed.Directories) != 0 {
		t.Fatal(listed)
	}
	data, err := os.ReadFile(file)
	if err != nil || !bytes.Equal(data, original) {
		t.Fatal("reference removal changed the original", err)
	}
}

// TestReuseDirectoryConfinement rejects escaped paths and replaced roots.
func TestReuseDirectoryConfinement(t *testing.T) {
	lib := New(Options{StateDirectory: t.TempDir()})
	defer lib.Close()
	h := NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib})
	root, outside := t.TempDir(), t.TempDir()
	secret, _ := reuseTestWeights(t, outside)
	for name, target := range map[string]string{"escape.gguf": secret, "escape": outside, "loop": ".", "loop.gguf": "loop.gguf", "cycle-a": "cycle-b", "cycle-b": "cycle-a", "device.gguf": os.DevNull} {
		if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"broken.gguf", "bad.safetensors", "unrelated.bin", "config.json"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("GGUF"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	reuseTestRequest(t, h, reuseRequest{Action: "add", Path: root + "/../private-target"}, 400)
	reuseTestRequest(t, h, reuseRequest{Action: "add", Path: "relative"}, 400)
	got := reuseTestRequest(t, h, reuseRequest{Action: "add", Path: root}, 200)
	if len(got.Models) != 0 || len(got.Directories) != 1 {
		t.Fatal(got)
	}
	if err := os.Rename(root, root+"-old"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(root+"-old", root) })
	if err := os.Symlink(outside, root); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(root)
	got = reuseTestRequest(t, h, reuseRequest{Action: "list"}, 200)
	if len(got.Models) != 0 || !got.Directories[0].Unavailable {
		t.Fatal(got)
	}
}

// TestReuseDirectoryHuggingFaceAndMLX accepts confined cache links and groups model shards.
func TestReuseDirectoryHuggingFaceAndMLX(t *testing.T) {
	root := t.TempDir()
	lib := New(Options{StateDirectory: t.TempDir()})
	defer lib.Close()
	h := NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib})
	snapshot := filepath.Join(root, "snapshots", "demo")
	if err := os.MkdirAll(snapshot, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(snapshot, "config.json"), []byte(`{"model_type":"qwen2"}`), 0600); err != nil {
		t.Fatal(err)
	}
	var tensor bytes.Buffer
	metadata := []byte(`{"weight":{"dtype":"U8","shape":[3],"data_offsets":[0,3]}}`)
	if err := binary.Write(&tensor, binary.LittleEndian, uint64(len(metadata))); err != nil {
		t.Fatal(err)
	}
	tensor.Write(metadata)
	tensor.WriteString("abc")
	if err := os.WriteFile(filepath.Join(root, "blob"), tensor.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../../blob", filepath.Join(snapshot, "model.safetensors")); err != nil {
		t.Fatal(err)
	}
	view := reuseTestRequest(t, h, reuseRequest{Action: "add", Path: root}, 200)
	if len(view.Models) != 1 || view.Models[0].Format != "Safetensors" || view.Models[0].Bytes != int64(tensor.Len()) {
		t.Fatal(view)
	}
	reuseTestRequest(t, h, reuseRequest{Action: "remove", ID: view.Directories[0].ID}, 200)
	view = reuseTestRequest(t, h, reuseRequest{Action: "add", Path: snapshot}, 200)
	if len(view.Models) != 0 {
		t.Fatal("weight outside selected root was registered")
	}
}
