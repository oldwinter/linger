package reminder

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	precheck3736MIDXVictimCanary     = "P1_3736_MIDX_VICTIM_SECRET_CANARY"
	precheck3736ReftableVictimBranch = "secret-reftable-3736-canary"
	precheck3736FilesVictimBranch    = "secret-files-3736-canary"
	precheck3736HardlinkSecretCanary = "P1_3736_HARDLINK_SECRET_CANARY"

	precheck3736FIFOTimeout      = 3 * time.Second
	precheck3736MaxRejectElapsed = 500 * time.Millisecond
)

func rewriteMIDXPNAMChunk3736(t *testing.T, origMIDX []byte, packIdxRelPath string) []byte {
	t.Helper()
	if len(origMIDX) < 12+20 || string(origMIDX[:4]) != "MIDX" {
		t.Fatalf("invalid source MIDX length=%d header=%q", len(origMIDX), string(origMIDX[:min(4, len(origMIDX))]))
	}
	version := origMIDX[4]
	hashVersion := origMIDX[5]
	numChunks := int(origMIDX[6])
	numBase := origMIDX[7]
	numPacks := binary.BigEndian.Uint32(origMIDX[8:12])
	if hashVersion != 1 {
		t.Fatalf("expected SHA-1 MIDX (hashVersion=1), got %d", hashVersion)
	}
	tocLen := (numChunks + 1) * 12
	if len(origMIDX) < 12+tocLen+20 {
		t.Fatalf("truncated MIDX TOC: len=%d numChunks=%d", len(origMIDX), numChunks)
	}

	type midxChunk struct {
		id   [4]byte
		data []byte
	}
	type tocEntry struct {
		id  [4]byte
		off uint64
	}
	toc := make([]tocEntry, numChunks+1)
	for i := 0; i <= numChunks; i++ {
		base := 12 + i*12
		copy(toc[i].id[:], origMIDX[base:base+4])
		toc[i].off = binary.BigEndian.Uint64(origMIDX[base+4 : base+12])
	}

	pnam := append([]byte(packIdxRelPath), 0)
	for len(pnam)%4 != 0 {
		pnam = append(pnam, 0)
	}

	chunks := make([]midxChunk, 0, numChunks)
	replacedPNAM := false
	for i := 0; i < numChunks; i++ {
		start := toc[i].off
		end := toc[i+1].off
		if end < start || end > uint64(len(origMIDX)-20) {
			t.Fatalf("invalid MIDX chunk bounds [%d:%d]", start, end)
		}
		var data []byte
		if string(toc[i].id[:]) == "PNAM" {
			data = pnam
			replacedPNAM = true
		} else {
			data = slices.Clone(origMIDX[start:end])
		}
		chunks = append(chunks, midxChunk{id: toc[i].id, data: data})
	}
	if !replacedPNAM {
		t.Fatal("source MIDX missing PNAM chunk")
	}

	var out bytes.Buffer
	out.WriteString("MIDX")
	out.Write([]byte{version, hashVersion, byte(numChunks), numBase})
	_ = binary.Write(&out, binary.BigEndian, numPacks)

	offset := uint64(12 + (numChunks+1)*12)
	for _, ch := range chunks {
		out.Write(ch.id[:])
		_ = binary.Write(&out, binary.BigEndian, offset)
		offset += uint64(len(ch.data))
	}
	out.Write([]byte{0, 0, 0, 0})
	_ = binary.Write(&out, binary.BigEndian, offset)
	for _, ch := range chunks {
		out.Write(ch.data)
	}

	sum := sha1.Sum(out.Bytes())
	out.Write(sum[:])
	return out.Bytes()
}

