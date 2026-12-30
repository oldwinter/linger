package permission

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

var propProtectedSegmentsList = []string{
	".git", ".github", ".agents", ".claude", ".codex", ".gemini", ".cursor",
	".pi", ".teamhub", ".ssh", ".gnupg", ".husky", ".vscode", ".env", ".envrc",
	".mcp.json", ".npmrc", ".gitconfig", ".gitmodules", ".bashrc", ".bash_profile",
	".bash_login", ".bash_logout", ".profile", ".zshrc", ".zshenv", ".zprofile",
	".zlogin", ".zlogout", ".cshrc", ".tcshrc", ".kshrc",
}

func propRandomizeCase(t *rapid.T, s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' && rapid.Bool().Draw(t, "up") {
			c = c - 'a' + 'A'
		}
		b.WriteByte(c)
	}
	return b.String()
}

func propGenProtectedSegment(t *rapid.T) string {
	var base string
	if rapid.Bool().Draw(t, "isEnvSuffix") {
		suffix := rapid.StringMatching(`^[a-z0-9_-]{1,8}$`).Draw(t, "envSuffix")
		base = ".env." + suffix
	} else {
		base = rapid.SampledFrom(propProtectedSegmentsList).Draw(t, "protBase")
	}
	cased := propRandomizeCase(t, base)
	ntfsTrail := rapid.SampledFrom([]string{"", ".", "..", " ", " . ", ". ."}).Draw(t, "ntfsTrail")
	return cased + ntfsTrail
}

func propGenSafeSegment(t *rapid.T) string {
	seg := rapid.StringMatching(`^[a-z][a-z0-9_-]{1,8}$`).Draw(t, "safeSeg")
	if strings.EqualFold(seg, "agent") {
		return "src"
	}
	return seg
}

func propGenOrdinaryRelPath(t *rapid.T) string {
	n := rapid.IntRange(1, 3).Draw(t, "ordDepth")
	parts := make([]string, 0, n)
	for range n {
		parts = append(parts, propGenSafeSegment(t))
	}
	return strings.Join(parts, "/")
}

