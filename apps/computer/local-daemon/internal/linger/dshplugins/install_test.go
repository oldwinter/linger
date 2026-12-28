package dshplugins

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestInstallCommandFailures(t *testing.T) {
	root := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
	exit := errors.New("exit status 1")
	const resolver = "ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR"
	for _, tc := range []struct {
		name, stdout, stderr string
		err                  error
		code                 string
	}{
		{"resolver", "", "Error: " + resolver, exit, "REGISTRY_NETWORK_ERROR"},
		{"reset", "ECONNRESET", "", exit, "REGISTRY_NETWORK_ERROR"},
		{"dns", "", "ENOTFOUND", exit, "REGISTRY_NETWORK_ERROR"},
		{"dns retry", "", "", errors.New("EAI_AGAIN"), "REGISTRY_NETWORK_ERROR"},
		{"unreachable", "", "ENETUNREACH", exit, "REGISTRY_NETWORK_ERROR"},
		{"typed dns", "", "", &net.DNSError{IsNotFound: true}, "REGISTRY_NETWORK_ERROR"},
		{"deadline", "", "", fmt.Errorf("process: %w", context.DeadlineExceeded), "INSTALL_TIMEOUT"},
		{"typed timeout", "", "", &net.DNSError{IsTimeout: true}, "INSTALL_TIMEOUT"},
		{"timeout", "", "ETIMEDOUT", exit, "INSTALL_TIMEOUT"},
		{"resolver timeout", "", resolver + " (ETIMEDOUT)", exit, "INSTALL_TIMEOUT"},
		{"missing package", "", "ERR_PNPM_FETCH_404", exit, "INVALID_PACKAGE_SPEC"},
		{"missing version", "", "ERR_PNPM_NO_MATCHING_VERSION", exit, "INVALID_PACKAGE_SPEC"},
		{"build blocked", "", "build-blocked", exit, "BUILD_SCRIPTS_BLOCKED"},
		{"stdout build warning", "Ignored build scripts: helper", "ETIMEDOUT", exit, "BUILD_SCRIPTS_BLOCKED"},
		{"stdout build code", "ERR_PNPM_IGNORED_BUILDS", "", exit, "BUILD_SCRIPTS_BLOCKED"},
		{"stderr build config", "ECONNRESET", "allowBuilds", exit, "BUILD_SCRIPTS_BLOCKED"},
		{"retry then missing", "", "WARN ETIMEDOUT.\nERR_PNPM_FETCH_404", exit, "INVALID_PACKAGE_SPEC"},
		{"retry on stderr", "ERR_PNPM_NO_MATCHING_VERSION", "ETIMEDOUT", exit, "INVALID_PACKAGE_SPEC"},
		{"typed timeout wins", "ERR_PNPM_FETCH_404", "", &net.DNSError{IsTimeout: true}, "INSTALL_TIMEOUT"},
		{"deadline wins", "", "ERR_PNPM_FETCH_404", context.DeadlineExceeded, "INSTALL_TIMEOUT"},
		{"colored code", "", "\x1b[31;1mERR_PNPM_FETCH_404\x1b[0m:", exit, "INVALID_PACKAGE_SPEC"},
		{"punctuation", "", "error=ECONNABORTED;", exit, "REGISTRY_NETWORK_ERROR"},
		{"bad gateway", "", "ERR_PNPM_FETCH_502", exit, "REGISTRY_NETWORK_ERROR"},
		{"unavailable", "ERR_PNPM_FETCH_503", "", exit, "REGISTRY_NETWORK_ERROR"},
		{"gateway timeout", "", "ERR_PNPM_FETCH_504", exit, "INSTALL_TIMEOUT"},
		{"meta fetch", "", "ERR_PNPM_META_FETCH_FAIL", exit, "REGISTRY_NETWORK_ERROR"},
		{"undici socket", "", "UND_ERR_SOCKET.", exit, "REGISTRY_NETWORK_ERROR"},
		{"connect timeout", "UND_ERR_CONNECT_TIMEOUT", "", exit, "INSTALL_TIMEOUT"},
		{"headers timeout", "", "UND_ERR_HEADERS_TIMEOUT", exit, "INSTALL_TIMEOUT"},
		{"body timeout", "", "UND_ERR_BODY_TIMEOUT", exit, "INSTALL_TIMEOUT"},
		{"node socket", "", "Error: socket hang up", exit, "REGISTRY_NETWORK_ERROR"},
		{"node fetch", "TypeError: fetch failed", "", exit, "REGISTRY_NETWORK_ERROR"},
		{"unrelated prose", "previous fetch failed unexpectedly", "", exit, "EXTENSION_INSTALL_FAILED"},
		{"unauthorized", "ETIMEDOUT", "ERR_PNPM_FETCH_401", exit, "EXTENSION_INSTALL_FAILED"},
		{"forbidden", "ERR_PNPM_FETCH_403", "ERR_PNPM_META_FETCH_FAIL", exit, "EXTENSION_INSTALL_FAILED"},
		{"unknown", "", "NOT_ETIMEDOUT EAI_AGAIN_SUFFIX", exit, "EXTENSION_INSTALL_FAILED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mgr := NewManager(ManagerOptions{
				StateDir:       t.TempDir(),
				DSHPackageRoot: root,
				DSHBinaryPath:  filepath.Join(root, "dsh"),
				HostEnv:        map[string]string{},
				PnpmLookup:     func(map[string]string) string { return filepath.Join(root, "pnpm") },
				CommandRunner: func(context.Context, string, []string, map[string]string, string) (string, string, error) {
					return tc.stdout, tc.stderr + "\n/private/fixture-only/path", tc.err
				},
			})
			res, err := mgr.Install(t.Context(), InstallRequest{PackageName: "@deepseek-ai/dsh-feishu"})
			var coded *Error
			if res != nil || !errors.As(err, &coded) || coded.Code != tc.code || !errors.Is(err, tc.err) {
				t.Fatalf("got result=%v error=%v, want %s wrapping the runner failure", res, err, tc.code)
			}
			if coded.Message == "" || strings.Contains(err.Error(), "fixture-only") || strings.Contains(err.Error(), resolver) {
				t.Fatalf("unsafe or empty diagnostic: %v", err)
			}
		})
	}
}