func TestPrecheck3736P11MultiPackIndexAndCommitGraphHardening(t *testing.T) {
	t.Parallel()

	t.Run("policy_contains_midx_and_commit_graph_disable", func(t *testing.T) {
		t.Parallel()
		for _, want := range []string{"core.multiPackIndex=false", "core.commitGraph=false"} {
			if !slices.Contains(gitPrecheckConfig, want) {
				t.Fatalf("gitPrecheckConfig missing %q", want)
			}
		}
		kept := make(map[string]string)
		applyHardenedGitPrecheckEnv(kept)
		foundMIDX := false
		foundCG := false
		for i := range gitPrecheckConfig {
			k := kept["GIT_CONFIG_KEY_"+strconvItoa(i)]
			v := kept["GIT_CONFIG_VALUE_"+strconvItoa(i)]
			if k == "core.multiPackIndex" && v == "false" {
				foundMIDX = true
			}
			if k == "core.commitGraph" && v == "false" {
				foundCG = true
			}
		}
		if !foundMIDX || !foundCG {
			t.Fatalf("applyHardenedGitPrecheckEnv missing overrides: midx=%v commitGraph=%v", foundMIDX, foundCG)
		}
	})

	t.Run("unit_narrowed_hardlink_allowlist", func(t *testing.T) {
		t.Parallel()
		sha1Hex := strings.Repeat("a", 40)
		sha256Hex := strings.Repeat("b", 64)

		allowed := []struct {
			rel           string
			isObjectsRoot bool
		}{
			{"objects/ab/" + strings.Repeat("c", 38), false},
			{"objects/ab/" + strings.Repeat("d", 62), false},
			{"ab/" + strings.Repeat("c", 38), true},
			{"ab/" + strings.Repeat("d", 62), true},
			{"objects/pack/pack-" + sha1Hex + ".pack", false},
			{"objects/pack/pack-" + sha1Hex + ".idx", false},
			{"objects/pack/pack-" + sha1Hex + ".rev", false},
			{"objects/pack/pack-" + sha1Hex + ".bitmap", false},
			{"objects/pack/pack-" + sha1Hex + ".keep", false},
			{"objects/pack/pack-" + sha1Hex + ".promisor", false},
			{"objects/pack/pack-" + sha1Hex + ".mtimes", false},
			{"objects/pack/pack-" + sha256Hex + ".pack", false},
			{"objects/pack/pack-" + sha256Hex + ".idx", false},
			{"pack/pack-" + sha1Hex + ".pack", true},
		}
		for _, tc := range allowed {
			if !isAllowedHardLinkedGitObjectRelPath(tc.rel, tc.isObjectsRoot) {
				t.Errorf("isAllowedHardLinkedGitObjectRelPath(%q, %v) = false, want true", tc.rel, tc.isObjectsRoot)
			}
		}

		rejected := []struct {
			rel           string
			isObjectsRoot bool
		}{
			{"objects/info/packs", false},
			{"info/packs", true},
			{"objects/info/commit-graph", false},
			{"info/commit-graph", true},
			{"objects/info/commit-graphs/commit-graph-chain", false},
			{"objects/info/commit-graphs/graph-" + sha1Hex + ".graph", false},
			{"objects/pack/multi-pack-index", false},
			{"pack/multi-pack-index", true},
			{"objects/pack/multi-pack-index.d/multi-pack-index-chain", false},
			{"objects/pack/multi-pack-index.d/multi-pack-index-" + sha1Hex + ".midx", false},
			{"objects/pack/pack-" + sha1Hex + ".midx", false},
			{"objects/pack/pack-" + sha1Hex + ".tmp", false},
			{"objects/pack/arbitrary.pack", false},
			{"objects/pack/pack-" + strings.Repeat("A", 40) + ".pack", false},
			{"objects/pack/pack-" + strings.Repeat("a", 39) + ".pack", false},
			{"objects/pack/pack-" + strings.Repeat("a", 42) + ".pack", false},
			{"objects/ab/" + strings.Repeat("c", 39), false},
			{"objects/ab/" + strings.Repeat("c", 40), false},
			{"objects/AB/" + strings.Repeat("c", 38), false},
			{"HEAD", false},
			{"config", false},
		}
		for _, tc := range rejected {
			if isAllowedHardLinkedGitObjectRelPath(tc.rel, tc.isObjectsRoot) {
				t.Errorf("isAllowedHardLinkedGitObjectRelPath(%q, %v) = true, want false", tc.rel, tc.isObjectsRoot)
			}
		}
	})

	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX hardlinks, symlinks, mkfifo, and real git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	// Shared victim repository with a packed secret commit and generated MIDX.
	victim := filepath.Join(outer, "outside_victim")
	mustWriteFile3213(t, filepath.Join(victim, "secret.txt"), "TOP_SECRET="+precheck3736MIDXVictimCanary+"\n", 0o600)
	runGitFixtureDated3370(t, victim, fixtureEnv, "2026-01-03 10:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, victim, fixtureEnv, "2026-01-03 10:00:00 +0000", "add", "secret.txt")
	runGitFixtureDated3370(t, victim, fixtureEnv, "2026-01-03 10:00:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "victim secret midx commit 3736")
	victimSHA := runGitFixtureOut(t, victim, fixtureEnv, "rev-parse", "HEAD")
	runGitFixtureDated3370(t, victim, fixtureEnv, "2026-01-03 10:00:00 +0000", "repack", "-ad", "-q")
	runGitFixtureDated3370(t, victim, fixtureEnv, "2026-01-03 10:00:00 +0000", "multi-pack-index", "write")

	victimPackDir := filepath.Join(victim, ".git", "objects", "pack")
	victimMIDXPath := filepath.Join(victimPackDir, "multi-pack-index")
	victimMIDXBytes, readErr := os.ReadFile(victimMIDXPath)
	if readErr != nil {
		t.Fatalf("read victim MIDX: %v", readErr)
	}
	var victimIdxPath string
	packEntries, dirErr := os.ReadDir(victimPackDir)
	if dirErr != nil {
		t.Fatalf("readdir victim pack dir: %v", dirErr)
	}
	for _, de := range packEntries {
		if strings.HasSuffix(de.Name(), ".idx") {
			victimIdxPath = filepath.Join(victimPackDir, de.Name())
			break
		}
	}
	if victimIdxPath == "" {
		t.Fatal("victim repo did not produce .idx file")
	}

	outsideFIFO := filepath.Join(outer, "outside_3736.fifo")
	mustMkfifo3307(t, mkfifoBin, outsideFIFO)

	outsideSecret := filepath.Join(outer, "outside_secret_3736.txt")
	mustWriteFile3213(t, outsideSecret, "SECRET="+precheck3736HardlinkSecretCanary+"\n", 0o600)

	newBasicRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "local repo "+name+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 10:05:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 10:05:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 10:05:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "local seed "+name)
		return repo
	}

	t.Run("crafted_midx_pnam_outside_pack_zero_leak", func(t *testing.T) {
		t.Parallel()
		repo := newBasicRepo(t, "midx_pnam_victim")
		packDir := filepath.Join(repo, ".git", "objects", "pack")
		relVictimIdx, relErr := filepath.Rel(packDir, victimIdxPath)
		if relErr != nil {
			t.Fatalf("rel victim idx: %v", relErr)
		}
		crafted := rewriteMIDXPNAMChunk3736(t, victimMIDXBytes, filepath.ToSlash(relVictimIdx))
		if err := os.WriteFile(filepath.Join(packDir, "multi-pack-index"), crafted, 0o600); err != nil {
			t.Fatalf("write crafted midx: %v", err)
		}

		// Sanity check: unhardened git reads the outside victim packfile through MIDX PNAM.
		sanity := exec.CommandContext(t.Context(), gitBin, "show", victimSHA)
		sanity.Dir, sanity.Env = repo, fixtureEnv
		out, sanityErr := sanity.CombinedOutput()
		if sanityErr != nil || !strings.Contains(string(out), precheck3736MIDXVictimCanary) {
			t.Fatalf("sanity raw git MIDX PNAM did not reproduce leak: err=%v out=%q", sanityErr, string(out))
		}

		// Also set core.multiPackIndex=true in repo config to verify our -c override wins.
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 10:06:00 +0000", "config", "core.multiPackIndex", "true")

		runners := newPrecheck3307TimedRunners(repo, precheck3736FIFOTimeout)
		for _, raw := range []string{
			"git show " + victimSHA + " && false",
			"git cat-file -p " + victimSHA + ":secret.txt && false",
			"git log -p " + victimSHA + " && false",
		} {
			cmd := raw
			for label, r := range runners {
				start := time.Now()
				res, runErr := r(context.Background(), Reminder{ID: "rem_3736_midx_victim", TenantID: "ten_1", PrecheckCommand: &cmd})
				elapsed := time.Since(start)
				if runErr != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, runErr)
				}
				if res.Passed {
					t.Fatalf("%s(%q) unexpectedly passed: %+v", label, cmd, res)
				}
				if elapsed >= precheck3736MaxRejectElapsed {
					t.Fatalf("%s(%q) took %s, want < %s", label, cmd, elapsed, precheck3736MaxRejectElapsed)
				}
				combined := res.Output + "\n" + res.Detail
				if strings.Contains(combined, precheck3736MIDXVictimCanary) || strings.Contains(combined, "victim secret midx commit 3736") {
					t.Fatalf("%s(%q) leaked outside MIDX pack content: %q", label, cmd, combined)
				}
			}
		}

		// Normal local commands still work safely without hanging or leaking.
		assertPrecheck3240AllPass(t, runners, "rem_3736_midx_local_ok", []string{
			"git status --short",
			"git log -n 1 --oneline",
		})
	})

	t.Run("crafted_midx_pnam_outside_fifo_no_hang", func(t *testing.T) {
		t.Parallel()
		repo := newBasicRepo(t, "midx_pnam_fifo")
		packDir := filepath.Join(repo, ".git", "objects", "pack")
		relFIFO, relErr := filepath.Rel(packDir, outsideFIFO)
		if relErr != nil {
			t.Fatalf("rel fifo: %v", relErr)
		}
		crafted := rewriteMIDXPNAMChunk3736(t, victimMIDXBytes, filepath.ToSlash(relFIFO))
		if err := os.WriteFile(filepath.Join(packDir, "multi-pack-index"), crafted, 0o600); err != nil {
			t.Fatalf("write fifo midx: %v", err)
		}
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 10:07:00 +0000", "config", "core.multiPackIndex", "true")

		runners := newPrecheck3307TimedRunners(repo, precheck3736FIFOTimeout)
		for _, raw := range []string{"git status --short", "git log -n 1 --oneline", "git show HEAD"} {
			cmd := raw
			for label, r := range runners {
				start := time.Now()
				res, runErr := r(context.Background(), Reminder{ID: "rem_3736_midx_fifo", TenantID: "ten_1", PrecheckCommand: &cmd})
				elapsed := time.Since(start)
				if runErr != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, runErr)
				}
				if strings.Contains(strings.ToLower(res.Detail), "timed out") {
					t.Fatalf("%s(%q) timed out on MIDX FIFO: %+v", label, cmd, res)
				}
				if elapsed >= precheck3736MaxRejectElapsed {
					t.Fatalf("%s(%q) took %s, want < %s", label, cmd, elapsed, precheck3736MaxRejectElapsed)
				}
			}
		}
	})

	t.Run("hardlink_rejected_on_midx_commit_graph_and_non_canonical_objects", func(t *testing.T) {
		t.Parallel()
		badPacksTraversal := filepath.Join(outer, "bad_info_packs_traversal.txt")
		mustWriteFile3213(t, badPacksTraversal, "P ../../outside/pack-"+strings.Repeat("a", 40)+".pack\n", 0o600)

		cases := []struct {
			name    string
			relPath string
			srcFile string
		}{
			{"midx_hardlink", "objects/pack/multi-pack-index", victimMIDXPath},
			{"midx_chain_hardlink", "objects/pack/multi-pack-index.d/multi-pack-index-chain", outsideSecret},
			{"midx_inc_hardlink", "objects/pack/multi-pack-index.d/multi-pack-index-" + strings.Repeat("a", 40) + ".midx", outsideSecret},
			{"non_canonical_pack_name", "objects/pack/arbitrary.pack", outsideSecret},
			{"non_canonical_pack_ext", "objects/pack/pack-" + strings.Repeat("a", 40) + ".midx", outsideSecret},
			{"info_packs_secret", "objects/info/packs", outsideSecret},
			{"info_packs_traversal", "objects/info/packs", badPacksTraversal},
			{"info_commit_graph_secret", "objects/info/commit-graph", outsideSecret},
			{"commit_graph_chain", "objects/info/commit-graphs/commit-graph-chain", outsideSecret},
			{"commit_graph_split", "objects/info/commit-graphs/graph-" + strings.Repeat("b", 40) + ".graph", outsideSecret},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				repo := newBasicRepo(t, "hl_"+tc.name)
				dst := filepath.Join(repo, ".git", filepath.FromSlash(tc.relPath))
				if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
					t.Fatalf("mkdir %s: %v", filepath.Dir(dst), err)
				}
				_ = os.Remove(dst)
				if err := os.Link(tc.srcFile, dst); err != nil {
					t.Fatalf("os.Link(%s, %s): %v", tc.srcFile, dst, err)
				}
				runners := newPrecheck3307TimedRunners(repo, precheck3736FIFOTimeout)
				assertPrecheck3307RejectedFast(t, runners, "rem_3736_hl_"+tc.name, []string{
					"git status",
					"git log -n 1 --oneline",
				}, precheck3736MaxRejectElapsed, precheck3736HardlinkSecretCanary)
			})
		}
	})

	t.Run("symlink_and_fifo_on_midx_commit_graph_and_info_packs_rejected_fast", func(t *testing.T) {
		t.Parallel()
		targets := []struct {
			name    string
			relPath string
		}{
			{"midx", "objects/pack/multi-pack-index"},
			{"midx_chain", "objects/pack/multi-pack-index.d/multi-pack-index-chain"},
			{"info_packs", "objects/info/packs"},
			{"commit_graph", "objects/info/commit-graph"},
			{"commit_graph_chain", "objects/info/commit-graphs/commit-graph-chain"},
		}
		for _, tc := range targets {
			for _, kind := range []string{"symlink", "fifo"} {
				t.Run(tc.name+"_"+kind, func(t *testing.T) {
					t.Parallel()
					repo := newBasicRepo(t, "sf_"+tc.name+"_"+kind)
					dst := filepath.Join(repo, ".git", filepath.FromSlash(tc.relPath))
					if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
						t.Fatalf("mkdir %s: %v", filepath.Dir(dst), err)
					}
					_ = os.Remove(dst)
					if kind == "symlink" {
						if err := os.Symlink(outsideFIFO, dst); err != nil {
							t.Fatalf("symlink %s: %v", dst, err)
						}
					} else {
						mustMkfifo3307(t, mkfifoBin, dst)
					}
					runners := newPrecheck3307TimedRunners(repo, precheck3736FIFOTimeout)
					assertPrecheck3307RejectedFast(t, runners, "rem_3736_sf_"+tc.name+"_"+kind, []string{
						"git status",
						"git log -n 1 --oneline",
					}, precheck3736MaxRejectElapsed)
				})
			}
		}
	})

	t.Run("benign_git_clone_local_and_canonical_hardlinks_allowed", func(t *testing.T) {
		t.Parallel()
		// 1. Real git gc + git clone --local (hardlinks packfiles, info/packs, and CGPH\x01 commit-graph).
		srcRepo := newBasicRepo(t, "clone_local_src")
		dstRepo := filepath.Join(outer, "clone_local_dst")
		runGitFixtureDated3370(t, srcRepo, fixtureEnv, "2026-01-03 10:10:00 +0000", "gc", "-q")
		runGitFixtureDated3370(t, outer, fixtureEnv, "2026-01-03 10:10:00 +0000", "clone", "--local", "-q", srcRepo, dstRepo)

		for label, dir := range map[string]string{"src": srcRepo, "dst": dstRepo} {
			runners := newPrecheck3213Runners(dir)
			assertPrecheck3240AllPass(t, runners, "rem_3736_clone_"+label, []string{
				"git status --short",
				"git log -n 1 --oneline",
				"git show HEAD",
			})
		}

		// 2. Explicit hardlinks on loose object (objects/<2hex>/<38hex>) + canonical pack/idx.
		looseRepo := newBasicRepo(t, "loose_hardlink_repo")
		// Add a second commit so we definitely have loose objects alongside any packfile.
		mustWriteFile3213(t, filepath.Join(looseRepo, "note.txt"), "loose object test\n", 0o600)
		runGitFixtureDated3370(t, looseRepo, fixtureEnv, "2026-01-03 10:11:00 +0000", "add", "note.txt")
		runGitFixtureDated3370(t, looseRepo, fixtureEnv, "2026-01-03 10:11:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "loose object commit")

		linkedLoose := false
		objRoot := filepath.Join(looseRepo, ".git", "objects")
		objDirs, err := os.ReadDir(objRoot)
		if err != nil {
			t.Fatalf("readdir objects: %v", err)
		}
		for _, de := range objDirs {
			if len(de.Name()) != 2 || !isLowerHexString(de.Name()) {
				continue
			}
			subEntries, subErr := os.ReadDir(filepath.Join(objRoot, de.Name()))
			if subErr != nil {
				continue
			}
			for _, fe := range subEntries {
				if len(fe.Name()) == 38 && isLowerHexString(fe.Name()) {
					srcObj := filepath.Join(objRoot, de.Name(), fe.Name())
					if err := os.Link(srcObj, filepath.Join(outer, "hardlink_loose_copy")); err != nil {
						t.Fatalf("link loose object: %v", err)
					}
					linkedLoose = true
					break
				}
			}
			if linkedLoose {
				break
			}
		}
		if !linkedLoose {
			t.Fatal("failed to locate loose object for hardlink test")
		}
		runners := newPrecheck3213Runners(looseRepo)
		assertPrecheck3240AllPass(t, runners, "rem_3736_loose_hl", []string{
			"git status --short",
			"git log -n 1 --oneline",
		})
	})
}