// TestPropertyProtectedWorkspacePathMatching verifies commit 780b7adf7
// (protected-workspace-path-matching).
func TestPropertyProtectedWorkspacePathMatching(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// 1. Protected segment variants with case, NTFS trailing dots/spaces, separators, whitespace, and '..' traversal.
		protSeg := propGenProtectedSegment(t)
		if !IsProtectedWorkspaceSegment(protSeg) {
			t.Fatalf("IsProtectedWorkspaceSegment(%q) = false, want true", protSeg)
		}

		sep := rapid.SampledFrom([]string{"/", `\`, "//"}).Draw(t, "sep")
		wsPad := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "wsPad")
		variant := rapid.IntRange(0, 4).Draw(t, "pathVariant")
		var protPath string
		switch variant {
		case 0:
			protPath = wsPad + protSeg + wsPad
		case 1:
			protPath = wsPad + propGenSafeSegment(t) + sep + protSeg + sep + propGenSafeSegment(t) + wsPad
		case 2:
			// Traversal through protected directory that lexical clean would collapse.
			protPath = protSeg + sep + ".." + sep + propGenSafeSegment(t)
		case 3:
			// Top-level protected root dir "agent" with case/NTFS suffix.
			agentSeg := propRandomizeCase(t, "agent") + rapid.SampledFrom([]string{"", ".", " ", ". "}).Draw(t, "agentTrail")
			protPath = agentSeg + sep + propGenSafeSegment(t)
		case 4:
			// NUL byte injection must always be treated as protected.
			protPath = propGenSafeSegment(t) + "\x00" + propGenSafeSegment(t)
		}
		if !IsProtectedWorkspacePath(protPath) {
			t.Fatalf("IsProtectedWorkspacePath(%q) = false, want true (variant=%d)", protPath, variant)
		}

		// 2. Ordinary non-dotfile paths not rooted at agent must never match.
		ord := propGenOrdinaryRelPath(t)
		if IsProtectedWorkspacePath(ord) {
			t.Fatalf("IsProtectedWorkspacePath(%q) = true, want false", ord)
		}
		// Nested "agent" directory not at root is ordinary.
		nestedAgent := propGenSafeSegment(t) + "/agent/" + propGenSafeSegment(t)
		if IsProtectedWorkspacePath(nestedAgent) {
			t.Fatalf("IsProtectedWorkspacePath(%q) = true, want false", nestedAgent)
		}
	})
}

// TestPropertyReadOnlySweepProtectedPathDenial verifies commit 780b7adf7
// (read-only-sweep-protected-path-denial).
func TestPropertyReadOnlySweepProtectedPathDenial(t *testing.T) {
	t.Parallel()

	fileTools := []string{
		"Read", "Grep", "Glob", "LS", "ListDir", "ReadFile", "Find", "Search", "View",
		"read", "grep", "glob", "ls", "read_file", "list_dir", "find_by_name", "grep_search",
		"view_file", "view_file_outline", "view_code_item",
	}
	pathKeys := []string{
		"file_path", "filepath", "path", "target_file", "target_path",
		"directory", "dir", "directory_path", "search_path", "search_dir",
		"absolute_path", "root", "cwd", "file", "files", "paths",
	}
	workspaces := []struct {
		name string
		path string
	}{
		{name: "ExistingRoot", path: t.TempDir()},
		{name: "MissingRoot", path: filepath.Join(t.TempDir(), "nonexistent-sweep-ws")},
	}

	for _, ws := range workspaces {
		t.Run(ws.name, func(t *testing.T) {
			t.Parallel()
			workspace := ws.path

			rapid.Check(t, func(t *rapid.T) {
				tool := rapid.SampledFrom(fileTools).Draw(t, "fileTool")
				isGlob := strings.EqualFold(tool, "glob") || strings.EqualFold(tool, "find_by_name")

				var key string
				if isGlob && rapid.Bool().Draw(t, "usePatternKey") {
					key = rapid.SampledFrom([]string{"pattern", "glob", "PATTERN", "Glob"}).Draw(t, "globKey")
				} else {
					key = propRandomizeCase(t, rapid.SampledFrom(pathKeys).Draw(t, "pathKey"))
				}

				var protTarget string
				if rapid.Bool().Draw(t, "absTarget") {
					protTarget = filepath.Join(workspace, propGenProtectedSegment(t), propGenSafeSegment(t))
				} else if rapid.Bool().Draw(t, "agentTarget") {
					protTarget = filepath.Join(workspace, "agent", "package.json")
				} else {
					protTarget = propGenProtectedSegment(t) + "/" + propGenSafeSegment(t)
				}

				// Wrap inside arbitrarily nested objects/arrays.
				var leafVal any = protTarget
				if rapid.Bool().Draw(t, "wrapInArray") {
					leafVal = []any{propGenOrdinaryRelPath(t), protTarget}
				}
				node := map[string]any{key: leafVal}
				depth := rapid.IntRange(0, 3).Draw(t, "nestDepth")
				for i := range depth {
					if rapid.Bool().Draw(t, fmt.Sprintf("arrWrap%d", i)) {
						node = map[string]any{"items": []any{map[string]any{"benign": "ok"}, node}}
					} else {
						node = map[string]any{"nested": node}
					}
				}

				raw, err := json.Marshal(node)
				if err != nil {
					t.Fatalf("marshal input: %v", err)
				}
				verdict := EvaluateReadOnlySweep(Request{
					Action: Action{Tool: tool, Input: string(raw)},
				}, workspace)

				if verdict.Decision != Deny {
					t.Fatalf("EvaluateReadOnlySweep(tool=%q, input=%s) = %+v, want Deny", tool, raw, verdict)
				}
				if !strings.HasPrefix(verdict.Message, ReadOnlySweepBlockedPrefix) {
					t.Fatalf("Deny message %q missing prefix %q", verdict.Message, ReadOnlySweepBlockedPrefix)
				}

				// Clean ordinary workspace path in same tool must be allowed.
				cleanInput, _ := json.Marshal(map[string]any{"file_path": filepath.Join(workspace, propGenOrdinaryRelPath(t))})
				allowVerdict := EvaluateReadOnlySweep(Request{
					Action: Action{Tool: tool, Input: string(cleanInput)},
				}, workspace)
				if allowVerdict.Decision != Allow {
					t.Fatalf("EvaluateReadOnlySweep(tool=%q, clean=%s) = %+v, want Allow", tool, cleanInput, allowVerdict)
				}
			})
		})
	}
}

// TestPropertyCodexPatchProtectedPathGuard verifies commit 780b7adf7
// (codex-patch-protected-path-guard).
func TestPropertyCodexPatchProtectedPathGuard(t *testing.T) {
	t.Parallel()

	workspace := t.TempDir()

	rapid.Check(t, func(t *rapid.T) {
		header := rapid.SampledFrom(patchHeaders).Draw(t, "patchHeader")
		badKind := rapid.IntRange(0, 3).Draw(t, "badKind")

		var badPath string
		switch badKind {
		case 0:
			// Protected segment (case/NTFS/.env.*)
			badPath = propGenProtectedSegment(t) + "/" + propGenSafeSegment(t)
		case 1:
			// Root agent directory
			badPath = propRandomizeCase(t, "agent") + "/" + propGenSafeSegment(t)
		case 2:
			// Escape workspace via ..
			badPath = "../" + propGenSafeSegment(t)
		case 3:
			// Absolute path outside workspace
			badPath = "/tmp/outside-" + propGenSafeSegment(t) + "/file.txt"
		}

		goodPath := propGenOrdinaryRelPath(t) + ".txt"
		badPatch := strings.Join([]string{
			"*** Begin Patch",
			"*** Update File: " + goodPath,
			"@@",
			"-a",
			"+b",
			header + badPath,
			"*** End Patch",
		}, "\n")

		if CodexPatchAllowed(badPatch, workspace, workspace) {
			t.Fatalf("CodexPatchAllowed allowed forbidden path %q under header %q", badPath, header)
		}

		goodPatch := strings.Join([]string{
			"*** Begin Patch",
			header + goodPath,
			"*** End Patch",
		}, "\n")
		if !CodexPatchAllowed(goodPatch, workspace, workspace) {
			t.Fatalf("CodexPatchAllowed rejected clean ordinary patch for %q", goodPath)
		}
	})
}

// TestPropertyShellWriteConsumptionAndProtectedPathGuard verifies commit 780b7adf7
// (shell-write-consumption-and-protected-path-guard).
func TestPropertyShellWriteConsumptionAndProtectedPathGuard(t *testing.T) {
	t.Parallel()

	workspace := t.TempDir()
	allowedCmds := []TeamHubCommand{
		{Path: []string{"message", "read"}},
		{Path: []string{"message", "send"}, Confirm: false},
		{Path: []string{"docs", "file", "put"}, Confirm: true},
	}

	t.Run("ProtectedAndEscapingWriteTargetsNeverAllowed", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			badKind := rapid.IntRange(0, 4).Draw(t, "badTargetKind")
			var target string
			switch badKind {
			case 0:
				target = propGenProtectedSegment(t) + "/x.txt"
			case 1:
				target = "agent/x.txt"
			case 2:
				target = "../escape.txt"
			case 3:
				target = "."
			case 4:
				target = "/tmp/outside-linger-test.txt"
			}

			// Quote target cleanly with single quotes (no single quotes in target).
			quoted := "'" + target + "'"
			form := rapid.IntRange(0, 4).Draw(t, "writeForm")
			var cmd string
			switch form {
			case 0:
				// Redirect from allowed teamhub command
				cmd = "teamhub message read > " + quoted
			case 1:
				// mkdir into forbidden path followed by teamhub consuming a child
				cmd = "mkdir -p " + quoted + " && teamhub message send --file " + quoted
			case 2:
				// tee piped from allowed teamhub command
				cmd = "teamhub message read | tee " + quoted
			case 3:
				// teamhub output flag variants
				flag := rapid.SampledFrom([]string{"-o", "--output", "--output-file", "--json-output"}).Draw(t, "outFlag")
				cmd = "teamhub message read " + flag + " " + quoted
			case 4:
				// local write then consumed by teamhub
				cmd = "echo hi > " + quoted + " && teamhub message send --file " + quoted
			}

			if decision, _ := Shell(cmd, workspace, workspace, allowedCmds); decision == ShellAllow {
				t.Fatalf("Shell(%q) returned ShellAllow for forbidden target %q", cmd, target)
			}
		})
	})

	t.Run("LocalWriteConsumptionAndMkdirAncestorRules", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			dir := propGenSafeSegment(t)
			otherDir := dir + "other"
			file := dir + "/" + propGenSafeSegment(t) + ".txt"
			otherFile := dir + "/" + propGenSafeSegment(t) + "2.txt"

			// Unconsumed local write (even alongside an unrelated teamhub step) must NOT be ShellAllow.
			unconsumed := fmt.Sprintf("echo hi > %s && teamhub message read", file)
			if dec, _ := Shell(unconsumed, workspace, workspace, allowedCmds); dec == ShellAllow {
				t.Fatalf("unconsumed local write unexpectedly allowed: %q", unconsumed)
			}

			// Consumed local write with ancestor mkdir IS ShellAllow.
			consumed := fmt.Sprintf("mkdir -p %s && echo hi > %s && teamhub message send --file %s", dir, file, file)
			if dec, _ := Shell(consumed, workspace, workspace, allowedCmds); dec != ShellAllow {
				t.Fatalf("consumed local write + ancestor mkdir rejected (dec=%d): %q", dec, consumed)
			}

			// Unrelated mkdir (not an ancestor of any teamhub-used path) must NOT be ShellAllow.
			unusedMkdir := fmt.Sprintf("mkdir -p %s && echo hi > %s && teamhub message send --file %s", otherDir, file, file)
			if dec, _ := Shell(unusedMkdir, workspace, workspace, allowedCmds); dec == ShellAllow {
				t.Fatalf("unused mkdir unexpectedly allowed: %q", unusedMkdir)
			}

			// Mixing an unconsumed write with a Confirm teamhub command yields ShellRunAlone.
			mixedConfirm := fmt.Sprintf("echo hi > %s && teamhub docs file put %s", otherFile, file)
			dec, confirmName := Shell(mixedConfirm, workspace, workspace, allowedCmds)
			if dec != ShellRunAlone || confirmName != "teamhub docs file put" {
				t.Fatalf("mixed confirm command %q: got (%d, %q), want (ShellRunAlone, %q)",
					mixedConfirm, dec, confirmName, "teamhub docs file put")
			}

			// Direct pipe from allowed teamhub step into tee IS ShellAllow.
			pipedTee := fmt.Sprintf("mkdir -p %s && teamhub message read | tee %s", dir, file)
			if dec, _ := Shell(pipedTee, workspace, workspace, allowedCmds); dec != ShellAllow {
				t.Fatalf("teamhub piped to tee rejected (dec=%d): %q", dec, pipedTee)
			}
		})
	})
}

// TestPropertyDaemonTeamHubHCMutatingDelegation verifies commit f2202d0d6
// (daemon-teamhub-hc-mutating-delegation).
func TestPropertyDaemonTeamHubHCMutatingDelegation(t *testing.T) {
	t.Parallel()

	mutatingSubs := []string{"run", "send", "keys", "interrupt", "kill", "rm", "exec", "file-edit", "file-write"}
	readOnlySubs := []string{"ls", "status", "get", "read", "events", "templates", "file-read"}

	t.Run("IsMutatingTeamHubHerdrCorePath", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			pathLen := rapid.IntRange(0, 5).Draw(t, "pathLen")
			p := make([]string, 0, pathLen)
			for i := range pathLen {
				var tok string
				switch i {
				case 0:
					tok = rapid.SampledFrom([]string{"computer", "message", "docs", "COMPUTER"}).Draw(t, "p0")
				case 1:
					tok = rapid.SampledFrom([]string{"hc", "tools", "HC"}).Draw(t, "p1")
				case 2:
					tok = rapid.SampledFrom(slices.Concat(mutatingSubs, readOnlySubs)).Draw(t, "p2")
				default:
					tok = propGenSafeSegment(t)
				}
				p = append(p, tok)
			}
			want := len(p) >= 3 && p[0] == "computer" && p[1] == "hc" && slices.Contains(mutatingSubs, p[2])
			if got := isMutatingTeamHubHerdrCorePath(p); got != want {
				t.Fatalf("isMutatingTeamHubHerdrCorePath(%q) = %v, want %v", p, got, want)
			}
		})
	})

	t.Run("ParsedAndUnparseableTeamHubHCCommands", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			sub := rapid.SampledFrom(mutatingSubs).Draw(t, "mutSub")
			unparseable := rapid.Bool().Draw(t, "unparseable")

			var bin string
			if unparseable {
				bin = rapid.SampledFrom([]string{
					"teamhub", "teamhub.exe", "teamhub.EXE",
					"/usr/local/bin/teamhub", "/usr/local/bin/teamhub.exe",
					"'teamhub'", `"teamhub"`, "'teamhub.exe'", `"teamhub.exe"`,
				}).Draw(t, "binUnp")
			} else {
				bin = rapid.SampledFrom([]string{
					"teamhub", "teamhub.exe", "teamhub.EXE",
					"/usr/local/bin/teamhub", "'teamhub'", `"teamhub"`,
				}).Draw(t, "binParsed")
			}

			var flags []string
			if rapid.Bool().Draw(t, "addJSON") {
				flags = append(flags, "--json")
			}
			if rapid.Bool().Draw(t, "addOpID") {
				if rapid.Bool().Draw(t, "opEq") {
					flags = append(flags, "--operation-id=op123")
				} else {
					flags = append(flags, "--operation-id", "op123")
				}
			}

			// Build required operands per subcommand.
			var tail string
			switch sub {
			case "run":
				tail = "--line 'echo ok'"
			case "exec":
				tail = "--line 'id'"
			case "send":
				tail = "t7 --text 'hello'"
			case "keys":
				tail = "t7 --key Enter --key Down"
			case "interrupt", "kill", "rm":
				tail = "t7"
			case "file-write":
				tail = "/tmp/a.txt --content 'x'"
			case "file-edit":
				tail = "/tmp/a.txt --old 'a' --new 'b'"
			}
			if unparseable {
				tail += ` && echo "$HOME"`
			}

			parts := append([]string{bin}, flags...)
			parts = append(parts, "computer", "hc", sub, tail)
			cmd := strings.Join(parts, " ")

			delegations, unread := HerdrCoreDelegations(cmd)
			if unparseable {
				if !unread {
					t.Fatalf("unparseable mutating command %q: expected unread=true, got delegations=%+v unread=false", cmd, delegations)
				}
			} else {
				if len(delegations) < 1 || unread {
					t.Fatalf("parsed mutating command %q: got delegations=%+v unread=%v, want len>=1 and unread=false", cmd, delegations, unread)
				}
			}

			// Read-only subcommand must produce neither mutating delegation nor unread=true.
			roSub := rapid.SampledFrom(readOnlySubs).Draw(t, "roSub")
			roParts := append([]string{bin}, flags...)
			roParts = append(roParts, "computer", "hc", roSub)
			if unparseable {
				roParts = append(roParts, `> ~/out.txt`)
			}
			roCmd := strings.Join(roParts, " ")
			roDel, roUnread := HerdrCoreDelegations(roCmd)
			if len(roDel) != 0 || roUnread {
				t.Fatalf("read-only command %q unexpectedly flagged: delegations=%+v unread=%v", roCmd, roDel, roUnread)
			}
		})
	})

	t.Run("UnparseableTeamHubExeDetected", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			sub := rapid.SampledFrom(mutatingSubs).Draw(t, "sub")
			bin := rapid.SampledFrom([]string{"teamhub.exe", "teamhub.EXE", "TeamHub.Exe", "'teamhub.exe'", `"teamhub.exe"`}).Draw(t, "bin")
			cmd := fmt.Sprintf(`%s computer hc %s --line "$HOME"`, bin, sub)
			delegations, unread := HerdrCoreDelegations(cmd)
			if len(delegations) == 0 && !unread {
				t.Fatalf("unparseable teamhub.exe command %q bypassed HerdrCoreDelegations", cmd)
			}
		})
	})
}

// TestPropertyDaemonTeamHubHCManifestAndShellAllowlistExclusion verifies commit f2202d0d6
// (daemon-teamhub-hc-manifest-allowlist-exclusion and daemon-teamhub-hc-shell-allowlist-exclusion).
func TestPropertyDaemonTeamHubHCManifestAndShellAllowlistExclusion(t *testing.T) {
	t.Parallel()

	mutatingSubs := []string{"run", "send", "keys", "interrupt", "kill", "rm", "exec", "file-edit", "file-write"}
	baseDir := t.TempDir()

	t.Run("ManifestAllowlistExcludesMutatingComputerHC", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			dir, err := os.MkdirTemp(baseDir, "manifest-*")
			if err != nil {
				t.Fatalf("MkdirTemp: %v", err)
			}
			defer func() { _ = os.RemoveAll(dir) }()

			type entry struct {
				Command  []string `json:"command"`
				Approval string   `json:"approval"`
			}
			count := rapid.IntRange(1, 14).Draw(t, "entryCount")
			entries := make([]entry, 0, count)
			expectedSafe := 0
			for range count {
				approval := rapid.SampledFrom([]string{"allow", "confirm", "judge"}).Draw(t, "approval")
				var cmdPath []string
				switch rapid.IntRange(0, 2).Draw(t, "cmdKind") {
				case 0:
					// Mutating computer hc subcommand
					cmdPath = []string{"computer", "hc", rapid.SampledFrom(mutatingSubs).Draw(t, "mutSub")}
				case 1:
					// Read-only computer hc subcommand
					cmdPath = []string{"computer", "hc", rapid.SampledFrom([]string{"ls", "status", "read"}).Draw(t, "roSub")}
				default:
					cmdPath = []string{
						rapid.SampledFrom([]string{"message", "docs", "task"}).Draw(t, "grp"),
						rapid.SampledFrom([]string{"read", "list", "send"}).Draw(t, "act"),
					}
				}
				entries = append(entries, entry{Command: cmdPath, Approval: approval})
				if (approval == "allow" || approval == "confirm") && !isMutatingTeamHubHerdrCorePath(cmdPath) {
					expectedSafe++
				}
			}

			raw, err := json.Marshal(map[string]any{
				"schema_version": 2,
				"commands":       entries,
			})
			if err != nil {
				t.Fatalf("marshal manifest: %v", err)
			}
			if err := os.WriteFile(filepath.Join(dir, TeamHubCommandManifestFile), raw, 0o600); err != nil {
				t.Fatalf("write manifest: %v", err)
			}

			allowed, err := TeamHubAllowedCommands(dir)
			if err != nil {
				t.Fatalf("TeamHubAllowedCommands failed: %v", err)
			}
			if len(allowed) != expectedSafe {
				t.Fatalf("got %d allowed commands, want %d", len(allowed), expectedSafe)
			}
			for _, cmd := range allowed {
				if isMutatingTeamHubHerdrCorePath(cmd.Path) {
					t.Fatalf("TeamHubAllowedCommands admitted mutating computer hc path %v", cmd.Path)
				}
			}
		})
	})

	t.Run("ShellTeamHubCommandNeverAllowsMutatingComputerHC", func(t *testing.T) {
		workspace := t.TempDir()
		rapid.Check(t, func(t *rapid.T) {
			sub := rapid.SampledFrom(mutatingSubs).Draw(t, "mutSub")
			confirm := rapid.Bool().Draw(t, "confirm")
			// Poison allowlist with explicit mutating computer hc entries and shorter prefixes.
			poisoned := []TeamHubCommand{
				{Path: []string{"computer", "hc"}, Confirm: confirm},
				{Path: []string{"computer", "hc", sub}, Confirm: confirm},
				{Path: []string{"computer", "hc", "ls"}},
			}
			bin := rapid.SampledFrom([]string{"teamhub", "teamhub.exe"}).Draw(t, "bin")
			words := []string{bin, "computer", "hc", sub, "t7"}
			if matched := teamhubCommand(words, poisoned); matched != nil {
				t.Fatalf("teamhubCommand(%q) returned %+v, want nil", words, matched)
			}
			cmdStr := strings.Join(words, " ")
			if dec, _ := Shell(cmdStr, workspace, workspace, poisoned); dec == ShellAllow {
				t.Fatalf("Shell(%q) returned ShellAllow with poisoned allowlist", cmdStr)
			}
		})
	})
}

// TestPropertyHerdrCoreGlobalFlagAndDoubleDashNonBypass verifies commit 2a2764530
// (permission-herdrcore-global-flag-and-double-dash-non-bypass).
func TestPropertyHerdrCoreGlobalFlagAndDoubleDashNonBypass(t *testing.T) {
	t.Parallel()

	genGlobalFlags := func(t *rapid.T, label string) []string {
		n := rapid.IntRange(0, 4).Draw(t, label+"Count")
		var flags []string
		for range n {
			val := rapid.StringMatching(`^[a-z0-9]{1,8}$`).Draw(t, label+"Val")
			switch rapid.IntRange(0, 7).Draw(t, label+"Kind") {
			case 0:
				flags = append(flags, "--json")
			case 1:
				flags = append(flags, "--session", val)
			case 2:
				flags = append(flags, "--socket", "/tmp/"+val+".sock")
			case 3:
				flags = append(flags, "--session="+val)
			case 4:
				flags = append(flags, "--socket=/tmp/"+val+".sock")
			case 5:
				flags = append(flags, "-"+strings.Repeat("j", rapid.IntRange(1, 3).Draw(t, "jRep")))
			case 6:
				flags = append(flags, "-"+strings.Repeat("j", rapid.IntRange(0, 2).Draw(t, "jsRep"))+"s", val)
			case 7:
				flags = append(flags, "-"+strings.Repeat("j", rapid.IntRange(0, 2).Draw(t, "jsAttRep"))+"s"+val)
			}
		}
		return flags
	}

	rapid.Check(t, func(t *rapid.T) {
		// 1. stripHerdrCoreGlobalFlags strips all leading global flags and stops at the first non-global token.
		leadFlags := genGlobalFlags(t, "lead")
		tail := []string{rapid.SampledFrom([]string{"run", "send", "file", "doc", "machine", "server", "ls", "--unknown"}).Draw(t, "tail0"), "arg1"}
		stripped := stripHerdrCoreGlobalFlags(slices.Concat(leadFlags, tail))
		if !slices.Equal(stripped, tail) {
			t.Fatalf("stripHerdrCoreGlobalFlags(%q) = %q, want %q", slices.Concat(leadFlags, tail), stripped, tail)
		}

		// 2. Mutating subcommands (single-verb and group+verb) produce identical Delegation regardless of global flags.
		midFlags := genGlobalFlags(t, "mid")
		useDoubleDash := rapid.Bool().Draw(t, "doubleDash")

		var baseArgs, flaggedArgs []string
		kind := rapid.IntRange(0, 7).Draw(t, "cmdKind")
		switch kind {
		case 0:
			// doc set
			if useDoubleDash {
				baseArgs = []string{"doc", "set", "--", "readme.md"}
			} else {
				baseArgs = []string{"doc", "set", "readme.md"}
			}
			flaggedArgs = slices.Concat(leadFlags, []string{"doc"}, midFlags, baseArgs[1:])
		case 1:
			// file write
			if useDoubleDash {
				baseArgs = []string{"file", "write", "--on", "vps", "--", "/srv/app.txt"}
			} else {
				baseArgs = []string{"file", "write", "--on", "vps", "/srv/app.txt"}
			}
			flaggedArgs = slices.Concat(leadFlags, []string{"file"}, midFlags, baseArgs[1:])
		case 2:
			// file edit
			if useDoubleDash {
				baseArgs = []string{"file", "edit", "--on", "vps", "--old", "a", "--new", "b", "--", "/srv/app.txt"}
			} else {
				baseArgs = []string{"file", "edit", "--on", "vps", "/srv/app.txt", "--old", "a", "--new", "b"}
			}
			flaggedArgs = slices.Concat(leadFlags, []string{"file"}, midFlags, baseArgs[1:])
		case 3:
			// machine add/rm/rename/login/update
			act := rapid.SampledFrom([]string{"add", "rm", "rename", "login", "update"}).Draw(t, "mAct")
			if useDoubleDash {
				baseArgs = []string{"machine", act, "--", "prod"}
			} else {
				baseArgs = []string{"machine", act, "prod"}
			}
			flaggedArgs = slices.Concat(leadFlags, []string{"machine"}, midFlags, baseArgs[1:])
		case 4:
			// server start/stop/restart
			act := rapid.SampledFrom([]string{"start", "stop", "restart"}).Draw(t, "sAct")
			baseArgs = []string{"server", act}
			flaggedArgs = slices.Concat(leadFlags, []string{"server"}, midFlags, baseArgs[1:])
		case 5:
			// send with optional --
			if useDoubleDash {
				baseArgs = []string{"send", "--", "t7", "hello"}
			} else {
				baseArgs = []string{"send", "t7", "hello"}
			}
			flaggedArgs = slices.Concat(leadFlags, baseArgs)
		case 6:
			// run with optional --
			if useDoubleDash {
				baseArgs = []string{"run", "--", "echo", "hi"}
			} else {
				baseArgs = []string{"run", "echo", "hi"}
			}
			flaggedArgs = slices.Concat(leadFlags, baseArgs)
		case 7:
			// exec with optional --
			if useDoubleDash {
				baseArgs = []string{"exec", "--on", "vps", "--", "id"}
			} else {
				baseArgs = []string{"exec", "--on", "vps", "id"}
			}
			flaggedArgs = slices.Concat(leadFlags, baseArgs)
		}

		wantDel, wantOK := herdrCoreDelegation(baseArgs)
		if !wantOK {
			t.Fatalf("base mutating command %q failed to produce delegation", baseArgs)
		}
		gotDel, gotOK := herdrCoreDelegation(flaggedArgs)
		if !gotOK || !reflect.DeepEqual(gotDel, wantDel) {
			t.Fatalf("herdrCoreDelegation(%q) = (%+v, %v), want (%+v, true)", flaggedArgs, gotDel, gotOK, wantDel)
		}

		// Render as shell string (optionally quoting the binary/subcommand) and check herdrCoreMutatingPattern.
		bin := rapid.SampledFrom([]string{"hc", "herdr-core", "'hc'", `"hc"`}).Draw(t, "hcBin")
		rendered := bin + " " + strings.Join(flaggedArgs, " ")
		if !herdrCoreMutatingPattern.MatchString(rendered) {
			t.Fatalf("herdrCoreMutatingPattern failed to match %q", rendered)
		}

		// 3. Read-only subcommands with arbitrary global flags never match herdrCoreMutatingPattern or produce a delegation.
		roSub := rapid.SampledFrom([][]string{
			{"ls"}, {"get", "t7"}, {"read", "t7"}, {"server", "status"}, {"machine", "ls"}, {"file", "read", "/tmp/a"},
		}).Draw(t, "roSub")
		roArgs := slices.Concat(leadFlags, roSub)
		if del, ok := herdrCoreDelegation(roArgs); ok {
			t.Fatalf("read-only %q produced unexpected delegation %+v", roArgs, del)
		}
		roRendered := bin + " " + strings.Join(roArgs, " ")
		if herdrCoreMutatingPattern.MatchString(roRendered) {
			t.Fatalf("herdrCoreMutatingPattern falsely matched read-only %q", roRendered)
		}
	})
}

// TestPropertyHerdrDelegationWhitespaceAndNonDelegatingRedirects verifies commits
// c48ba09c9 (permission-herdr-delegation-whitespace-and-quoting) and
// 08d4b105a (permission-herdr-non-delegating-redirect-no-false-unread).
func TestPropertyHerdrDelegationWhitespaceAndNonDelegatingRedirects(t *testing.T) {
	t.Parallel()

	genShellWS := func(t *rapid.T, label string) string {
		n := rapid.IntRange(1, 4).Draw(t, label+"Len")
		var b strings.Builder
		for range n {
			b.WriteString(rapid.SampledFrom([]string{" ", "\t", "\\\n"}).Draw(t, label+"Unit"))
		}
		return b.String()
	}

	maybeQuote := func(t *rapid.T, word string) string {
		switch rapid.IntRange(0, 2).Draw(t, "qKind") {
		case 1:
			return "'" + word + "'"
		case 2:
			return `"` + word + `"`
		default:
			return word
		}
	}

	t.Run("UnparseableDelegatingSubcommandsDetectedAcrossWhitespaceAndQuotes", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			pair := rapid.SampledFrom([][2]string{
				{"pane", "run"},
				{"pane", "send-text"},
				{"pane", "send-keys"},
				{"agent", "send-keys"},
				{"agent", "prompt"},
				{"agent", "start"},
			}).Draw(t, "delegPair")

			ws1 := genShellWS(t, "ws1")
			ws2 := genShellWS(t, "ws2")
			unparseableTail := rapid.SampledFrom([]string{`"$HOME"`, `$(id)`, `> ~/out.txt`}).Draw(t, "unpTail")
			cmd := "herdr" + ws1 + maybeQuote(t, pair[0]) + ws2 + maybeQuote(t, pair[1]) + " p1 " + unparseableTail

			// Ensure parseShell indeed treats this command as unparseable.
			if _, ok := parseShell(cmd); ok {
				t.Fatalf("expected %q to be unparseable by parseShell", cmd)
			}
			_, unread := HerdrDelegations(cmd)
			if !unread {
				t.Fatalf("HerdrDelegations(%q) returned unread=false, want true", cmd)
			}
		})
	})

	t.Run("UnparseableNonDelegatingReadOnlyCommandsNeverFalseUnread", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			roPair := rapid.SampledFrom([]string{
				"status",
				"pane list",
				"pane get p1",
				"pane read p1",
				"agent list",
				"agent get a1",
				"workspace list",
				"tab list",
			}).Draw(t, "roHerdr")
			unparseableRedir := rapid.SampledFrom([]string{
				"> ~/status.txt",
				"2> >(cat)",
				`> "$HOME/out.log"`,
			}).Draw(t, "unpRedir")
			cmd := "herdr " + roPair + " " + unparseableRedir

			if _, ok := parseShell(cmd); ok {
				t.Fatalf("expected %q to be unparseable by parseShell", cmd)
			}
			delegations, unread := HerdrDelegations(cmd)
			wantUnread := herdrWord.MatchString(cmd) && herdrDelegatingWord.MatchString(cmd)
			if delegations != nil || unread != wantUnread || unread {
				t.Fatalf("HerdrDelegations(%q) = (%+v, %v), want (nil, false)", cmd, delegations, unread)
			}
		})
	})
}

// TestPropertyScriptEvidenceQuotedFieldSplitting verifies commit a7b2761ca
// (permission-script-evidence-quoted-field-splitting).
func TestPropertyScriptEvidenceQuotedFieldSplitting(t *testing.T) {
	t.Parallel()

	workspace := t.TempDir()

	t.Run("SplitCommandFieldsQuotedAndUnclosed", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			// Unclosed single or double quote must always return (nil, false) and ScriptEvidence == nil.
			quoteChar := rapid.SampledFrom([]string{"'", `"`}).Draw(t, "unclosedQuote")
			body := rapid.StringMatching(`^[a-zA-Z0-9 _./-]{0,16}$`).Draw(t, "unclosedBody")
			unclosed := "python3 " + quoteChar + body
			if fields, ok := splitCommandFields(unclosed); ok || fields != nil {
				t.Fatalf("splitCommandFields(%q) = (%q, %v), want (nil, false)", unclosed, fields, ok)
			}
			if ev := ScriptEvidence(unclosed, workspace); ev != nil {
				t.Fatalf("ScriptEvidence(%q) = %+v, want nil", unclosed, ev)
			}

			// Balanced single- or double-quoted token with spaces (and \" inside double quotes) stays a single field.
			part1 := rapid.StringMatching(`^[a-zA-Z0-9_-]{1,8}$`).Draw(t, "p1")
			part2 := rapid.StringMatching(`^[a-zA-Z0-9_-]{1,8}$`).Draw(t, "p2")
			if rapid.Bool().Draw(t, "doubleQuote") {
				withEsc := rapid.Bool().Draw(t, "withEscQuote")
				rawToken := part1 + " " + part2
				wantToken := rawToken
				if withEsc {
					rawToken = part1 + `\"` + " " + part2
					wantToken = part1 + `"` + " " + part2
				}
				cmd := `python3 -u "` + rawToken + `"`
				fields, ok := splitCommandFields(cmd)
				if !ok || !slices.Equal(fields, []string{"python3", "-u", wantToken}) {
					t.Fatalf("splitCommandFields(%q) = (%q, %v), want ([python3 -u %q], true)", cmd, fields, ok, wantToken)
				}
			} else {
				wantToken := part1 + " " + part2
				cmd := "python3 '" + wantToken + "'"
				fields, ok := splitCommandFields(cmd)
				if !ok || !slices.Equal(fields, []string{"python3", wantToken}) {
					t.Fatalf("splitCommandFields(%q) = (%q, %v), want ([python3 %q], true)", cmd, fields, ok, wantToken)
				}
			}
		})
	})

	t.Run("ScriptEvidenceEquivalenceForSpacedAndUnspacedPaths", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			subDir, err := os.MkdirTemp(workspace, "ev-*")
			if err != nil {
				t.Fatalf("MkdirTemp: %v", err)
			}
			defer func() { _ = os.RemoveAll(subDir) }()

			content := "print('" + rapid.StringMatching(`^[a-zA-Z0-9 ]{1,32}$`).Draw(t, "scriptContent") + "')\n"
			spacedDir := filepath.Join(subDir, "Application Support")
			if err := os.MkdirAll(spacedDir, 0o755); err != nil {
				t.Fatalf("MkdirAll: %v", err)
			}
			spacedFile := filepath.Join(spacedDir, "my script.py")
			plainFile := filepath.Join(subDir, "plain.py")
			if err := os.WriteFile(spacedFile, []byte(content), 0o600); err != nil {
				t.Fatalf("WriteFile spaced: %v", err)
			}
			if err := os.WriteFile(plainFile, []byte(content), 0o600); err != nil {
				t.Fatalf("WriteFile plain: %v", err)
			}

			relSpaced, err := filepath.Rel(workspace, spacedFile)
			if err != nil {
				t.Fatalf("Rel spaced: %v", err)
			}
			relPlain, err := filepath.Rel(workspace, plainFile)
			if err != nil {
				t.Fatalf("Rel plain: %v", err)
			}

			quote := rapid.SampledFrom([]string{"'", `"`}).Draw(t, "quoteStyle")
			interp := rapid.SampledFrom([]string{"python3", "node", "bash", "sh"}).Draw(t, "interp")

			evSpaced := ScriptEvidence(interp+" "+quote+relSpaced+quote, workspace)
			evPlain := ScriptEvidence(interp+" "+relPlain, workspace)
			if evSpaced == nil || evSpaced.Script == nil || evPlain == nil || evPlain.Script == nil {
				t.Fatalf("expected non-nil Script evidence: spaced=%+v plain=%+v", evSpaced, evPlain)
			}
			if evSpaced.Script.Body != evPlain.Script.Body || evSpaced.Script.SHA256 != evPlain.Script.SHA256 {
				t.Fatalf("evidence mismatch: spaced=%+v plain=%+v", evSpaced.Script, evPlain.Script)
			}
		})
	})
}