func TestInstallRegistryBoundaries(t *testing.T) {
	home := t.TempDir()
	if err := os.Mkdir(filepath.Join(home, "runtime"), 0o700); err != nil {
		t.Fatal(err)
	}
	const legacy = `{"schema":"simplex.region/v1","region":"cn","method":"user","resolved_at":"2025-01-01T00:00:00Z"}`
	if err := os.WriteFile(filepath.Join(home, "runtime", "region.json"), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	root := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
	for _, tc := range []struct {
		name, stateDir string
		mirror         bool
	}{
		{"legacy user preference", "", true},
		{"blank state directory", " \t ", true},
		{"unrelated state directory", filepath.Join(home, "custom", "state"), false},
		{"relative state directory", "runtime/localmodels/state", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ran := false
			mgr := NewManager(ManagerOptions{
				StateDir:       t.TempDir(),
				DSHPackageRoot: root,
				DSHBinaryPath:  filepath.Join(root, "dsh"),
				HostEnv:        map[string]string{"LINGER_HOME": " " + home + " ", "LINGER_LOCALMODELS_STATE": tc.stateDir},
				PnpmLookup:     func(map[string]string) string { return filepath.Join(root, "pnpm") },
				CommandRunner: func(_ context.Context, _ string, args []string, _ map[string]string, _ string) (string, string, error) {
					ran = true
					if slices.Contains(args, "--registry=https://registry.npmmirror.com") != tc.mirror {
						t.Errorf("unexpected registry in %v", args)
					}
					return "ETIMEDOUT", "ERR_PNPM_FETCH_404", context.Canceled
				},
			})
			req := InstallRequest{SourceType: "official", PackageName: "@deepseek-ai/dsh-feishu", Registry: "https://registry.npmmirror.com"}
			var coded *Error
			if _, err := mgr.Install(t.Context(), req); ran || !errors.As(err, &coded) || coded.Code != ErrCodeInvalidPackageSpec {
				t.Fatalf("explicit mirror must not bypass official registry checks: %v", err)
			}
			req.Registry = ""
			if _, err := mgr.Install(t.Context(), req); !ran || !errors.Is(err, context.Canceled) || errors.As(err, &coded) {
				t.Fatalf("expected cancellation from the stub: %v", err)
			}
		})
	}
}

func TestInstallCommandDeadline(t *testing.T) {
	root := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
	state := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		mgr := NewManager(ManagerOptions{
			StateDir:       state,
			DSHPackageRoot: root,
			DSHBinaryPath:  filepath.Join(root, "dsh"),
			HostEnv:        map[string]string{},
			PnpmLookup:     func(map[string]string) string { return filepath.Join(root, "pnpm") },
			CommandRunner: func(ctx context.Context, _ string, _ []string, _ map[string]string, _ string) (string, string, error) {
				<-ctx.Done()
				return "", "", errors.New("signal: killed")
			},
		})
		_, err := mgr.Install(t.Context(), InstallRequest{PackageName: "@deepseek-ai/dsh-feishu"})
		var coded *Error
		if !errors.As(err, &coded) || coded.Code != "INSTALL_TIMEOUT" || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected the command deadline even if the parent is live, got %v", err)
		}
	})
}

