package telemetry

import (
	"encoding/json"
	"net/url"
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
	endpointModel string
	normalizedURL string
	deployDir     string
	valid         bool
}

type cachedRuntimeIndexEntry struct {
	id            string
	piModel       string
	gatewayModel  string
	endpointModel string
	normalizedURL string
	apiKeyFile    string
}

type loopbackAuthSourceKind string

const (
	loopbackAuthSourceIndex  loopbackAuthSourceKind = "index"
	loopbackAuthSourceDeploy loopbackAuthSourceKind = "deploy"
)

type loopbackAuthSources struct {
	indexKey      string
	indexKeyPath  string
	deployKey     string
	deployKeyPath string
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
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return strings.TrimSuffix(strings.TrimRight(trimmed, "/"), "/v1")
	}
	parsed.Scheme = strings.ToLower(parsed.Scheme)
	parsed.Host = strings.ToLower(parsed.Host)
	parsed.Path = strings.TrimSuffix(strings.TrimRight(parsed.Path, "/"), "/v1")
	parsed.RawPath = ""
	return parsed.String()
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
	sources := k.lookupSources(stateDir, modelID, "", baseURL)
	if sources.indexKey != "" {
		return sources.indexKey
	}
	return sources.deployKey
}

func (k *loopbackAPIKeyCache) lookupSources(stateDir, modelID, piModel, baseURL string) loopbackAuthSources {
	if stateDir == "" {
		return loopbackAuthSources{}
	}
	normalizedTarget := normalizeLoopbackKeyURL(baseURL)
	if normalizedTarget == "" {
		return loopbackAuthSources{}
	}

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

	var sources loopbackAuthSources
	sources.indexKey, sources.indexKeyPath = k.lookupRuntimeIndexLocked(stateDir, modelID, piModel, normalizedTarget)

	modelsDir := filepath.Join(stateDir, "library", "models")
	dirInfo, err := os.Stat(modelsDir)
	if err != nil || !dirInfo.IsDir() {
		if k.modelsDir == modelsDir {
			k.dirValid = false
			k.orderedNames = nil
			clear(k.files)
		}
		return sources
	}

	dirModNano := dirInfo.ModTime().UnixNano()
	if k.modelsDir != modelsDir || !k.dirValid || k.dirModNano != dirModNano {
		entries, readErr := os.ReadDir(modelsDir)
		if readErr != nil {
			k.dirValid = false
			return sources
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
		matched := matchesLoopbackKeyTarget(rec.id, rec.piModel, rec.gatewayModel, rec.endpointModel, rec.normalizedURL, modelID, normalizedTarget) ||
			(piModel != "" && matchesLoopbackKeyTarget(rec.id, rec.piModel, rec.gatewayModel, rec.endpointModel, rec.normalizedURL, piModel, normalizedTarget))
		if !matched {
			continue
		}
		if rec.deployDir == "" {
			continue
		}
		primaryPath := filepath.Clean(filepath.Join(rec.deployDir, "api-key"))
		if key := k.loadKeyFileLocked(primaryPath); key != "" {
			sources.deployKey = key
			sources.deployKeyPath = primaryPath
			break
		}
		pinnedPath := filepath.Clean(filepath.Join(rec.deployDir, ".pinned-api-key"))
		if key := k.loadKeyFileLocked(pinnedPath); key != "" {
			sources.deployKey = key
			sources.deployKeyPath = pinnedPath
			break
		}
		// Preserve the bound deploy key path even when the file is temporarily
		// empty so 401 path-drift checks cannot be bypassed by an empty file.
		if info, statErr := os.Lstat(pinnedPath); statErr == nil && info.Mode().IsRegular() {
			if _, primaryErr := os.Lstat(primaryPath); primaryErr != nil {
				sources.deployKeyPath = pinnedPath
				break
			}
		}
		sources.deployKeyPath = primaryPath
		break
	}
	return sources
}

// matchesLoopbackKeyTarget requires BOTH normalized endpoint match AND exact
// model/registered-alias match (never matching via lossy filename sanitization
// that can collide across distinct model IDs like "foo:bar" vs "foo/bar").
func matchesLoopbackKeyTarget(
	entryID, entryPiModel, entryGatewayModel, entryEndpointModel, entryNormalizedURL, modelID, normalizedTarget string,
) bool {
	if normalizedTarget == "" || entryNormalizedURL == "" || entryNormalizedURL != normalizedTarget {
		return false
	}
	trimmedModel := strings.TrimSpace(modelID)
	if trimmedModel == "" {
		return false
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
	return entryEndpointModel != "" && entryEndpointModel == trimmedModel
}

func (k *loopbackAPIKeyCache) lookupRuntimeIndexLocked(stateDir, modelID, piModel, normalizedTarget string) (string, string) {
	indexPath := filepath.Join(stateDir, "runtime-index.json")
	info, err := os.Lstat(indexPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxDeployFileSize {
		k.runtimeIndexValid = false
		k.runtimeIndexModels = nil
		return "", ""
	}
	modNano := info.ModTime().UnixNano()
	if !k.runtimeIndexValid || k.runtimeIndexSize != info.Size() || k.runtimeIndexMod != modNano {
		raw, readErr := os.ReadFile(indexPath)
		if readErr != nil {
			k.runtimeIndexValid = false
			k.runtimeIndexModels = nil
			return "", ""
		}
		var doc struct {
			Models []struct {
				ID           string `json:"id"`
				PiModel      string `json:"pi_model"`
				GatewayModel string `json:"gateway_model"`
				Model        string `json:"model"`
				BaseURL      string `json:"base_url"`
				APIKeyFile   string `json:"api_key_file"`
				PiSpec       *struct {
					Model      string `json:"model"`
					PiModel    string `json:"pi_model"`
					BaseURL    string `json:"base_url"`
					APIKeyFile string `json:"api_key_file"`
				} `json:"pi_spec"`
			} `json:"models"`
		}
		if json.Unmarshal(raw, &doc) != nil {
			k.runtimeIndexValid = false
			k.runtimeIndexModels = nil
			return "", ""
		}
		entries := make([]cachedRuntimeIndexEntry, 0, len(doc.Models))
		for _, m := range doc.Models {
			topURL := strings.TrimSpace(m.BaseURL)
			topKey := ""
			if top := strings.TrimSpace(m.APIKeyFile); top != "" && filepath.IsAbs(top) {
				topKey = filepath.Clean(top)
			}
			var specURL, specKey string
			if m.PiSpec != nil {
				specURL = strings.TrimSpace(m.PiSpec.BaseURL)
				if nested := strings.TrimSpace(m.PiSpec.APIKeyFile); nested != "" && filepath.IsAbs(nested) {
					specKey = filepath.Clean(nested)
				}
			}
			topPiModel := strings.TrimSpace(m.PiModel)
			topGatewayModel := strings.TrimSpace(m.GatewayModel)
			topEndpointModel := strings.TrimSpace(m.Model)
			var specPiModel, specEndpointModel string
			if m.PiSpec != nil {
				specPiModel = strings.TrimSpace(m.PiSpec.PiModel)
				specEndpointModel = strings.TrimSpace(m.PiSpec.Model)
			}
			normTop := normalizeLoopbackKeyURL(topURL)
			normSpec := normalizeLoopbackKeyURL(specURL)
			appendEntry := func(normURL, keyFile, piModel, gatewayModel, endpointModel string) {
				if normURL == "" || keyFile == "" {
					return
				}
				entries = append(entries, cachedRuntimeIndexEntry{
					id:            strings.TrimSpace(m.ID),
					piModel:       piModel,
					gatewayModel:  gatewayModel,
					endpointModel: endpointModel,
					normalizedURL: normURL,
					apiKeyFile:    keyFile,
				})
			}
			// Atomic same-layer binding: when top-level and nested pi_spec declare
			// different canonical endpoints, NEVER inherit key paths or model
			// aliases across layers.
			if normSpec != "" && normTop != "" && normSpec != normTop {
				appendEntry(normSpec, specKey, specPiModel, "", specEndpointModel)
				appendEntry(normTop, topKey, topPiModel, topGatewayModel, topEndpointModel)
				continue
			}
			effectiveNorm := normSpec
			if effectiveNorm == "" {
				effectiveNorm = normTop
			}
			effectiveKey := specKey
			if effectiveKey == "" {
				effectiveKey = topKey
			}
			mergedPiModel := topPiModel
			if mergedPiModel == "" {
				mergedPiModel = specPiModel
			}
			mergedEndpointModel := topEndpointModel
			if mergedEndpointModel == "" {
				mergedEndpointModel = specEndpointModel
			}
			appendEntry(effectiveNorm, effectiveKey, mergedPiModel, topGatewayModel, mergedEndpointModel)
		}
		k.runtimeIndexSize = info.Size()
		k.runtimeIndexMod = modNano
		k.runtimeIndexValid = true
		k.runtimeIndexModels = entries
	}
	var fallbackEmptyPath string
	for _, entry := range k.runtimeIndexModels {
		matched := matchesLoopbackKeyTarget(entry.id, entry.piModel, entry.gatewayModel, entry.endpointModel, entry.normalizedURL, modelID, normalizedTarget) ||
			(piModel != "" && matchesLoopbackKeyTarget(entry.id, entry.piModel, entry.gatewayModel, entry.endpointModel, entry.normalizedURL, piModel, normalizedTarget))
		if !matched {
			continue
		}
		if key := k.loadKeyFileLocked(entry.apiKeyFile); key != "" {
			return key, entry.apiKeyFile
		}
		if fallbackEmptyPath == "" {
			fallbackEmptyPath = entry.apiKeyFile
		}
	}
	return "", fallbackEmptyPath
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
			entry.endpointModel = strings.TrimSpace(parsed.Plan.Endpoint.Model)
		}
		if entry.endpointModel == "" && parsed.Registration != nil {
			entry.endpointModel = strings.TrimSpace(parsed.Registration.Model)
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
