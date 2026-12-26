package dshplugins

import (
	"bytes"
	"context"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// ExtensionSubprocessEnvOptions configures the default-deny environment
// allowlist applied to every DeepSeek Harness extension subprocess
// (`dsh plugin add/remove` and isolated `ProbeProfileStdoutPurity` runs).
type ExtensionSubprocessEnvOptions struct {
	DSHHome               string
	IsolatedHomeRoot      string
	PnpmBin               string
	DisableInstallScripts bool
}

// allowedExtensionEnvKeys is the strict default-deny allowlist of non-secret
// OS, locale, temp, CA bundle, and proxy keys permitted to reach third-party
// DeepSeek extension subprocesses. Every other host environment variable
// (cloud IAM credentials, VCS/registry tokens, LLM provider API keys, internal
// LingerX/TeamHub tokens, database secrets, SSH/GPG sockets, and dynamic
// loader / Git / Node injection variables) is dropped by default.
var allowedExtensionEnvKeys = map[string]struct{}{
	"PATH":               {},
	"PATHEXT":            {},
	"SYSTEMROOT":         {},
	"WINDIR":             {},
	"COMSPEC":            {},
	"OS":                 {},
	"USER":               {},
	"USERNAME":           {},
	"LOGNAME":            {},
	"SHELL":              {},
	"TERM":               {},
	"COLORTERM":          {},
	"NO_COLOR":           {},
	"FORCE_COLOR":        {},
	"CI":                 {},
	"LANG":               {},
	"LC_ALL":             {},
	"LC_CTYPE":           {},
	"LC_MESSAGES":        {},
	"TZ":                 {},
	"TMPDIR":             {},
	"TMP":                {},
	"TEMP":               {},
	"SSL_CERT_FILE":      {},
	"SSL_CERT_DIR":       {},
	"REQUESTS_CA_BUNDLE": {},
	"HTTP_PROXY":         {},
	"HTTPS_PROXY":        {},
	"NO_PROXY":           {},
	"ALL_PROXY":          {},
}

func isValidExtensionEnvKey(key string) bool {
	if key == "" {
		return false
	}
	for i := 0; i < len(key); i++ {
		c := key[i]
		if c == '=' || c == 0 || c < 0x20 || c == 0x7f {
			return false
		}
	}
	return true
}

func hasUnsafeEnvValueControlChars(val string) bool {
	for i := 0; i < len(val); i++ {
		if val[i] == 0 || val[i] == '\n' || val[i] == '\r' {
			return true
		}
	}
	return false
}

// isSafeProxyEnvValue allows corporate HTTP(S)/SOCKS proxy configuration ONLY
// when the value embeds zero credentials (`user:pass@`). Proxy URLs carrying
// userinfo are dropped so credentials cannot leak into untrusted extensions.
func isSafeProxyEnvValue(upperKey, val string) bool {
	if hasUnsafeEnvValueControlChars(val) {
		return false
	}
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return false
	}
	if upperKey == "NO_PROXY" {
		return !strings.ContainsAny(trimmed, "@ \t")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !parsed.IsAbs() || parsed.Hostname() == "" {
		return false
	}
	if parsed.User != nil || strings.Contains(parsed.Host, "@") {
		return false
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https", "socks5", "socks5h":
		return true
	default:
		return false
	}
}

// BuildExtensionSubprocessEnv constructs a strictly allowlisted, credential-free
// environment map for DeepSeek extension child processes. It isolates HOME,
// USERPROFILE, XDG_*, APPDATA, and LOCALAPPDATA inside opts.IsolatedHomeRoot so
// third-party extensions and package managers cannot read host ~/.npmrc,
// ~/.gitconfig, ~/.netrc, ~/.aws, or ~/.ssh files.
func BuildExtensionSubprocessEnv(hostEnv map[string]string, opts ExtensionSubprocessEnvOptions) (map[string]string, error) {
	out := make(map[string]string, 24)
	seenUpper := make(map[string]string, 24)

	for k, v := range hostEnv {
		if !isValidExtensionEnvKey(k) || hasUnsafeEnvValueControlChars(v) {
			continue
		}
		upper := strings.ToUpper(k)
		if _, allowed := allowedExtensionEnvKeys[upper]; !allowed {
			continue
		}
		if upper == "HTTP_PROXY" || upper == "HTTPS_PROXY" || upper == "ALL_PROXY" || upper == "NO_PROXY" {
			if !isSafeProxyEnvValue(upper, v) {
				continue
			}
		}
		if prevKey, dup := seenUpper[upper]; dup {
			delete(out, prevKey)
		}
		seenUpper[upper] = k
		out[k] = v
	}

	isolatedRoot := strings.TrimSpace(opts.IsolatedHomeRoot)
	if isolatedRoot != "" {
		isoHome := filepath.Join(isolatedRoot, "home")
		isoConfig := filepath.Join(isolatedRoot, "xdg-config")
		isoData := filepath.Join(isolatedRoot, "xdg-data")
		isoState := filepath.Join(isolatedRoot, "xdg-state")
		isoCache := filepath.Join(isolatedRoot, "xdg-cache")
		for _, dir := range []string{isoHome, isoConfig, isoData, isoState, isoCache} {
			if err := privatefs.EnsureDir(dir); err != nil {
				return nil, fmt.Errorf("prepare isolated extension home directory: %w", err)
			}
		}
		out["HOME"] = isoHome
		out["USERPROFILE"] = isoHome
		out["XDG_CONFIG_HOME"] = isoConfig
		out["XDG_DATA_HOME"] = isoData
		out["XDG_STATE_HOME"] = isoState
		out["XDG_CACHE_HOME"] = isoCache
		out["APPDATA"] = isoConfig
		out["LOCALAPPDATA"] = isoData
	}

	if dshHome := strings.TrimSpace(opts.DSHHome); dshHome != "" {
		out["DSH_HOME"] = dshHome
	}
	out["DSH_TELEMETRY_DISABLED"] = "1"

	if opts.DisableInstallScripts {
		// Double-layer enforcement alongside pnpm-workspace.yaml allowBuilds={}
		// and managed .npmrc ignore-scripts=true so lifecycle scripts never execute.
		out["npm_config_ignore_scripts"] = "true"
		// Prevent git invoked by pnpm/dsh from consulting host credential helpers,
		// system/global gitconfig insteadOf rewrites, or interactive prompts.
		out["GIT_TERMINAL_PROMPT"] = "0"
		out["GIT_CONFIG_NOSYSTEM"] = "1"
		if isolatedRoot != "" {
			emptyGitConfig := filepath.Join(isolatedRoot, "empty.gitconfig")
			if err := privatefs.WriteFile(emptyGitConfig, []byte("# isolated empty git config\n"), false); err != nil {
				return nil, fmt.Errorf("prepare isolated empty gitconfig: %w", err)
			}
			out["GIT_CONFIG_GLOBAL"] = emptyGitConfig
		}
	}

	if pnpmBin := strings.TrimSpace(opts.PnpmBin); pnpmBin != "" {
		if pnpmDir := filepath.Dir(pnpmBin); pnpmDir != "" {
			curPath := ""
			pathKey := "PATH"
			for k, v := range out {
				if strings.EqualFold(k, "PATH") {
					pathKey = k
					curPath = v
					break
				}
			}
			if curPath == "" {
				out[pathKey] = pnpmDir
			} else if first, _, _ := strings.Cut(curPath, string(os.PathListSeparator)); first != pnpmDir {
				out[pathKey] = pnpmDir + string(os.PathListSeparator) + curPath
			}
		}
	}

	return out, nil
}

func buildPluginCommandEnv(hostEnv map[string]string, dshHomeDir, isolatedHomeRoot, pnpmBin string) (map[string]string, error) {
	return BuildExtensionSubprocessEnv(hostEnv, ExtensionSubprocessEnvOptions{
		DSHHome:               dshHomeDir,
		IsolatedHomeRoot:      isolatedHomeRoot,
		PnpmBin:               pnpmBin,
		DisableInstallScripts: true,
	})
}

func detectPnpmBinary(env map[string]string) string {
	if override := lookupEnvCaseInsensitive(env, "LINGER_DSH_PNPM_BIN"); override != "" && fileExists(override) {
		return override
	}
	if p, err := exec.LookPath("pnpm"); err == nil && strings.TrimSpace(p) != "" {
		return p
	}
	home := lookupEnvCaseInsensitive(env, "HOME")
	if home == "" {
		home = lookupEnvCaseInsensitive(env, "USERPROFILE")
	}
	candidates := []string{
		"/opt/homebrew/bin/pnpm",
		"/usr/local/bin/pnpm",
	}
	if home != "" {
		candidates = append(candidates,
			filepath.Join(home, ".local", "share", "pnpm", "pnpm"),
			filepath.Join(home, ".volta", "bin", "pnpm"),
			filepath.Join(home, ".asdf", "shims", "pnpm"),
			filepath.Join(home, ".local", "share", "mise", "shims", "pnpm"),
		)
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	return ""
}

func defaultCommandRunner(
	ctx context.Context,
	binPath string,
	args []string,
	env map[string]string,
	dir string,
) (string, string, error) {
	cmd := exec.CommandContext(ctx, binPath, args...)
	process.Prepare(cmd)
	cmd.Dir = dir
	envSlice := make([]string, 0, len(env))
	for k, v := range env {
		envSlice = append(envSlice, k+"="+v)
	}
	cmd.Env = envSlice
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &limitedWriter{w: &stdout, limit: 32 * 1024}
	cmd.Stderr = &limitedWriter{w: &stderr, limit: 32 * 1024}
	err := cmd.Run()
	return redact.Text(stdout.String()), redact.Text(stderr.String()), err
}