func TestInstallRegistrySelection(t *testing.T) {
	root := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
	now := time.Date(2026, 12, 27, 1, 0, 0, 0, time.UTC)
	const (
		mirror = "https://registry.npmmirror.com"
		custom = "https://packages.example.test/npm"
		probe  = `{"schema":"linger.installer-region/v1","region":"cn","method":"probe","resolved_at":"2026-12-27T00:00:00Z"}`
		global = `{"schema":"linger.installer-region/v1","region":"global","method":"user","resolved_at":"2026-12-27T00:00:00Z"}`
	)
	official := InstallRequest{PackageName: "@deepseek-ai/dsh-feishu", SourceType: "official"}
	npm := InstallRequest{PackageName: "community-helper", SourceType: "npm", Version: "1.2.3", ConfirmRisks: true}
	explicit := npm
	explicit.Registry = custom
	market := explicit
	market.SourceType = "market"
	git := InstallRequest{SourceType: "git", Spec: "git+https://github.com/acme/helper.git#0123456789abcdef0123456789abcdef01234567", ConfirmRisks: true}
	for _, tc := range []struct {
		name, record, region string
		req                  InstallRequest
		want                 string
	}{
		{"cn official", probe, "", official, mirror},
		{"cn npm", probe, "", npm, mirror},
		{"global", global, "", official, ""},
		{"missing", "", "", npm, ""},
		{"invalid json", "{", "", npm, ""},
		{"invalid region", strings.Replace(probe, "cn", "other", 1), "", npm, ""},
		{"expired", strings.Replace(probe, "12-27", "12-26", 1), "", npm, ""},
		{"env global", probe, "global", official, ""},
		{"env cn", global, "cn", official, mirror},
		{"explicit", probe, "cn", explicit, custom},
		{"catalog", probe, "cn", market, custom},
		{"git", probe, "cn", git, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			if tc.record != "" {
				if err := os.Mkdir(filepath.Join(home, "installer"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(home, "installer", "region.json"), []byte(tc.record), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			stop := errors.New("stop after checking the command")
			mgr := NewManager(ManagerOptions{
				StateDir:       filepath.Join(home, "computer", "state"),
				DSHPackageRoot: root,
				DSHBinaryPath:  filepath.Join(root, "dsh"),
				HostEnv: map[string]string{
					"HOME":                     home,
					"LINGER_LOCALMODELS_STATE": filepath.Join(home, "runtime", "localmodels", "state"),
					"SIMPLEX_REGION":           tc.region,
					"NPM_CONFIG_REGISTRY":      "https://untrusted.example",
					"NPM_TOKEN":                "fixture-only",
				},
				Now:        func() time.Time { return now },
				PnpmLookup: func(map[string]string) string { return filepath.Join(root, "pnpm") },
				CommandRunner: func(_ context.Context, _ string, args []string, env map[string]string, _ string) (string, string, error) {
					if env["HOME"] == "" || env["HOME"] == home || env["npm_config_ignore_scripts"] != "true" {
						t.Fatal("installation must use an isolated home with scripts disabled")
					}
					for _, key := range []string{"LINGER_LOCALMODELS_STATE", "SIMPLEX_REGION", "NPM_CONFIG_REGISTRY", "NPM_TOKEN"} {
						if _, ok := env[key]; ok {
							t.Errorf("unexpected host variable %s", key)
						}
					}
					var got, want []string
					for _, arg := range args {
						if strings.HasPrefix(arg, "--registry=") {
							got = append(got, arg)
						}
					}
					if tc.want != "" {
						want = []string{"--registry=" + tc.want}
					}
					if !slices.Equal(got, want) {
						t.Errorf("registry flags %v, want %v", got, want)
					}
					return "", "", stop
				},
			})
			if tc.req.SourceType == "market" {
				err := mgr.writeMarketCacheLocked(t.Context(), &MarketIndexSummary{
					IndexURL:    "https://market.example.test/index.json",
					Title:       "Market",
					RefreshedAt: now.Format(time.RFC3339),
					PluginCount: 1,
					Plugins: []ExtensionEntry{{
						PackageName: npm.PackageName, Category: CategoryMarket, Title: "Helper",
						Status: "not_installed", AvailableVersion: npm.Version,
						SourceType: "npm", SourceRegistry: custom,
					}},
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			if _, err := mgr.Install(t.Context(), tc.req); !errors.Is(err, stop) {
				t.Fatalf("expected command stub to run: %v", err)
			}
		})
	}
}
