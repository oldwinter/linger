package clitools

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
)

// Presence-only scans. Never unmarshal a credential file into a config
// object, log a line, or project credential values into a status snapshot.
var (
	// gh writes host fields with two or four spaces. Deeper entries under
	// users can belong to an inactive account.
	ghCredential     = regexp.MustCompile(`^ {0,4}oauth_token:\s*['"]?[^\s#'"]`)
	glabCredential   = regexp.MustCompile(`^\s*token:\s*['"]?[^\s#'"]`)
	linearCredential = regexp.MustCompile(`^\s*(?:api_key|access_token|token|apiKey)\s*=\s*['"][^'"]`)
	cloudCredential  = regexp.MustCompile(`(?:^|[,{])\s*["']?(?:token|access_token|oauth_token|authToken|accessToken|api_token)["']?\s*[:=]\s*["'][^"']`)
	kubeCurrent      = regexp.MustCompile(`^current-context:\s*['"]?([a-zA-Z0-9_.@:/+-]+)['"]?\s*$`)
)

func scanConfig(file string, match func([]byte) bool) bool {
	if !filepath.IsAbs(file) {
		return false
	}
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return false
	}
	if match == nil {
		return true
	}
	f, err := os.Open(file)
	if err != nil {
		return false
	}
	defer f.Close()
	scanner := bufio.NewScanner(io.LimitReader(f, 1<<20))
	for scanner.Scan() {
		if match(scanner.Bytes()) {
			return true
		}
	}
	return false
}
func fileLogin(home, id string) bool {
	xdg := os.Getenv("XDG_CONFIG_HOME")
	check := func(pattern *regexp.Regexp, paths ...string) bool {
		match := func(line []byte) bool {
			return pattern.Match(line) && !bytes.Contains(line, []byte("keyring:")) && !bytes.Contains(line, []byte("keychain:"))
		}
		for _, p := range paths {
			if scanConfig(filepath.Join(home, p), match) {
				return true
			}
			if rel, ok := strings.CutPrefix(p, ".config/"); ok && filepath.IsAbs(xdg) && scanConfig(filepath.Join(xdg, rel), match) {
				return true
			}
		}
		return false
	}
	switch id {
	case "gh":
		return check(ghCredential, ".config/gh/hosts.yml")
	case "linear":
		return check(linearCredential, ".config/linear/credentials.toml")
	case "glab":
		return check(glabCredential, ".config/glab-cli/config.yml")
	case "vercel":
		return check(cloudCredential, "Library/Application Support/com.vercel.cli/auth.json", ".local/share/com.vercel.cli/auth.json", ".config/com.vercel.cli/auth.json")
	case "railway":
		return check(cloudCredential, ".railway/config.json")
	case "netlify":
		return check(cloudCredential, "Library/Preferences/netlify/config.json", ".config/netlify/config.json")
	case "wrangler":
		return check(cloudCredential, ".wrangler/config/default.toml", "Library/Preferences/.wrangler/config/default.toml", ".config/.wrangler/config/default.toml")
	case "rclone":
		dir, _ := os.UserConfigDir()
		return scanConfig(filepath.Join(dir, "rclone/rclone.conf"), nil) || scanConfig(filepath.Join(home, ".rclone.conf"), nil) || scanConfig(filepath.Join(home, ".config/rclone/rclone.conf"), nil)
	case "aws":
		return scanConfig(filepath.Join(home, ".aws/config"), nil) || scanConfig(filepath.Join(home, ".aws/credentials"), nil)
	}
	return false
}

func reachability(e *Entry, plain bool, platform string) string {
	if !e.Installed {
		return "not_installed"
	}
	switch e.ID {
	case "aws", "docker", "kubectl":
		if platform == "darwin" || platform == "linux" {
			return "host_only_sandbox_denied"
		}
	case "gh", "glab", "linear":
		if e.AuthState == "logged_in" && (!plain || e.keyring) {
			if platform == "darwin" {
				return "host_only_keychain"
			}
			return "unknown"
		}
	}
	if e.AuthState == "not_applicable" || e.AuthState == "logged_in" {
		return "ready_for_agents"
	}
	return "unknown"
}

