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
	"runtime"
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
	size := writeReuseTensor(t, filepath.Join(root, "blob"))
	if err := os.Symlink("../../blob", filepath.Join(snapshot, "model.safetensors")); err != nil {
		t.Fatal(err)
	}
	view := reuseTestRequest(t, h, reuseRequest{Action: "add", Path: root}, 200)
	if len(view.Models) != 1 || view.Models[0].Format != "Safetensors" || view.Models[0].Bytes != size {
		t.Fatal(view)
	}
	reuseTestRequest(t, h, reuseRequest{Action: "remove", ID: view.Directories[0].ID}, 200)
	view = reuseTestRequest(t, h, reuseRequest{Action: "add", Path: snapshot}, 200)
	if len(view.Models) != 0 {
		t.Fatal("weight outside selected root was registered")
	}
}

func writeReuseTensor(t *testing.T, path string) int64 {
	t.Helper()
	var tensor bytes.Buffer
	metadata := []byte(`{"weight":{"dtype":"U8","shape":[3],"data_offsets":[0,3]}}`)
	if err := binary.Write(&tensor, binary.LittleEndian, uint64(len(metadata))); err != nil {
		t.Fatal(err)
	}
	tensor.Write(metadata)
	tensor.WriteString("abc")
	if err := os.WriteFile(path, tensor.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return int64(tensor.Len())
}

// TestReuseControlFreshState reads without creating state and initializes it only on mutation.
func TestReuseControlFreshState(t *testing.T) {
	state := filepath.Join(t.TempDir(), "new", "state")
	lib := New(Options{StateDirectory: state})
	defer lib.Close()
	h := NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib})
	view := reuseTestRequest(t, h, reuseRequest{Action: "list"}, http.StatusOK)
	if view.Directories == nil || view.Models == nil || len(view.Directories)+len(view.Models) != 0 {
		t.Fatalf("expected empty arrays: %+v", view)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatal("list created state", err)
	}
	external := t.TempDir()
	reuseTestWeights(t, external)
	reuseTestRequest(t, h, reuseRequest{Action: "add", Path: external}, http.StatusOK)
	if info, err := os.Stat(state); err != nil || !info.IsDir() || (runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) {
		t.Fatal("missing or public state directory", err)
	}
	view = reuseTestRequest(t, h, reuseRequest{Action: "list"}, http.StatusOK)
	if len(view.Directories) != 1 || len(view.Models) != 1 {
		t.Fatal(view)
	}
}

// TestReuseDirectoryManagedBoundaries protects state, relocated weights and the Kit base in both directions.
func TestReuseDirectoryManagedBoundaries(t *testing.T) {
	state, models, base := filepath.Join(t.TempDir(), "state"), filepath.Join(t.TempDir(), "models"), filepath.Join(t.TempDir(), "kit")
	for _, path := range []string{state, models, base} {
		if err := os.MkdirAll(filepath.Join(path, "nested"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	lib := New(Options{StateDirectory: state, Tool: &Tool{BaseDirectory: base}})
	defer lib.Close()
	setModels := func(path string) {
		lib.mu.Lock()
		lib.current = &wire.LocalModelsSnapshot{Available: true, Host: &wire.LocalModelHost{ModelsDir: path}}
		lib.mu.Unlock()
	}
	setModels(models)
	h := NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib})
	for _, root := range []string{state, models, base} {
		alias := filepath.Join(t.TempDir(), "alias")
		if err := os.Symlink(root, alias); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{root, filepath.Dir(root), filepath.Join(root, "nested"), filepath.Join(alias, "nested")} {
			reuseTestRequest(t, h, reuseRequest{Action: "add", Path: path}, http.StatusBadRequest)
		}
	}
	ext := t.TempDir()
	reuseTestWeights(t, ext)
	setModels(filepath.Join(ext, "future"))
	reuseTestRequest(t, h, reuseRequest{Action: "add", Path: ext}, http.StatusBadRequest)
	setModels(models)
	reuseTestRequest(t, h, reuseRequest{Action: "add", Path: ext}, http.StatusOK)
	setModels(ext)
	got := reuseTestRequest(t, h, reuseRequest{Action: "list"}, http.StatusOK)
	if len(got.Models) != 0 || len(got.Directories) != 1 || !got.Directories[0].Unavailable {
		t.Fatal("a relocated managed root remained scannable", got)
	}
}

// TestReuseDirectoryPartialSiblings verifies that inaccessible or deep branches cannot hide other weights.
func TestReuseDirectoryPartialSiblings(t *testing.T) {
	for _, scenario := range []string{"unreadable", "deep"} {
		t.Run(scenario, func(t *testing.T) {
			root := t.TempDir()
			// Use the actual directory order, so the failing branch is visited first.
			for _, name := range []string{"first", "second"} {
				if err := os.Mkdir(filepath.Join(root, name), 0700); err != nil {
					t.Fatal(err)
				}
			}
			f, err := os.Open(root)
			if err != nil {
				t.Fatal(err)
			}
			names, err := f.Readdirnames(-1)
			_ = f.Close()
			if err != nil || len(names) != 2 {
				t.Fatal(names, err)
			}
			bad, good := filepath.Join(root, names[0]), filepath.Join(root, names[1])
			if scenario == "deep" {
				for range 25 {
					bad = filepath.Join(bad, "child")
				}
			}
			if err := os.MkdirAll(bad, 0700); err != nil {
				t.Fatal(err)
			}
			reuseTestWeights(t, bad)
			inaccessible := scenario == "deep"
			if scenario == "unreadable" {
				if err := os.Chmod(bad, 0000); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(bad, 0700) })
				_, err := os.ReadDir(bad)
				inaccessible = err != nil
			}
			weight, _ := reuseTestWeights(t, good)
			if err := os.Rename(weight, filepath.Join(good, "visible.gguf")); err != nil {
				t.Fatal(err)
			}
			lib := New(Options{StateDirectory: t.TempDir()})
			defer lib.Close()
			h := NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib})
			view := reuseTestRequest(t, h, reuseRequest{Action: "add", Path: root}, http.StatusOK)
			if len(view.Directories) != 1 || (inaccessible && (!view.Directories[0].Unavailable || len(view.Models) != 1)) {
				t.Fatalf("unexpected partial scan: %+v", view)
			}
			for _, model := range view.Models {
				if model.Name == "visible.gguf" {
					return
				}
			}
			t.Fatal("readable sibling was skipped")
		})
	}
}

