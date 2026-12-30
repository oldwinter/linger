package localmodels

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

// References never enter the Kit's owned storage inventory. The slash also
// makes their opaque IDs invalid as model IDs in every destructive API.
const referencePrefix = "ref/"

type directoryReference struct {
	Path string `json:"path"`
	ID   string `json:"id"`
}

type reuseDirectory struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Unavailable bool   `json:"unavailable,omitempty"`
}

type reuseModel struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Source string `json:"source"`
	Format string `json:"format"`
	Bytes  int64  `json:"bytes"`
}

type reuseView struct {
	Directories []reuseDirectory `json:"directories"`
	Models      []reuseModel     `json:"models"`
	Duplicates  int              `json:"duplicates"`
	Pending     []visionReceipt  `json:"pending,omitempty"`
}

func referenceID(path string, info os.FileInfo) string {
	key := sha256.Sum256([]byte(physicalFileKey(path, info)))
	return referencePrefix + hex.EncodeToString(key[:16])
}

func resolveReference(path, stateDir string) (directoryReference, bool) {
	if !filepath.IsAbs(path) || len(path) > 4096 || strings.ContainsAny(path, "\x00\r\n") ||
		slices.Contains(strings.Split(filepath.ToSlash(path), "/"), "..") {
		return directoryReference{}, false
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || filepath.Dir(resolved) == resolved || pathWithinRoot(stateDir, resolved) {
		return directoryReference{}, false
	}
	info, err := os.Lstat(resolved)
	if err != nil || !info.IsDir() {
		return directoryReference{}, false
	}
	return directoryReference{Path: resolved, ID: referenceID(resolved, info)}, true
}

type reuseScan struct {
	view reuseView
	seen map[string]bool
	// On platforms without dev+ino, SameFile resolves hard links by handle.
	identities []os.FileInfo
	remaining  int
}

func (s *reuseScan) mark(path string, info os.FileInfo) bool {
	key := physicalFileKey(path, info)
	if s.seen[key] {
		return false
	}
	if _, ino := fileIdentityOf(info); ino == 0 {
		for _, other := range s.identities {
			if os.SameFile(info, other) {
				return false
			}
		}
		s.identities = append(s.identities, info)
	}
	s.seen[key] = true
	return true
}

func (l *Library) scanReferences(ctx context.Context, refs []directoryReference) (reuseView, error) {
	s := reuseScan{view: reuseView{Directories: []reuseDirectory{}, Models: []reuseModel{}}, seen: map[string]bool{}, remaining: 50000}
	// Managed rows are already rendered by the main list and win over aliases.
	if snap := l.Snapshot(); len(refs) > 0 && snap != nil {
		for _, row := range snap.Models {
			if row.Storage == nil {
				continue
			}
			paths := []string{row.Storage.PrimaryPath}
			for _, file := range row.Storage.Files {
				if file.Present {
					paths = append(paths, file.Path)
				}
			}
			for _, path := range paths {
				if !filepath.IsAbs(path) {
					continue
				}
				if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
					s.mark(path, info)
				}
			}
		}
	}
	for _, ref := range refs {
		dir := reuseDirectory{ID: ref.ID, Name: filepath.Base(ref.Path)}
		dir.Unavailable = !s.scanRoot(ctx, ref)
		s.view.Directories = append(s.view.Directories, dir)
		if err := ctx.Err(); err != nil {
			return reuseView{}, err
		}
	}
	return s.view, nil
}

func (s *reuseScan) scanRoot(ctx context.Context, ref directoryReference) bool {
	// Pin the chosen directory, including across daemon restarts. Never follow
	// a replacement directory or a symlink substituted since registration.
	resolved, err := filepath.EvalSymlinks(ref.Path)
	if err != nil || resolved != ref.Path {
		return false
	}
	root, err := os.OpenRoot(resolved)
	if err != nil {
		return false
	}
	defer root.Close()
	info, err := root.Stat(".")
	if err != nil || referenceID(resolved, info) != ref.ID {
		return false
	}
	return s.walk(ctx, root, ref, ".", 0)
}

