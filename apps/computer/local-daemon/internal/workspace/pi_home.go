package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// PiSourceEnvironment validates the Linger-managed PI_CODING_AGENT_DIR and
// removes ambient TEAMHUB_* overrides without ever falling back to ~/.pi/agent.
func PiSourceEnvironment(environment map[string]string) (map[string]string, error) {
	result := make(map[string]string, len(environment)+1)
	for key, value := range environment {
		if strings.HasPrefix(strings.ToUpper(key), "TEAMHUB_") && key != "TEAMHUB_CONFIG" && key != "TEAMHUB_PROFILE" {
			continue
		}
		result[key] = value
	}
	root := strings.TrimSpace(EnvLookup(result, "PI_CODING_AGENT_DIR"))
	if root == "" {
		return nil, errors.New("Pi source directory requires managed PI_CODING_AGENT_DIR")
	}
	if !filepath.IsAbs(root) {
		return nil, errors.New("Pi source directory must be absolute")
	}
	// Resolve existing aliases once; never create per-Context auth symlinks.
	if canonical, err := filepath.EvalSymlinks(root); err == nil {
		root = canonical
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for key := range result {
		if strings.EqualFold(key, "PI_CODING_AGENT_DIR") {
			delete(result, key)
		}
	}
	result["PI_CODING_AGENT_DIR"] = filepath.Clean(root)
	return result, nil
}

// PiConfigDigest identifies the user's Pi settings.json and models.json in
// the agent directory PiSourceEnvironment chose. The Daemon reads them once
// while it prepares an Operation, so a parked Pi serves later Operations until
// the user's own edit changes them; auth.json is never read or moved.
func PiConfigDigest(environment map[string]string) (string, error) {
	dir := environment["PI_CODING_AGENT_DIR"]
	if dir == "" {
		return "", errors.New("Pi source directory is unavailable")
	}
	sum := sha256.New()
	for _, name := range []string{"settings.json", "models.json"} {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", fmt.Errorf("Pi settings could not be read: %w", err)
		}
		// Length-prefixed records keep adjacent files from blurring.
		for _, value := range []string{name, string(data)} {
			var size [8]byte
			binary.BigEndian.PutUint64(size[:], uint64(len(value)))
			sum.Write(size[:])
			sum.Write([]byte(value))
		}
	}
	return hex.EncodeToString(sum.Sum(nil)), nil
}

func PreparePiRuntimeHome(ctx context.Context, root string, identity RuntimeHomeIdentity) (*RuntimeHome, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if identity.ProviderType != "pi" {
		return nil, errors.New("Pi Runtime home identity is invalid")
	}
	home, err := claimRuntimeHome(root, identity)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(home.Path, "sessions"), 0o700); err != nil {
		_ = home.Close()
		return nil, err
	}
	return home, nil
}

// PreparePiExternalGatewayOverlay builds an isolated, owner-only (0700/0600)
// per-Operation Pi agent directory cloned from sourcePiDir whose models.json
// points providers[providerID].baseUrl to proxyBaseURL (/p/<opToken>/v1) and
// apiKey to placeholderAPIKey, leaving all other providers (localmodels-lib-*,
// localmodels-byok, and merged user providers) intact. This lets concurrent
// multi-Bot Pi Operations each hold an isolated capability lease without racing
// on the shared <stateDir>/pi-home/.pi/agent/models.json file or exposing
// Magpie's real port.
func PreparePiExternalGatewayOverlay(targetDir, sourcePiDir, providerID, proxyBaseURL, placeholderAPIKey string) error {
	cleanTarget := filepath.Clean(strings.TrimSpace(targetDir))
	if cleanTarget == "" || !filepath.IsAbs(cleanTarget) {
		return errors.New("Pi gateway overlay target directory must be absolute")
	}
	providerID = strings.TrimSpace(providerID)
	if providerID == "" {
		providerID = "extgw-magpie"
	}
	proxyBaseURL = strings.TrimRight(strings.TrimSpace(proxyBaseURL), "/")
	if proxyBaseURL == "" {
		return errors.New("Pi gateway overlay requires proxy baseUrl")
	}
	if strings.TrimSpace(placeholderAPIKey) == "" {
		placeholderAPIKey = "magpie-lingerx-proxy" //nolint:gosec // Non-secret sentinel header value for loopback proxy.
	}
	if err := privatefs.EnsureDir(cleanTarget); err != nil {
		return err
	}

	const maxPiOverlayFileBytes = 512 * 1024
	doc := map[string]any{}
	if strings.TrimSpace(sourcePiDir) != "" {
		srcModelsPath := filepath.Join(filepath.Clean(sourcePiDir), "models.json")
		if raw, err := readPiOverlaySourceFile(srcModelsPath, maxPiOverlayFileBytes); err == nil {
			_ = json.Unmarshal(raw, &doc)
		} else if !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("read Pi source models.json: %w", err)
		}
		srcSettingsPath := filepath.Join(filepath.Clean(sourcePiDir), "settings.json")
		if rawSettings, err := readPiOverlaySourceFile(srcSettingsPath, maxPiOverlayFileBytes); err == nil {
			if writeErr := writePrivateRuntimeFile(filepath.Join(cleanTarget, "settings.json"), rawSettings); writeErr != nil {
				return writeErr
			}
		} else if !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("read Pi source settings.json: %w", err)
		}
	}

	providers, ok := doc["providers"].(map[string]any)
	if !ok || providers == nil {
		providers = map[string]any{}
	}
	entry, ok := providers[providerID].(map[string]any)
	if !ok || entry == nil {
		entry = map[string]any{
			"api":    "openai-completions",
			"models": []any{},
		}
	}
	entry["baseUrl"] = proxyBaseURL
	entry["apiKey"] = placeholderAPIKey
	providers[providerID] = entry
	doc["providers"] = providers

	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writePrivateRuntimeFile(filepath.Join(cleanTarget, "models.json"), encoded)
}

// PreparePiReadOnlySweepOverlay stages an isolated, owner-only (0700/0600)
// per-Operation Pi agent directory inside an ephemeral operation temp root for
// read_only_sweep runs. Copying the managed config and credential files into
// the writable temp root lets Pi acquire *.lock directories while keeping the
// real managed pi-home directory kernel read-only.
func PreparePiReadOnlySweepOverlay(targetDir, sourcePiDir string) error {
	cleanTarget := filepath.Clean(strings.TrimSpace(targetDir))
	if cleanTarget == "" || !filepath.IsAbs(cleanTarget) {
		return errors.New("Pi sweep overlay target directory must be absolute")
	}
	if err := privatefs.EnsureDir(cleanTarget); err != nil {
		return err
	}
	cleanSource := strings.TrimSpace(sourcePiDir)
	if cleanSource == "" {
		return nil
	}
	cleanSource = filepath.Clean(cleanSource)
	const maxPiSweepFileBytes = 512 * 1024
	for _, name := range []string{"models.json", "settings.json", "auth.json", "mcp-auth.json", "models-store.json"} {
		srcPath := filepath.Join(cleanSource, name)
		raw, err := readPiOverlaySourceFile(srcPath, maxPiSweepFileBytes)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return fmt.Errorf("read Pi sweep source %s: %w", name, err)
		}
		if writeErr := writePrivateRuntimeFile(filepath.Join(cleanTarget, name), raw); writeErr != nil {
			return writeErr
		}
	}
	return nil
}

func readPiOverlaySourceFile(path string, maxBytes int64) ([]byte, error) {
	file, err := privatefs.OpenRead(path, false)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("file exceeds %d byte overlay cap", maxBytes)
	}
	return data, nil
}