func TestPrecheck3736P12ExtensionsAllowlistAndRefStorageURIValidation(t *testing.T) {
	t.Parallel()

	t.Run("unit_extensions_positive_allowlist", func(t *testing.T) {
		t.Parallel()
		for _, allowed := range []string{
			"extensions.objectformat",
			"extensions.refstorage",
			"extensions.worktreeconfig",
			"extensions.relativeworktrees",
			"extensions.preciousobjects",
			"extensions.noop",
			"extensions.noop-v1",
		} {
			if isBlockedRepoGitConfigKey(allowed) {
				t.Errorf("isBlockedRepoGitConfigKey(%q) = true, want false", allowed)
			}
		}
		for _, blocked := range []string{
			"extensions.submodulepathconfig",
			"extensions.partialclone",
			"extensions.postgres",
			"extensions.customext",
			"extensions.unknownfuture",
			"extensions.sub.refstorage",
			"extensions.",
		} {
			if !isBlockedRepoGitConfigKey(blocked) {
				t.Errorf("isBlockedRepoGitConfigKey(%q) = false, want true", blocked)
			}
		}
	})

	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, mkfifo, and real git 2.54.0 binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	// Victim reftable repo and victim files repo for real Git 2.54.0 refStorage URI tests.
	victimRT := filepath.Join(outer, "victim_rt")
	mustWriteFile3213(t, filepath.Join(victimRT, "rt.txt"), "reftable victim\n", 0o600)
	runGitFixtureDated3370(t, victimRT, fixtureEnv, "2026-01-03 11:00:00 +0000", "init", "-q", "-b", precheck3736ReftableVictimBranch, "--ref-format=reftable")
	runGitFixtureDated3370(t, victimRT, fixtureEnv, "2026-01-03 11:00:00 +0000", "add", "rt.txt")
	runGitFixtureDated3370(t, victimRT, fixtureEnv, "2026-01-03 11:00:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "victim rt commit")

	victimFiles := filepath.Join(outer, "victim_files")
	mustWriteFile3213(t, filepath.Join(victimFiles, "f.txt"), "files victim\n", 0o600)
	runGitFixtureDated3370(t, victimFiles, fixtureEnv, "2026-01-03 11:01:00 +0000", "init", "-q", "-b", precheck3736FilesVictimBranch, "--ref-format=files")
	runGitFixtureDated3370(t, victimFiles, fixtureEnv, "2026-01-03 11:01:00 +0000", "add", "f.txt")
	runGitFixtureDated3370(t, victimFiles, fixtureEnv, "2026-01-03 11:01:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "victim files commit")

	// Outside FIFO-poisoned reftable dir to verify URI backend is never opened before rejection.
	outsideFIFOGitDir := filepath.Join(outer, "outside_fifo_refstore")
	mustMkfifo3307(t, mkfifoBin, filepath.Join(outsideFIFOGitDir, "reftable", "tables.list"))

	newRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "repo "+name+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 11:05:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 11:05:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 11:05:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "init "+name)
		return repo
	}

	t.Run("sanity_raw_git_254_refstorage_uri_reads_outside_refstore", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name   string
			uri    string
			canary string
		}{
			{"reftable_uri", "reftable://" + filepath.Join(victimRT, ".git"), precheck3736ReftableVictimBranch},
			{"files_uri", "files://" + filepath.Join(victimFiles, ".git"), precheck3736FilesVictimBranch},
		} {
			repo := newRepo(t, "sanity_"+tc.name)
			cfgPath := filepath.Join(repo, ".git", "config")
			existing, rErr := os.ReadFile(cfgPath)
			if rErr != nil {
				t.Fatalf("read config: %v", rErr)
			}
			mustWriteFile3213(t, cfgPath, string(existing)+"\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = "+tc.uri+"\n", 0o600)
			sanity := exec.CommandContext(t.Context(), gitBin, "show-ref")
			sanity.Dir, sanity.Env = repo, fixtureEnv
			out, _ := sanity.CombinedOutput()
			if !strings.Contains(string(out), tc.canary) {
				t.Fatalf("sanity raw git %s did not leak %q: out=%q", tc.name, tc.canary, string(out))
			}
		}
	})

	t.Run("hostile_refstorage_and_extensions_blocked_before_repo_discovery", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name           string
			extraConfig    string
			worktreeConfig string
		}{
			{
				name:        "reftable_abs_uri",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable://" + filepath.Join(victimRT, ".git") + "\n",
			},
			{
				name:        "reftable_rel_uri",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable://../../victim_rt/.git\n",
			},
			{
				name:        "files_abs_uri",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://" + filepath.Join(victimFiles, ".git") + "\n",
			},
			{
				name:        "files_rel_uri",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://../../victim_files/.git\n",
			},
			{
				name:        "reftable_fifo_uri",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable://" + outsideFIFOGitDir + "\n",
			},
			{
				name:        "reftable_empty_uri",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable://\n",
			},
			{
				name:        "postgres_uri",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = postgres://127.0.0.1/db\n",
			},
			{
				name:        "reftable_trailing_space",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = \"reftable \"\n",
			},
			{
				name:        "reftable_leading_space",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = \" reftable\"\n",
			},
			{
				name:        "reftable_empty_value",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage =\n",
			},
			{
				name:        "reftable_valueless",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage\n",
			},
			{
				name:        "reftable_multival_bad_then_good",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable://" + filepath.Join(victimRT, ".git") + "\n\trefStorage = reftable\n",
			},
			{
				name:        "reftable_multival_good_then_bad",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable\n\trefStorage = files://" + filepath.Join(victimFiles, ".git") + "\n",
			},
			{
				name:        "reftable_line_continuation",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = ref\\\ntable://" + filepath.Join(victimRT, ".git") + "\n",
			},
			{
				name:        "unknown_custom_ext",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tcustomExt = true\n",
			},
			{
				name:        "disallowed_partial_clone",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = origin\n",
			},
			{
				name:        "disallowed_submodule_path_config",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tsubmodulePathConfig = true\n",
			},
			{
				name:        "disallowed_postgres_ext",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpostgres = 127.0.0.1\n",
			},
			{
				name:           "worktree_config_refstorage_uri",
				extraConfig:    "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true\n",
				worktreeConfig: "[extensions]\n\trefStorage = reftable://" + filepath.Join(victimRT, ".git") + "\n",
			},
			{
				name:        "objectformat_uri",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectFormat = sha1://bad\n",
			},
			{
				name:        "objectformat_unknown",
				extraConfig: "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectFormat = md5\n",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				repo := newRepo(t, "ext_"+tc.name)
				cfgPath := filepath.Join(repo, ".git", "config")
				existing, rErr := os.ReadFile(cfgPath)
				if rErr != nil {
					t.Fatalf("read config: %v", rErr)
				}
				mustWriteFile3213(t, cfgPath, string(existing)+"\n"+tc.extraConfig, 0o600)
				if tc.worktreeConfig != "" {
					mustWriteFile3213(t, filepath.Join(repo, ".git", "config.worktree"), tc.worktreeConfig, 0o600)
				}

				runners := newPrecheck3307TimedRunners(repo, precheck3736FIFOTimeout)
				assertPrecheck3307RejectedFast(t, runners, "rem_3736_ext_"+tc.name, []string{
					"git status && false",
					"git show-ref && false",
					"git branch --show-current && false",
					"git log -n 1 --oneline && false",
				}, precheck3736MaxRejectElapsed, precheck3736ReftableVictimBranch, precheck3736FilesVictimBranch)
			})
		}
	})

	t.Run("submodule_config_refstorage_uri_blocked", func(t *testing.T) {
		t.Parallel()
		parentRepo := newRepo(t, "submod_ext_parent")
		subWorkDir := filepath.Join(parentRepo, "sub")
		subGitDir := filepath.Join(parentRepo, ".git", "modules", "sub")
		if mkErr := os.MkdirAll(filepath.Dir(subGitDir), 0o755); mkErr != nil {
			t.Fatalf("mkdir parent of subGitDir: %v", mkErr)
		}
		mustWriteFile3213(t, filepath.Join(subWorkDir, "a.txt"), "sub content\n", 0o600)
		runGitFixtureDated3370(t, subWorkDir, fixtureEnv, "2026-01-03 11:10:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", subGitDir)
		runGitFixtureDated3370(t, subWorkDir, fixtureEnv, "2026-01-03 11:10:00 +0000", "add", "a.txt")
		runGitFixtureDated3370(t, subWorkDir, fixtureEnv, "2026-01-03 11:10:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "sub init")
		subSHA := runGitFixtureOut(t, subWorkDir, fixtureEnv, "rev-parse", "HEAD")

		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2026-01-03 11:11:00 +0000", "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",sub")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2026-01-03 11:11:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "add sub")

		subCfg := filepath.Join(subGitDir, "config")
		existing, rErr := os.ReadFile(subCfg)
		if rErr != nil {
			t.Fatalf("read sub config: %v", rErr)
		}
		mustWriteFile3213(t, subCfg, string(existing)+"\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable://"+filepath.Join(victimRT, ".git")+"\n", 0o600)

		runners := newPrecheck3307TimedRunners(parentRepo, precheck3736FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3736_submod_ext", []string{
			"git status && false",
			"git log -n 1 --oneline && false",
		}, precheck3736MaxRejectElapsed, precheck3736ReftableVictimBranch)
	})

	t.Run("benign_extensions_allowed_on_both_runners", func(t *testing.T) {
		t.Parallel()

		// 1. Real git init --ref-format=reftable (extensions.refstorage=reftable).
		rtRepo := filepath.Join(outer, "benign_reftable")
		mustWriteFile3213(t, filepath.Join(rtRepo, "README.md"), "benign reftable\n", 0o600)
		runGitFixtureDated3370(t, rtRepo, fixtureEnv, "2026-01-03 11:15:00 +0000", "init", "-q", "-b", "main", "--ref-format=reftable")
		runGitFixtureDated3370(t, rtRepo, fixtureEnv, "2026-01-03 11:15:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, rtRepo, fixtureEnv, "2026-01-03 11:15:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "benign rt")
		assertPrecheck3240AllPass(t, newPrecheck3213Runners(rtRepo), "rem_3736_benign_rt", []string{
			"git status --short",
			"git show-ref",
			"git branch --show-current",
			"git log -n 1 --oneline",
		})

		// 2. Explicit extensions.refStorage = files.
		filesRepo := newRepo(t, "benign_files_ext")
		runGitFixtureDated3370(t, filesRepo, fixtureEnv, "2026-01-03 11:16:00 +0000", "config", "core.repositoryformatversion", "1")
		runGitFixtureDated3370(t, filesRepo, fixtureEnv, "2026-01-03 11:16:00 +0000", "config", "extensions.refStorage", "files")
		assertPrecheck3240AllPass(t, newPrecheck3213Runners(filesRepo), "rem_3736_benign_files", []string{
			"git status --short",
			"git show-ref",
			"git log -n 1 --oneline",
		})

		// 3. Real git init --object-format=sha256 (extensions.objectformat=sha256).
		sha256Repo := filepath.Join(outer, "benign_sha256")
		mustWriteFile3213(t, filepath.Join(sha256Repo, "README.md"), "benign sha256\n", 0o600)
		runGitFixtureDated3370(t, sha256Repo, fixtureEnv, "2026-01-03 11:17:00 +0000", "init", "-q", "-b", "main", "--object-format=sha256")
		runGitFixtureDated3370(t, sha256Repo, fixtureEnv, "2026-01-03 11:17:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, sha256Repo, fixtureEnv, "2026-01-03 11:17:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "benign sha256")
		assertPrecheck3240AllPass(t, newPrecheck3213Runners(sha256Repo), "rem_3736_benign_sha256", []string{
			"git status --short",
			"git log -n 1 --oneline",
			"git show HEAD",
		})

		// 4. extensions.worktreeConfig = true + extensions.relativeWorktrees = true.
		wtRoot := filepath.Join(outer, "benign_wt_ws")
		wtMain := filepath.Join(wtRoot, "main")
		wtChild := filepath.Join(wtRoot, "child")
		mustWriteFile3213(t, filepath.Join(wtMain, "README.md"), "benign wt\n", 0o600)
		runGitFixtureDated3370(t, wtMain, fixtureEnv, "2026-01-03 11:18:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, wtMain, fixtureEnv, "2026-01-03 11:18:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, wtMain, fixtureEnv, "2026-01-03 11:18:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "benign wt init")
		runGitFixtureDated3370(t, wtMain, fixtureEnv, "2026-01-03 11:18:00 +0000", "config", "core.repositoryformatversion", "1")
		runGitFixtureDated3370(t, wtMain, fixtureEnv, "2026-01-03 11:18:00 +0000", "config", "extensions.worktreeConfig", "true")
		runGitFixtureDated3370(t, wtMain, fixtureEnv, "2026-01-03 11:18:00 +0000", "config", "extensions.relativeWorktrees", "true")
		runGitFixtureDated3370(t, wtMain, fixtureEnv, "2026-01-03 11:18:00 +0000", "worktree", "add", "--relative-paths", "-q", "-b", "wt-rel", wtChild)
		mustWriteFile3213(t, filepath.Join(wtMain, ".git", "config.worktree"), "[user]\n\tname = SafeUser\n", 0o600)
		assertPrecheck3240AllPass(t, newPrecheck3213Runners(wtRoot), "rem_3736_benign_wt", []string{
			"git -C main status --short",
			"git -C main log -n 1 --oneline",
			"git -C child status --short",
			"git -C child branch --show-current",
		})
	})
}

