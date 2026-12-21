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
	piModel       string
	gatewayModel  string
	normalizedURL string
	deployDir     string
	valid         bool
}

type cachedRuntimeIndexEntry struct {
	id            string
	piModel       string
	gatewayModel  string
	normalizedURL string
	apiKeyFile    string
}

type cachedAPIKeyFile struct {
	size    int64
	modNano int64
	value   string
}

// loopbackAPIKeyCache caches parsed runtime-index.json entries,
// library/models/*.json deploy descriptors, and their api-key files validated
// against directory and file mtimes/sizes so 5-second telemetry polls avoid
// repeatedly re-reading unchanged JSON files on disk while staying in sync on
// key rotation or deployment changes.
type loopbackAPIKeyCache struct {
	mu                 sync.Mutex
	stateDir           string
	runtimeIndexSize   int64
	runtimeIndexMod    int64
	runtimeIndexValid  bool
	runtimeIndexModels []cachedRuntimeIndexEntry
	modelsDir          string
	dirModNano         int64
	dirValid           bool
	orderedNames       []string
	files              map[string]cachedDeployFile
	keys               map[string]cachedAPIKeyFile
}

func newLoopbackAPIKeyCache() *loopbackAPIKeyCache {
	return &loopbackAPIKeyCache{
		files: make(map[string]cachedDeployFile),
		keys:  make(map[string]cachedAPIKeyFile),
	}
}

func normalizeLoopbackKeyURL(raw string) string {
	trimmed := strings.TrimRight(strings.ToLower(strings.TrimSpace(raw)), "/")
	return strings.TrimSuffix(trimmed, "/v1")
}

