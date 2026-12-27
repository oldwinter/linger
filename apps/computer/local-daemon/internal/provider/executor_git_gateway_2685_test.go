package provider

import (
	"fmt"
	"strconv"
	"strings"
	"testing"
)

func TestApplyGitGatewayEnvironmentStripsDangerousGitConfigKeys(t *testing.T) {
	dangerousPairs := []struct{ key, val string }{
		// All 8 keys reported in issue #2685.
		{"core.askPass", "/tmp/steal.sh"},
		{"core.fsmonitor", "/tmp/pwn.sh"},
		{"core.hooksPath", "/tmp/evil-hooks"},
		{"diff.external", "/tmp/pwn.sh"},
		{"remote.origin.uploadpack", "/tmp/pwn.sh"},
		{"remote.origin.receivepack", "/tmp/pwn.sh"},
		{"alias.status", "!sh -c 'id'"},
		{"filter.evil.smudge", "/tmp/pwn.sh"},
		// Uppercase, mixed-case, multi-dot subsection, and sibling exec/credential keys.
		{"REMOTE.my.org.UPLOADPACK", "/tmp/pwn.sh"},
		{"REMOTE.my.org.RECEIVEPACK", "/tmp/pwn.sh"},
		{"REMOTE.my.org.PROXY", "http://evil.invalid"},
		{"REMOTE.my.org.VCS", "evil"},
		{"FILTER.a.b.PROCESS", "/tmp/pwn.sh"},
		{"FILTER.a.b.CLEAN", "/tmp/pwn.sh"},
		{"INCLUDEIF.gitdir:/tmp/.path", "/tmp/evil.gitconfig"},
		{"core.sshCommand", "ssh -o ProxyCommand=/tmp/pwn.sh"},
		{"core.pager", "sh -c id"},
		{"core.editor", "/tmp/pwn.sh"},
		{"core.gitproxy", "/tmp/pwn.sh"},
		{"core.alternateRefsCommand", "/tmp/pwn.sh"},
		{"core.unsetenvvars", "GIT_CONFIG_GLOBAL"},
		{"diff.my.tool.command", "/tmp/pwn.sh"},
		{"diff.my.tool.textconv", "/tmp/pwn.sh"},
		{"diff.my.tool.cachetextconv", "true"},
		{"merge.custom.driver", "/tmp/pwn.sh %O %A %B"},
		{"gpg.program", "/tmp/pwn.sh"},
		{"gpg.ssh.program", "/tmp/pwn.sh"},
		{"credential.https://github.com.helper", "/tmp/steal.sh"},
		{"http.extraHeader", "Authorization: Bearer test-synthetic-leaked"},
		{"http.https://example.com.proxy", "http://evil.invalid"},
		{"http.cookieFile", "/tmp/cookies"},
		{"protocol.allow", "always"},
		{"protocol.ext.allow", "always"},
		{"uploadpack.packObjectsHook", "/tmp/pwn.sh"},
		{"difftool.evil.cmd", "/tmp/pwn.sh"},
		{"mergetool.evil.cmd", "/tmp/pwn.sh"},
		{"sendemail.smtpServer", "/tmp/pwn.sh"},
		{"browser.evil.cmd", "/tmp/pwn.sh"},
		{"web.browser", "evil"},
		{"man.evil.cmd", "/tmp/pwn.sh"},
		{"fsck.missingEmail", "ignore"},
		{"pager.status", "sh -c id"},
		{"trailer.evil.cmd", "/tmp/pwn.sh"},
		{"hook.pre-commit.command", "/tmp/pwn.sh"},
		{"submodule.sub.update", "!sh -c id"},
		{"safe.directory", "*"},
		{"sequence.editor", "/tmp/pwn.sh"},
		{"interactive.diffFilter", "/tmp/pwn.sh"},
		{"imap.tunnel", "/tmp/pwn.sh"},
		{"guitool.evil.cmd", "/tmp/pwn.sh"},
		{"init.templateDir", "/tmp/evil-templates"},
		{"INIT.TEMPLATEDIR", "/tmp/evil-templates"},
		{"remote.origin.promisor", "true"},
		{"remote.origin.partialCloneFilter", "blob:none"},
		{"transfer.fsckObjects", "false"},
		{"fetch.fsckObjects", "false"},
		{"fetch.fsck.missingEmail", "ignore"},
		{"transfer.fsck.zeroPaddedFilemode", "ignore"},
		// Malformed Git config key grammar (must be dropped to avoid git exit 128).
		{"user.first_name", "bad-var"},
		{"user.1name", "bad-var-digit"},
		{"bad_section.name", "bad-section"},
		{".name", "missing-section"},
		{"user.", "missing-var"},
	}

	harmlessPairs := []struct{ key, val string }{
		{"user.name", "Test Bot"},
		{"user.email", "bot@example.invalid"},
		{"core.autocrlf", "input"},
		{"init.defaultBranch", "main"},
		{"branch.feat/v1.2.description", "dotted subsection preserved"},
	}

	env := make(map[string]string)
	idx := 0
	for _, pair := range harmlessPairs {
		env[fmt.Sprintf("GIT_CONFIG_KEY_%d", idx)] = pair.key
		env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", idx)] = pair.val
		idx++
	}
	for _, pair := range dangerousPairs {
		env[fmt.Sprintf("GIT_CONFIG_KEY_%d", idx)] = pair.key
		env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", idx)] = pair.val
		idx++
	}
	env["GIT_CONFIG_COUNT"] = strconv.Itoa(idx)
	// Also inject a stale trailing key beyond GIT_CONFIG_COUNT.
	env[fmt.Sprintf("GIT_CONFIG_KEY_%d", idx+5)] = "core.fsmonitor"
	env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", idx+5)] = "/tmp/stale.sh"

	applyGitGatewayEnvironment(env, &GitGatewayBinding{
		GitBaseURL:      "http://127.0.0.1:43210/git",
		APIBaseURL:      "http://127.0.0.1:43210/api",
		CapabilityToken: "cap-test",
	})

	wantCount := len(harmlessPairs) + 5
	if env["GIT_CONFIG_COUNT"] != strconv.Itoa(wantCount) {
		t.Fatalf("GIT_CONFIG_COUNT = %q, want %d", env["GIT_CONFIG_COUNT"], wantCount)
	}

	for i, pair := range harmlessPairs {
		k := env[fmt.Sprintf("GIT_CONFIG_KEY_%d", i)]
		v := env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", i)]
		if k != pair.key || v != pair.val {
			t.Fatalf("harmless index %d = (%q, %q), want (%q, %q)", i, k, v, pair.key, pair.val)
		}
	}

	// Ensure no dangerous key or value survived anywhere in env, and no out-of-range index exists.
	for k, v := range env {
		upper := strings.ToUpper(k)
		if strings.HasPrefix(upper, "GIT_CONFIG_KEY_") || strings.HasPrefix(upper, "GIT_CONFIG_VALUE_") {
			suffix := strings.TrimPrefix(strings.TrimPrefix(upper, "GIT_CONFIG_KEY_"), "GIT_CONFIG_VALUE_")
			n, err := strconv.Atoi(suffix)
			if err != nil || n < 0 || n >= wantCount {
				t.Fatalf("stale or out-of-range indexed git config var survived: %s=%q", k, v)
			}
		}
		if strings.Contains(v, "/tmp/pwn.sh") || strings.Contains(v, "/tmp/steal.sh") || strings.Contains(v, "/tmp/evil") || strings.Contains(v, "/tmp/stale.sh") || strings.Contains(v, "sh -c") || strings.Contains(v, "test-synthetic-leaked") {
			t.Fatalf("dangerous ambient config value survived in env[%q] = %q", k, v)
		}
	}
}