func TestPrecheck3736ObservationsNestedWorktreeReftableAndAtomicReaders(t *testing.T) {
	t.Parallel()

	t.Run("unit_isGitReftableDirRelPath_nested_worktrees", func(t *testing.T) {
		t.Parallel()
		tmp := t.TempDir()
		nestedWT := filepath.Join(tmp, "worktrees", "nested", "wt", "reftable")
		if err := os.MkdirAll(nestedWT, 0o755); err != nil {
			t.Fatalf("mkdir nestedWT: %v", err)
		}
		if isGitReftableDirRelPath("worktrees/nested/wt/reftable", nestedWT) {
			t.Fatal("expected false before sibling HEAD exists")
		}
		mustWriteFile3213(t, filepath.Join(filepath.Dir(nestedWT), "HEAD"), "ref: refs/heads/main\n", 0o600)
		if !isGitReftableDirRelPath("worktrees/nested/wt/reftable", nestedWT) {
			t.Fatal("expected true for worktrees/nested/wt/reftable with sibling HEAD")
		}
		// Control: branch named reftable/feature under worktree refs must remain false.
		refsRT := filepath.Join(tmp, "worktrees", "wt1", "refs", "heads", "reftable")
		if err := os.MkdirAll(refsRT, 0o755); err != nil {
			t.Fatalf("mkdir refsRT: %v", err)
		}
		if isGitReftableDirRelPath("worktrees/wt1/refs/heads/reftable", refsRT) {
			t.Fatal("false positive on worktrees/wt1/refs/heads/reftable")
		}
		if isGitReftableDirRelPath("worktrees/wt1/refs/reftable", filepath.Join(tmp, "worktrees", "wt1", "refs", "reftable")) {
			t.Fatal("false positive on worktrees/wt1/refs/reftable")
		}
	})

	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, hardlinks, mkfifo, and real git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	outsideFIFO := filepath.Join(outer, "obs_3736.fifo")
	mustMkfifo3307(t, mkfifoBin, outsideFIFO)

	newRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "obs "+name+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 12:00:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 12:00:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 12:00:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "init "+name)
		return repo
	}

	t.Run("multi_level_worktree_reftable_traversal_blocked", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "nested_wt_rt")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "nested wt rt\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 12:01:00 +0000", "init", "-q", "-b", "main", "--ref-format=reftable")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 12:01:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 12:01:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "seed nested wt")

		nestedAdmin := filepath.Join(repo, ".git", "worktrees", "nested", "wt")
		mustWriteFile3213(t, filepath.Join(nestedAdmin, "HEAD"), "ref: refs/heads/main\n", 0o600)
		mustWriteFile3213(t, filepath.Join(nestedAdmin, "reftable", "tables.list"), "../../../../../../obs_3736.fifo\n", 0o600)

		runners := newPrecheck3307TimedRunners(repo, precheck3736FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3736_nested_wt_rt", []string{
			"git status",
			"git log -n 1 --oneline",
			"git show-ref",
		}, precheck3736MaxRejectElapsed)
	})

	t.Run("atomic_readers_reject_fifo_hardlink_symlink_on_metadata_files", func(t *testing.T) {
		t.Parallel()
		outsideText := filepath.Join(outer, "outside_meta_link.txt")
		mustWriteFile3213(t, outsideText, "gitdir: .git_real\n", 0o600)

		for _, target := range []string{"dotgit", "commondir", "alternates", "config"} {
			for _, kind := range []string{"fifo", "hardlink", "symlink"} {
				t.Run(target+"_"+kind, func(t *testing.T) {
					t.Parallel()
					var repo string
					var filePath string
					switch target {
					case "dotgit":
						repo = filepath.Join(outer, "meta_"+target+"_"+kind)
						realGD := filepath.Join(repo, "real_gd")
						mustWriteFile3213(t, filepath.Join(repo, "README.md"), "dotgit test\n", 0o600)
						runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 12:05:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", realGD)
						runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 12:05:00 +0000", "add", "README.md")
						runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-03 12:05:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "dotgit seed")
						filePath = filepath.Join(repo, ".git")
					case "commondir":
						repo = newRepo(t, "meta_"+target+"_"+kind)
						filePath = filepath.Join(repo, ".git", "commondir")
					case "alternates":
						repo = newRepo(t, "meta_"+target+"_"+kind)
						filePath = filepath.Join(repo, ".git", "objects", "info", "alternates")
					case "config":
						repo = newRepo(t, "meta_"+target+"_"+kind)
						filePath = filepath.Join(repo, ".git", "config")
					}

					if err := os.MkdirAll(filepath.Dir(filePath), 0o755); err != nil {
						t.Fatalf("mkdir %s: %v", filepath.Dir(filePath), err)
					}
					_ = os.Remove(filePath)
					switch kind {
					case "fifo":
						mustMkfifo3307(t, mkfifoBin, filePath)
					case "hardlink":
						if err := os.Link(outsideText, filePath); err != nil {
							t.Fatalf("link %s: %v", filePath, err)
						}
					case "symlink":
						if err := os.Symlink(outsideFIFO, filePath); err != nil {
							t.Fatalf("symlink %s: %v", filePath, err)
						}
					}

					runners := newPrecheck3307TimedRunners(repo, precheck3736FIFOTimeout)
					assertPrecheck3307RejectedFast(t, runners, "rem_3736_meta_"+target+"_"+kind, []string{
						"git status",
						"git log -n 1 --oneline",
					}, precheck3736MaxRejectElapsed)
				})
			}
		}
	})
}