// TestReuseControlRemovalBeforeRescan checks that a cancelled refresh cannot resurrect a forgotten reference.
func TestReuseControlRemovalBeforeRescan(t *testing.T) {
	lib := New(Options{StateDirectory: t.TempDir()})
	defer lib.Close()
	h := &modelStorageHandler{opts: ModelStorageOptions{Library: lib}}
	first, second := t.TempDir(), t.TempDir()
	file, original := reuseTestWeights(t, first)
	reuseTestWeights(t, second)
	for _, root := range []string{first, second} {
		if _, err := h.directories(context.Background(), reuseRequest{Action: "add", Path: root}); err != nil {
			t.Fatal(err)
		}
	}
	view, err := h.directories(context.Background(), reuseRequest{Action: "list"})
	if err != nil || len(view.Directories) != 2 {
		t.Fatal(view, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	removed, err := h.directories(ctx, reuseRequest{Action: "remove", ID: view.Directories[0].ID})
	if err != nil || len(removed.Directories) != 1 || removed.Directories[0].ID != view.Directories[1].ID || !removed.Directories[0].Unavailable {
		t.Fatal(removed, err)
	}
	got := reuseTestRequest(t, NewModelStorageHTTPHandler(h.opts), reuseRequest{Action: "list"}, http.StatusOK)
	if len(got.Directories) != 1 || got.Directories[0].ID != view.Directories[1].ID || len(got.Models) != 1 {
		t.Fatal(got)
	}
	if data, err := os.ReadFile(file); err != nil || !bytes.Equal(original, data) {
		t.Fatal("original changed", err)
	}
}

// TestReuseDirectoryBudgetIsolation reserves both entries and output slots for later roots.
func TestReuseDirectoryBudgetIsolation(t *testing.T) {
	state := t.TempDir()
	large, small := t.TempDir(), t.TempDir()
	for _, name := range []string{"one.gguf", "two.gguf", "three.gguf", "four.gguf", "five.gguf"} {
		path, _ := reuseTestWeights(t, large)
		if err := os.Rename(path, filepath.Join(large, name)); err != nil {
			t.Fatal(err)
		}
	}
	reuseTestWeights(t, small)
	var refs []directoryReference
	for _, root := range []string{large, small} {
		ref, ok := resolveReference(root, state)
		if !ok {
			t.Fatal("failed to resolve test root")
		}
		refs = append(refs, ref)
	}
	for _, tc := range []struct {
		name            string
		entries, models int
	}{
		{"entries", 4, 10}, {"output", 12, 4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := reuseScan{view: emptyReuseView(), seen: map[string]bool{}}
			s.scanRoots(context.Background(), refs, []string{state}, tc.entries, tc.models)
			if len(s.view.Directories) != 2 || !s.view.Directories[0].Unavailable || s.view.Directories[1].Unavailable ||
				len(s.view.Models) != 3 || s.view.Models[2].Source != refs[1].ID {
				t.Fatalf("first root consumed the second root's share: %+v", s.view)
			}
		})
	}
}

// TestReuseDirectoryTensorNames accepts base weights and shards only after validating config and headers.
func TestReuseDirectoryTensorNames(t *testing.T) {
	for _, tc := range []struct {
		name  string
		files []string
		want  int
	}{
		{"consolidated", []string{"consolidated.safetensors"}, 1},
		{"shards", []string{"consolidated-00001-of-00002.safetensors", "consolidated-00002-of-00002.safetensors"}, 2},
		{"weights", []string{"weights.safetensors", "adapter_model.safetensors", "mmproj-extra.safetensors"}, 1},
		{"sidecars", []string{"adapter_model-1.safetensors", "mmproj.safetensors"}, 0},
		{"no-config", []string{"weights.safetensors"}, 0},
		{"corrupt", []string{"consolidated.safetensors"}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			lib := New(Options{StateDirectory: t.TempDir()})
			defer lib.Close()
			var size int64
			for _, name := range tc.files {
				size = writeReuseTensor(t, filepath.Join(root, name))
			}
			if tc.name != "no-config" {
				if err := os.WriteFile(filepath.Join(root, "config.json"), []byte(`{"model_type":"qwen2"}`), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.name == "corrupt" {
				if err := os.WriteFile(filepath.Join(root, tc.files[0]), []byte("invalid"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			h := NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib})
			got := reuseTestRequest(t, h, reuseRequest{Action: "add", Path: root}, http.StatusOK)
			if tc.want == 0 {
				if len(got.Models) != 0 {
					t.Fatal(got)
				}
				return
			}
			if len(got.Models) != 1 || got.Models[0].Bytes != int64(tc.want)*size {
				t.Fatal(got)
			}
		})
	}
}