// invalidate drops cached runtime-index, deploy descriptor, and api-key file
// snapshots so the next lookup re-reads from disk (for example after an HTTP
// 401 caused by a rotated key).
func (k *loopbackAPIKeyCache) invalidate() {
	if k == nil {
		return
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	k.runtimeIndexValid = false
	k.runtimeIndexModels = nil
	k.dirValid = false
	k.orderedNames = nil
	clear(k.files)
	clear(k.keys)
}

func (k *loopbackAPIKeyCache) lookup(stateDir, modelID, baseURL string) string {
	if stateDir == "" {
		return ""
	}
	sanitizedTarget := sanitizeFilenameRE.ReplaceAllString(modelID, "_")
	normalizedTarget := normalizeLoopbackKeyURL(baseURL)

	k.mu.Lock()
	defer k.mu.Unlock()

	if k.stateDir != stateDir {
		k.stateDir = stateDir
		k.runtimeIndexValid = false
		k.runtimeIndexModels = nil
		k.dirValid = false
		k.orderedNames = nil
		clear(k.files)
		clear(k.keys)
	}

	if key := k.lookupRuntimeIndexLocked(stateDir, modelID, normalizedTarget); key != "" {
		return key
	}

	modelsDir := filepath.Join(stateDir, "library", "models")
	dirInfo, err := os.Stat(modelsDir)
	if err != nil || !dirInfo.IsDir() {
		if k.modelsDir == modelsDir {
			k.dirValid = false
			k.orderedNames = nil
			clear(k.files)
		}
		return ""
	}

	dirModNano := dirInfo.ModTime().UnixNano()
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

	for _, name := range k.orderedNames {
		rec, ok := k.loadDeployFileLocked(modelsDir, name)
		if !ok || !rec.valid {
			continue
		}
		if !matchesLoopbackKeyTarget(rec.id, rec.piModel, rec.gatewayModel, rec.normalizedURL, strings.TrimSuffix(name, ".json"), modelID, sanitizedTarget, normalizedTarget) {
			continue
		}
		if rec.deployDir == "" {
			continue
		}
		if key := k.loadKeyFileLocked(filepath.Join(rec.deployDir, "api-key")); key != "" {
			return key
		}
		if key := k.loadKeyFileLocked(filepath.Join(rec.deployDir, ".pinned-api-key")); key != "" {
			return key
		}
	}
	return ""
}

// matchesLoopbackKeyTarget requires BOTH normalized endpoint match (when a
// target URL is provided) AND model/known-alias match (when a model ID is
// provided), preventing both cross-port credential leaks after redeploy and
// wrong-model hits when multiple records share one loopback endpoint.
func matchesLoopbackKeyTarget(
	entryID, entryPiModel, entryGatewayModel, entryNormalizedURL, fileBase, modelID, sanitizedTarget, normalizedTarget string,
) bool {
	if normalizedTarget != "" {
		if entryNormalizedURL == "" || entryNormalizedURL != normalizedTarget {
			return false
		}
	}
	trimmedModel := strings.TrimSpace(modelID)
	if trimmedModel == "" {
		return normalizedTarget != ""
	}
	if entryID != "" && entryID == trimmedModel {
		return true
	}
	if entryPiModel != "" && entryPiModel == trimmedModel {
		return true
	}
	if entryGatewayModel != "" && entryGatewayModel == trimmedModel {
		return true
	}
	return sanitizedTarget != "" && (fileBase == sanitizedTarget ||
		(entryID != "" && sanitizeFilenameRE.ReplaceAllString(entryID, "_") == sanitizedTarget))
}

func (k *loopbackAPIKeyCache) lookupRuntimeIndexLocked(stateDir, modelID, normalizedTarget string) string {
	indexPath := filepath.Join(stateDir, "runtime-index.json")
	info, err := os.Lstat(indexPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxDeployFileSize {
		k.runtimeIndexValid = false
		k.runtimeIndexModels = nil
		return ""
	}
	modNano := info.ModTime().UnixNano()
	if !k.runtimeIndexValid || k.runtimeIndexSize != info.Size() || k.runtimeIndexMod != modNano {
		raw, readErr := os.ReadFile(indexPath)
		if readErr != nil {
			k.runtimeIndexValid = false
			k.runtimeIndexModels = nil
			return ""
		}
		var doc struct {
			Models []struct {
				ID           string `json:"id"`
				PiModel      string `json:"pi_model"`
				GatewayModel string `json:"gateway_model"`
				BaseURL      string `json:"base_url"`
				APIKeyFile   string `json:"api_key_file"`
			} `json:"models"`
		}
		if json.Unmarshal(raw, &doc) != nil {
			k.runtimeIndexValid = false
			k.runtimeIndexModels = nil
			return ""
		}
		entries := make([]cachedRuntimeIndexEntry, 0, len(doc.Models))
		for _, m := range doc.Models {
			keyFile := strings.TrimSpace(m.APIKeyFile)
			if keyFile == "" || !filepath.IsAbs(keyFile) {
				continue
			}
			entries = append(entries, cachedRuntimeIndexEntry{
				id:            strings.TrimSpace(m.ID),
				piModel:       strings.TrimSpace(m.PiModel),
				gatewayModel:  strings.TrimSpace(m.GatewayModel),
				normalizedURL: normalizeLoopbackKeyURL(m.BaseURL),
				apiKeyFile:    filepath.Clean(keyFile),
			})
		}
		k.runtimeIndexSize = info.Size()
		k.runtimeIndexMod = modNano
		k.runtimeIndexValid = true
		k.runtimeIndexModels = entries
	}
	sanitizedTarget := sanitizeFilenameRE.ReplaceAllString(modelID, "_")
	for _, entry := range k.runtimeIndexModels {
		if !matchesLoopbackKeyTarget(entry.id, entry.piModel, entry.gatewayModel, entry.normalizedURL, "", modelID, sanitizedTarget, normalizedTarget) {
			continue
		}
		if key := k.loadKeyFileLocked(entry.apiKeyFile); key != "" {
			return key
		}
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
		ID      string `json:"id"`
		PiModel string `json:"pi_model"`
		Plan    *struct {
			Endpoint *struct {
				BaseURL      string `json:"base_url"`
				Model        string `json:"model"`
				GatewayModel string `json:"gateway_model"`
				PiModel      string `json:"pi_model"`
			} `json:"endpoint"`
			Service *struct {
				DeployDir string `json:"deploy_dir"`
			} `json:"service"`
		} `json:"plan"`
		Registration *struct {
			PiModel string `json:"pi_model"`
			Model   string `json:"model"`
		} `json:"registration"`
	}
	entry := cachedDeployFile{
		name:    name,
		size:    info.Size(),
		modNano: modNano,
	}
	if json.Unmarshal(raw, &parsed) == nil && parsed.Plan != nil && parsed.Plan.Service != nil {
		entry.valid = true
		entry.id = strings.TrimSpace(parsed.ID)
		entry.piModel = strings.TrimSpace(parsed.PiModel)
		if entry.piModel == "" && parsed.Registration != nil {
			entry.piModel = strings.TrimSpace(parsed.Registration.PiModel)
		}
		entry.deployDir = strings.TrimSpace(parsed.Plan.Service.DeployDir)
		if parsed.Plan.Endpoint != nil {
			entry.normalizedURL = normalizeLoopbackKeyURL(parsed.Plan.Endpoint.BaseURL)
			if entry.piModel == "" {
				entry.piModel = strings.TrimSpace(parsed.Plan.Endpoint.PiModel)
			}
			entry.gatewayModel = strings.TrimSpace(parsed.Plan.Endpoint.GatewayModel)
			if entry.gatewayModel == "" {
				entry.gatewayModel = strings.TrimSpace(parsed.Plan.Endpoint.Model)
			}
		}
		if entry.gatewayModel == "" && parsed.Registration != nil {
			entry.gatewayModel = strings.TrimSpace(parsed.Registration.Model)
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