func (s *reuseScan) walk(ctx context.Context, root *os.Root, ref directoryReference, dir string, depth int) bool {
	f, err := root.OpenFile(dir, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return false
	}
	defer f.Close()
	// Do not materialize an unbounded directory. Bound depth, work and output
	// independently; never traverse a directory symlink.
	var tensors []string
	for {
		entries, readErr := f.ReadDir(128)
		for _, entry := range entries {
			s.remaining--
			if ctx.Err() != nil || s.remaining < 0 || len(s.view.Models) >= 1000 {
				return false
			}
			name := entry.Name()
			rel := filepath.Join(dir, name)
			info, err := root.Lstat(rel)
			if err != nil {
				continue
			}
			if info.IsDir() {
				if depth >= 24 || !s.walk(ctx, root, ref, rel, depth+1) {
					return false
				}
				continue
			}
			lower := strings.ToLower(name)
			switch {
			case strings.HasSuffix(lower, ".safetensors") && (lower == "model.safetensors" || strings.HasPrefix(lower, "model-")):
				tensors = append(tensors, rel)
			case strings.HasSuffix(lower, ".gguf") || strings.HasPrefix(lower, "sha256-"):
				s.addWeights(ctx, root, ref, []string{rel}, name, "GGUF")
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return false
		}
	}
	if len(tensors) > 0 && compatibleConfig(root, filepath.Join(dir, "config.json")) {
		slices.Sort(tensors)
		s.addWeights(ctx, root, ref, tensors, filepath.Base(filepath.Join(ref.Path, dir)), "Safetensors")
	}
	return true
}

// os.Root resolves relative links (including Hugging Face snapshot links)
// under the open root, rejecting escapes, absolute links and cycles even if
// the tree is renamed during a scan. Never open known pipes or devices.
func openWeight(root *os.Root, rel string) (*os.File, os.FileInfo, bool) {
	info, err := root.Stat(rel)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return nil, nil, false
	}
	file, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, false
	}
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		_ = file.Close()
		return nil, nil, false
	}
	return file, opened, true
}

func compatibleConfig(root *os.Root, path string) bool {
	file, info, ok := openWeight(root, path)
	if !ok {
		return false
	}
	defer file.Close()
	if info.Size() > mlxConfigMaxBytes {
		return false
	}
	var config struct {
		ModelType string `json:"model_type"`
	}
	raw, err := io.ReadAll(io.LimitReader(file, mlxConfigMaxBytes))
	return err == nil && json.Unmarshal(raw, &config) == nil && config.ModelType != ""
}

func compatibleWeight(file *os.File, size int64, format string) bool {
	if format == "GGUF" {
		var prefix [24]byte
		if _, err := file.ReadAt(prefix[:], 0); err != nil {
			return false
		}
		n := binary.LittleEndian.Uint64(prefix[8:16])
		// A tensor needs a name, dimensions, type and offset after the metadata.
		kv := binary.LittleEndian.Uint64(prefix[16:])
		if n == 0 || kv == 0 || kv > ggufMaxKVCount || n > uint64(size)/32 || 24+13*kv+32*n >= uint64(size) {
			return false
		}
		geom, err := ParseGGUFHeader(io.LimitReader(file, ggufMaxScanBytes))
		return err == nil && geom.Architecture != "" && geom.Architecture != "clip"
	}
	var length uint64
	if binary.Read(file, binary.LittleEndian, &length) != nil || length > 8<<20 || length+8 >= uint64(size) {
		return false
	}
	var header map[string]json.RawMessage
	if json.NewDecoder(io.LimitReader(file, int64(length))).Decode(&header) != nil {
		return false
	}
	delete(header, "__metadata__")
	for _, raw := range header {
		var tensor struct {
			Dtype   string   `json:"dtype"`
			Offsets []uint64 `json:"data_offsets"`
		}
		if json.Unmarshal(raw, &tensor) != nil || tensor.Dtype == "" || len(tensor.Offsets) != 2 ||
			tensor.Offsets[0] > tensor.Offsets[1] || tensor.Offsets[1] > uint64(size)-8-length {
			return false
		}
	}
	return len(header) > 0
}

func (s *reuseScan) addWeights(ctx context.Context, root *os.Root, ref directoryReference, paths []string, name, format string) {
	infos := make([]os.FileInfo, len(paths))
	for i, rel := range paths {
		if ctx.Err() != nil {
			return
		}
		file, info, ok := openWeight(root, rel)
		if !ok {
			return
		}
		valid := compatibleWeight(file, info.Size(), format)
		_ = file.Close()
		if !valid {
			return
		}
		infos[i] = info
	}
	model := reuseModel{Name: name, Source: ref.ID, Format: format}
	for i, info := range infos {
		path := filepath.Join(ref.Path, paths[i])
		if s.mark(path, info) {
			if model.ID == "" {
				model.ID = referenceID(path, info)
			}
			model.Bytes += info.Size()
		}
	}
	if model.ID == "" {
		s.view.Duplicates++
		return
	}
	s.view.Models = append(s.view.Models, model)
}