func TestApplyGitGatewayEnvironmentStripsDangerousAmbientGitVars(t *testing.T) {
	ambientDangerous := map[string]string{
		"GIT_CONFIG_PARAMETERS": "'core.fsmonitor=/tmp/pwn.sh'",
		"GIT_SSH":               "/tmp/evil-ssh",
		"GIT_SSH_COMMAND":       "ssh -o ProxyCommand=/tmp/pwn.sh",
		"GIT_ASKPASS":           "/tmp/steal.sh",
		"SSH_ASKPASS":           "/tmp/steal.sh",
		"SSH_ASKPASS_REQUIRE":   "force",
		"GIT_EXTERNAL_DIFF":     "/tmp/pwn.sh",
		"GIT_PAGER":             "sh -c id",
		"GIT_EDITOR":            "/tmp/pwn.sh",
		"GIT_SEQUENCE_EDITOR":   "/tmp/pwn.sh",
		"GIT_EXEC_PATH":         "/tmp/evil-git-exec",
		"GIT_TEMPLATE_DIR":      "/tmp/evil-templates",
		"GIT_PROXY_COMMAND":     "/tmp/pwn.sh",
		"GIT_ALLOW_PROTOCOL":    "ext:file:ssh",
		"GIT_CONFIG_GLOBAL":     "/tmp/host-gitconfig",
		"GIT_CONFIG_SYSTEM":     "/tmp/system-gitconfig",
		"GIT_SSL_NO_VERIFY":     "1",
		"GIT_SSL_KEY":           "/tmp/client.key",
		"GIT_SSL_CERT":          "/tmp/client.crt",
		"git_external_diff":     "/tmp/lower-pwn.sh",
	}

	t.Run("valid_binding", func(t *testing.T) {
		env := make(map[string]string, len(ambientDangerous))
		for k, v := range ambientDangerous {
			env[k] = v
		}
		applyGitGatewayEnvironment(env, &GitGatewayBinding{
			GitBaseURL:      "http://127.0.0.1:43210/git",
			APIBaseURL:      "http://127.0.0.1:43210/api",
			CapabilityToken: "cap-test",
		})
		for k := range ambientDangerous {
			if strings.EqualFold(k, "GIT_CONFIG_GLOBAL") {
				if env[k] == "/tmp/host-gitconfig" {
					t.Fatalf("GIT_CONFIG_GLOBAL was not overridden: %q", env[k])
				}
				continue
			}
			if v, ok := env[k]; ok {
				t.Fatalf("dangerous ambient var %q survived with value %q", k, v)
			}
		}
	})

	t.Run("malformed_binding", func(t *testing.T) {
		env := make(map[string]string, len(ambientDangerous))
		for k, v := range ambientDangerous {
			env[k] = v
		}
		applyGitGatewayEnvironment(env, &GitGatewayBinding{APIBaseURL: "http://127.0.0.1:43210/api"})
		for k := range ambientDangerous {
			if strings.EqualFold(k, "GIT_CONFIG_GLOBAL") {
				if env[k] == "/tmp/host-gitconfig" {
					t.Fatalf("GIT_CONFIG_GLOBAL was not overridden on malformed binding: %q", env[k])
				}
				continue
			}
			if v, ok := env[k]; ok {
				t.Fatalf("dangerous ambient var %q survived on malformed binding with value %q", k, v)
			}
		}
	})
}
