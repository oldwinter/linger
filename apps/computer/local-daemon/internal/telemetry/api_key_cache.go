package telemetry

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

type cachedDeployFile struct {
	name          string
	size          int64
	modNano       int64
	id            string
	normalizedURL string
	deployDir     string
	valid         bool
}

type cachedAPIKeyFile struct {
	size    int64
	modNano int64
	value   string
}

// loopbackAPIKeyCache caches parsed library/models/*.json deploy descriptors
// and their api-key files validated against directory and file mtimes/sizes so
// 5-second telemetry polls avoid repeatedly re-reading and re-unmarshaling
// unchanged JSON files on disk.
type loopbackAPIKeyCache struct {
	mu           sync.Mutex
	modelsDir    string
	dirModNano   int64
	dirValid     bool
	orderedNames []string
	files        map[string]cachedDeployFile
	keys         map[string]cachedAPIKeyFile
}

func newLoopbackAPIKeyCache() *loopbackAPIKeyCache {
	return &loopbackAPIKeyCache{
		files: make(map[string]cachedDeployFile),
		keys:  make(map[string]cachedAPIKeyFile),
	}
}

func (k *loopbackAPIKeyCache) lookup(stateDir, modelID, baseURL string) string {
	if stateDir == "" {
		return ""
	}
	modelsDir := filepath.Join(stateDir, "library", "models")
	dirInfo, err := os.Stat(modelsDir)
	if err != nil || !dirInfo.IsDir() {
		k.mu.Lock()
		if k.modelsDir == modelsDir {
			k.dirValid = false
			k.orderedNames = nil
			clear(k.files)
		}
		k.mu.Unlock()
		return ""
	}

	dirModNano := dirInfo.ModTime().UnixNano()
	k.mu.Lock()
	defer k.mu.Unlock()

	if k.modelsDir != modelsDir || !k.dirValid || k.dirModNano != dirModNano {
		entries, readErr := os.ReadDir(modelsDir)
		if readErr != nil {
			k.dirValid = false
			return ""
		}
		names := make([]string, 0, len(entries))
		present := make(map[string]struct{}, len(entries))
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
				names = append(names, entry.Name())
				present[entry.Name()] = struct{}{}
			}
		}
		sort.Strings(names)
		if k.modelsDir != modelsDir {
			clear(k.files)
			clear(k.keys)
		} else {
			for name := range k.files {
				if _, ok := present[name]; !ok {
					delete(k.files, name)
				}
			}
		}
		k.modelsDir = modelsDir
		k.dirModNano = dirModNano
		k.dirValid = true
		k.orderedNames = names
	}

	sanitizedTarget := sanitizeFilenameRE.ReplaceAllString(modelID, "_")
	normalizedTarget := strings.TrimRight(strings.ToLower(strings.TrimSpace(baseURL)), "/")

	for _, name := range k.orderedNames {
		rec, ok := k.loadDeployFileLocked(modelsDir, name)
		if !ok || !rec.valid {
			continue
		}
		fileBase := strings.TrimSuffix(name, ".json")
		matched := rec.id == modelID || fileBase == sanitizedTarget ||
			(rec.normalizedURL != "" && rec.normalizedURL == normalizedTarget)
		if !matched {
			continue
		}
		if rec.deployDir == "" {
			return ""
		}
		keyPath := filepath.Join(rec.deployDir, "api-key")
		return k.loadKeyFileLocked(keyPath)
	}
	return ""
}

func (k *loopbackAPIKeyCache) loadDeployFileLocked(modelsDir, name string) (cachedDeployFile, bool) {
	path := filepath.Join(modelsDir, name)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxDeployFileSize {
		delete(k.files, name)
		return cachedDeployFile{}, false
	}
	modNano := info.ModTime().UnixNano()
	if cached, ok := k.files[name]; ok && cached.size == info.Size() && cached.modNano == modNano {
		return cached, true
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		return cachedDeployFile{}, false
	}
	var parsed struct {
		ID   string `json:"id"`
		Plan *struct {
			Endpoint *struct {
				BaseURL string `json:"base_url"`
			} `json:"endpoint"`
			Service *struct {
				DeployDir string `json:"deploy_dir"`
			} `json:"service"`
		} `json:"plan"`
	}
	entry := cachedDeployFile{
		name:    name,
		size:    info.Size(),
		modNano: modNano,
	}
	if json.Unmarshal(raw, &parsed) == nil && parsed.Plan != nil && parsed.Plan.Service != nil {
		entry.valid = true
		entry.id = parsed.ID
		entry.deployDir = strings.TrimSpace(parsed.Plan.Service.DeployDir)
		if parsed.Plan.Endpoint != nil {
			entry.normalizedURL = strings.TrimRight(strings.ToLower(strings.TrimSpace(parsed.Plan.Endpoint.BaseURL)), "/")
		}
	}
	k.files[name] = entry
	return entry, true
}

func (k *loopbackAPIKeyCache) loadKeyFileLocked(keyPath string) string {
	info, err := os.Lstat(keyPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxDeployKeySize {
		delete(k.keys, keyPath)
		return ""
	}
	modNano := info.ModTime().UnixNano()
	if cached, ok := k.keys[keyPath]; ok && cached.size == info.Size() && cached.modNano == modNano {
		return cached.value
	}
	raw, err := os.ReadFile(keyPath)
	if err != nil {
		return ""
	}
	val := strings.TrimSpace(string(raw))
	if len(k.keys) >= 64 {
		clear(k.keys)
	}
	k.keys[keyPath] = cachedAPIKeyFile{
		size:    info.Size(),
		modNano: modNano,
		value:   val,
	}
	return val
}

func lookupLoopbackAPIKey(stateDir, modelID, baseURL string) string {
	return newLoopbackAPIKeyCache().lookup(stateDir, modelID, baseURL)
}