func (m *Manager) authenticate(ctx context.Context, path, home string, r recipe, e *Entry, offline bool) {
	plain := fileLogin(home, e.ID)
	local := func(args ...string) string {
		out, err := m.local(ctx, path, e.BinaryPath, args...)
		if err != nil {
			return ""
		}
		return out
	}
	switch e.ID {
	case "docker":
		e.put("context", local("context", "show"))
	case "kubectl":
		if !e.put("context", local("config", "current-context")) {
			scanConfig(filepath.Join(home, ".kube/config"), func(line []byte) bool {
				match := kubeCurrent.FindSubmatch(line)
				return len(match) == 2 && e.put("context", string(match[1]))
			})
		}
	case "aws":
		profiles := local("configure", "list-profiles")
		e.AuthState = loginState(plain || profiles != "")
		if profile, _, multi := strings.Cut(profiles, "\n"); !multi {
			e.put("profile", profile)
		}
	case "rclone":
		e.AuthState = loginState(plain)
	case "opencli":
		// The doctor protocol emits one [OK] record per discovered component.
		doctor := local("doctor")
		e.AuthState = loginState(strings.Contains(doctor, "[OK] Extension installed") && strings.Contains(doctor, "[OK] Extension token"))
	default:
		if r.host != "" {
			val, ok := os.LookupEnv("LINEAR_API_KEY")
			linearEnv := ok && strings.TrimSpace(val) != ""
			if blocked("auth_probe", r.host) || offline {
				e.AuthState = "airgap_skipped"
				if plain || (r.id == "linear" && linearEnv) {
					e.AuthState = "logged_in"
				}
			} else if r.id == "linear" && linearEnv && !plain {
				// The key is deliberately not forwarded to a subprocess.
				e.AuthState = "logged_in"
			} else {
				m.online(ctx, path, r, e)
			}
			if r.id == "linear" && linearEnv && !plain {
				e.SandboxReachability = "unknown"
				return
			}
		}
	}
	e.SandboxReachability = reachability(e, plain, runtime.GOOS)
}
func loginState(ok bool) string {
	if ok {
		return "logged_in"
	}
	return "logged_out"
}

// Older CLI parsers reject the JSON option before making a request. Only
// retry a diagnostic naming the specific output option passed in argv.
var rejectedAuthOption = regexp.MustCompile(`(?im)^(?:error:\s*)?(?:unknown(?: or unexpected)?|unrecognized|unsupported|unexpected) (?:flag|option|argument):?\s+['"]?(--json|--format)['"]?(?:\s|$)`)

func (m *Manager) online(parent context.Context, path string, r recipe, e *Entry) {
	ctx, cancel := context.WithTimeout(parent, 4*time.Second)
	defer cancel()
	for i, args := range [][]string{r.auth, r.fallback} {
		if len(args) == 0 || ctx.Err() != nil {
			return
		}
		if blocked("auth_probe", r.host) {
			e.AuthState = "airgap_skipped"
			return
		}
		canFallback := i == 0 && len(r.fallback) > 0
		out, err := m.probe(ctx, command{path: e.BinaryPath, searchPath: path, args: args, captureStderr: canFallback})
		record("auth_probe", r.host, err)
		if err != nil {
			var exit *exec.ExitError
			if !errors.As(err, &exit) || ctx.Err() != nil {
				return
			}
			if canFallback {
				if match := rejectedAuthOption.FindStringSubmatch(out); match != nil && slices.Contains(args, match[1]) {
					continue
				}
			}
			e.AuthState = "logged_out"
			return
		}
		// gh returns exit zero even when every host is logged out in JSON mode.
		if r.id == "gh" && len(args) > 2 {
			var data struct {
				Hosts map[string][]struct {
					Active                    bool
					State, Login, TokenSource string
				}
			}
			if json.Unmarshal([]byte(out), &data) != nil || data.Hosts == nil {
				return
			}
			e.AuthState = "logged_out"
			for host, accounts := range data.Hosts {
				for _, account := range accounts {
					if account.Active && account.State == "success" {
						e.AuthState = "logged_in"
						e.keyring = account.TokenSource == "keyring" || account.TokenSource == "keychain"
						e.put("host", host)
						e.put("account", account.Login)
						return
					}
				}
			}
			return
		}
		e.AuthState = "logged_in"
		var meta struct {
			Username, Login string
			Authenticated   *bool
			LoggedIn        *bool `json:"loggedIn"`
		}
		if json.Unmarshal([]byte(out), &meta) == nil {
			if (meta.Authenticated != nil && !*meta.Authenticated) || (meta.LoggedIn != nil && !*meta.LoggedIn) {
				e.AuthState = "logged_out"
				return
			}
			if !e.put("account", meta.Username) {
				e.put("account", meta.Login)
			}
		} else if len(args) == 1 && r.id == "vercel" {
			e.put("account", out)
		}
		return
	}
}
