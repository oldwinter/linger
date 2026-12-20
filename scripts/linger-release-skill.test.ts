import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { resolveMinShellVersion } from "./ci/release-policy.mjs";

import {
  classifyChangedFiles,
  computeNextPatchVersion,
  evaluateReleasePlan,
  formatReleasePlan,
  hasDestructiveSql,
  parseArgs,
  parseReleaseTag,
  validateProposedVersion,
} from "../.agents/skills/linger-release/scripts/check-release-plan.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const SCRIPT_PATH = path.join(
  REPO_ROOT,
  ".agents/skills/linger-release/scripts/check-release-plan.mjs",
);

describe("linger-release skill: classifyChangedFiles", () => {
  it("requires full desktop shell when Electron src, packaging, distribution, resources, or .node-version change", () => {
    const res = classifyChangedFiles([
      "apps/desktop/src/main/updater.ts",
      "apps/desktop/packaging/win/installer.nsi",
      "apps/desktop/distribution/darwin-arm64.json",
      "apps/desktop/resources/icon.icns",
      "apps/desktop/package.json",
      ".node-version",
    ]);
    expect(res.shellRequired).toEqual([
      "apps/desktop/src/main/updater.ts",
      "apps/desktop/packaging/win/installer.nsi",
      "apps/desktop/distribution/darwin-arm64.json",
      "apps/desktop/resources/icon.icns",
      "apps/desktop/package.json",
      ".node-version",
    ]);
    expect(res.appBundles["node-native-deps"]).toEqual([".node-version"]);
  });

  it("requires full desktop shell for bundled Computer Tools, installer, @linger/local-installation, and source skeleton", () => {
    const shellFiles = [
      "apps/computer/scripts/bundle-computer-tools.mjs",
      "apps/computer/tools/pi-mcp.mjs",
      "apps/computer/assets/cursor-themes/default/cursor.png",
      "apps/computer/local-daemon/cmd/linger-pi-launcher/main.go",
      "patches/playwright-core@1.66.0-alpha-2026-11-18.patch",
      "scripts/computer-tool-bundle.mjs",
      "scripts/local-computer-node-distributions.mjs",
      "scripts/prepare-local-computer-release.mjs",
      "apps/linger-installer/src/main.ts",
      "apps/linger-installer/src/server/server.ts",
      "packages/local-installation/src/native-source.ts",
      "scripts/prepare-source-archive.mjs",
      "scripts/source-native.mjs",
    ];
    const res = classifyChangedFiles(shellFiles);
    expect(res.shellRequired).toEqual(shellFiles);
  });

  it("keeps packages/local-installation/src/v2-esm-resolve.mjs and apps/teamhub/go.mod under 2+1 backend", () => {
    const res = classifyChangedFiles([
      "packages/local-installation/src/v2-esm-resolve.mjs",
      "apps/teamhub/go.mod",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.appBundles.backend).toEqual([
      "packages/local-installation/src/v2-esm-resolve.mjs",
      "apps/teamhub/go.mod",
    ]);
  });

  it("ignores tests and docs across both desktop shell and 2+1 app-bundle paths", () => {
    const res = classifyChangedFiles([
      "apps/desktop/src/main/updater.test.ts",
      "apps/desktop/packaging/native_bundle_test.py",
      "apps/desktop/packaging/mac/test_sign.py",
      "apps/desktop/AGENTS.md",
      "apps/desktop/README.md",
      "apps/desktop/scripts/build-steps.d.mts",
      "apps/web/src/features/wiki/AGENTS.md",
      "apps/computer/local-daemon/README.md",
      "apps/computer/local-daemon/internal/linger/localtools/local_linux_guard_test.py",
      "docs/desktop-release.md",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.appBundles.web).toEqual([]);
    expect(res.appBundles.backend).toEqual([]);
    expect(res.appBundles["node-native-deps"]).toEqual([]);
  });

  it("classifies pure web changes into 2+1 web bundle only", () => {
    const res = classifyChangedFiles([
      "apps/web/src/features/settings/account-settings-page.tsx",
      "apps/web/src/features/settings/account-settings-page.test.tsx",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.appBundles.web).toEqual([
      "apps/web/src/features/settings/account-settings-page.tsx",
    ]);
    expect(res.appBundles.backend).toEqual([]);
    expect(res.appBundles["node-native-deps"]).toEqual([]);
  });

  it("classifies pure backend and migration changes into 2+1 backend bundle only", () => {
    const res = classifyChangedFiles([
      "apps/teamhub/internal/service/room.go",
      "apps/teamhub/internal/service/room_test.go",
      "apps/teamhub/migrations/00999_add_room_note.sql",
      "apps/node-services/src/index.ts",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.appBundles.web).toEqual([]);
    expect(res.appBundles.backend).toEqual([
      "apps/teamhub/internal/service/room.go",
      "apps/teamhub/migrations/00999_add_room_note.sql",
      "apps/node-services/src/index.ts",
    ]);
    expect(res.migrations).toEqual([
      "apps/teamhub/migrations/00999_add_room_note.sql",
    ]);
  });

  it("respects nativeDepsLockChanged when pnpm-lock.yaml changes", () => {
    const unchanged = classifyChangedFiles(["pnpm-lock.yaml"], {
      nativeDepsLockChanged: false,
    });
    expect(unchanged.appBundles["node-native-deps"]).toEqual([]);

    const changed = classifyChangedFiles(["pnpm-lock.yaml"], {
      nativeDepsLockChanged: true,
    });
    expect(changed.appBundles["node-native-deps"]).toEqual(["pnpm-lock.yaml"]);
  });

  it("treats workflow scripts as advisory rather than forcing desktop mode", () => {
    const res = classifyChangedFiles([
      ".github/workflows/desktop-release.yml",
      "scripts/ci/desktop-release.sh",
    ]);
    expect(res.shellRequired).toEqual([]);
    expect(res.shellAdvisory).toEqual([
      ".github/workflows/desktop-release.yml",
      "scripts/ci/desktop-release.sh",
    ]);
  });
});

describe("linger-release skill: versioning policy", () => {
  it("parses desktop-v* and app-v* tags and ignores unrelated tags", () => {
    expect(parseReleaseTag("desktop-v0.2.2", "simplexai-labs/linger")).toEqual({
      kind: "desktop",
      tag: "desktop-v0.2.2",
      version: "0.2.2",
      prerelease: false,
    });
    expect(parseReleaseTag("app-v0.2.3-rc.1")).toEqual({
      kind: "app",
      tag: "app-v0.2.3-rc.1",
      version: "0.2.3-rc.1",
      prerelease: true,
    });
    expect(parseReleaseTag("cli-v0.2.2")).toBeNull();
    expect(parseReleaseTag("desktop-vbad")).toBeNull();
  });

  it("computes the next globally monotonic patch and ignores prereleases", () => {
    expect(computeNextPatchVersion(["0.2.2"])).toBe("0.2.3");
    expect(computeNextPatchVersion(["0.2.2", "0.2.3", "0.2.4-rc.1"])).toBe(
      "0.2.4",
    );
    expect(computeNextPatchVersion(["0.2.9", "0.2.10"])).toBe("0.2.11");
    expect(computeNextPatchVersion([])).toBe("0.1.0");
  });

  it("rejects reusing the same X.Y.Z or downgrading across desktop-v* and app-v*", () => {
    const occupied = ["0.2.1", "0.2.2", "0.2.3"];
    expect(() => validateProposedVersion("0.2.3", occupied)).toThrow(
      /already used/i,
    );
    expect(() => validateProposedVersion("0.2.2", occupied)).toThrow(
      /already used/i,
    );
    expect(() => validateProposedVersion("0.2.0", occupied)).toThrow(
      /not strictly greater/i,
    );
    expect(() => validateProposedVersion("0.2.3-rc.1", occupied)).toThrow(
      /not strictly greater/i,
    );
    expect(() => validateProposedVersion("invalid", occupied)).toThrow(
      /Invalid/,
    );
    expect(validateProposedVersion("0.2.4", occupied)).toBe("0.2.4");
    expect(validateProposedVersion("0.2.4-rc.1", occupied)).toBe("0.2.4-rc.1");
  });
});

describe("linger-release skill: SQL migration safety", () => {
  it("flags destructive DDL statements while ignoring additive DDL and SQL comments", () => {
    expect(
      hasDestructiveSql("ALTER TABLE rooms DROP COLUMN legacy_title;"),
    ).toBe(true);
    expect(hasDestructiveSql("DROP TABLE old_sessions;")).toBe(true);
    expect(
      hasDestructiveSql("ALTER TABLE users ALTER COLUMN role TYPE int;"),
    ).toBe(true);
    expect(hasDestructiveSql("TRUNCATE TABLE audit_logs;")).toBe(true);
    expect(
      hasDestructiveSql(
        "-- Never DROP TABLE here\n/* avoid DROP COLUMN */\nALTER TABLE rooms ADD COLUMN pinned_at TIMESTAMPTZ;",
      ),
    ).toBe(false);
  });
});

describe("linger-release skill: evaluateReleasePlan", () => {
  const makeStubGit = ({
    tags = ["v0.2.2"],
    diffFiles = [],
    shows = {},
    remotes = {},
    pushes = {},
  }: {
    tags?: string[];
    diffFiles?: string[];
    shows?: Record<string, string>;
    remotes?: Record<string, string>;
    pushes?: Record<string, string>;
  }) => {
    return (args: string[]) => {
      if (args[0] === "remote") {
        if (args.length === 1) return Object.keys(remotes).join("\n");
        const name = args.at(-1)!;
        return (
          (args.includes("--push") ? pushes[name] : undefined) ??
          remotes[name] ??
          ""
        );
      }
      if (args[0] === "tag") return tags.join("\n");
      if (args[0] === "rev-parse") return "deadbeef";
      if (args[0] === "diff") return diffFiles.join("\n");
      if (args[0] === "show") return shows[args[1]] ?? "";
      return "";
    };
  };

  it.each([
    ["oldwinter/linger", "v"],
    ["simplexai-labs/linger", "desktop-v"],
  ])("round-trips stable and candidate tags for %s", (repo, prefix) => {
    const upstream = repo === "simplexai-labs/linger";
    const desktop = parse(
      readFileSync(
        upstream
          ? ".github/workflows/desktop-release.yml"
          : ".github/workflows/release.yml",
        "utf8",
      ),
    );
    const app = parse(
      readFileSync(".github/workflows/app-release.yml", "utf8"),
    );
    expect(desktop.on.push.tags).toContain(prefix + "*");
    expect(app.on.push).toBeUndefined();
    expect(app.on.workflow_dispatch.inputs.channel.options).toEqual([
      "auto",
      "beta",
      "canary",
    ]);
    expect(app.env.RELEASE_REPO).toContain("github.repository");
    const script = app.jobs.plan.steps.find(
      (step: { id?: string }) => step.id === "plan",
    ).run as string;
    const parser = script.slice(
      script.indexOf("version_re="),
      script.indexOf('if [ "$channel_in"'),
    );
    for (const version of ["0.4.3", "0.4.3-rc.1"]) {
      const options = {
        repo,
        offline: true,
        version,
        changelogVersions: [],
        bundlePlan: { toBuild: [], reused: [] },
      };
      const tags = ["v0.4.2", "desktop-v0.4.2", prefix + "0.4.3-beta.1"];
      const plan = evaluateReleasePlan({
        ...options,
        gitExec: makeStubGit({ tags, diffFiles: ["apps/desktop/src/test.ts"] }),
      });
      expect(plan.sinceTag).toBe(prefix + "0.4.2");
      expect(plan.recommendedTag).toBe(prefix + version);
      expect(
        execFileSync(
          "bash",
          ["scripts/ci/desktop-release.sh", "version", plan.recommendedTag!],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              DESKTOP_TAG_PREFIX: desktop.env.DESKTOP_TAG_PREFIX ?? "",
            },
          },
        ),
      ).toContain("tag=" + prefix + version + "\nversion=" + version + "\n");
      const incremental = evaluateReleasePlan({
        ...options,
        gitExec: makeStubGit({ tags, diffFiles: ["apps/web/src/app.ts"] }),
      });
      expect(incremental.minShellVersion).toBe("0.4.2");
      expect(incremental.delivery).toBe("unified-desktop-release");
      expect(incremental.recommendedTag).toBe(prefix + version);
      if (version.includes("-")) {
        const prereleaseApp = evaluateReleasePlan({
          ...options,
          channel: "beta",
          gitExec: makeStubGit({ tags, diffFiles: ["apps/web/src/app.ts"] }),
        });
        expect(prereleaseApp.delivery).toBe("prerelease-app-bundle");
        expect(prereleaseApp.recommendedTag).toBe("app-v" + version);
        expect(
          execFileSync("bash", ["-ec", parser + 'echo "$tag"'], {
            encoding: "utf8",
            env: { INPUT_VERSION: prereleaseApp.recommendedTag! },
          }).trim(),
        ).toBe("app-v" + version);
      }
    }
  });

  it.each([
    ["oldwinter/linger", "origin", "v"],
    ["simplexai-labs/linger", "upstream", "desktop-v"],
  ])("targets only the verified remote for %s", (repo, remote, prefix) => {
    const remotes = {
      origin: "https://github.com/oldwinter/linger.git",
      upstream: "git@github.com:simplexai-labs/linger.git",
    };
    for (const version of ["0.4.3", "0.4.3-rc.1"]) {
      for (const file of ["apps/desktop/src/main.ts", "apps/web/src/app.ts"]) {
        const tag = prefix + version;
        const plan = evaluateReleasePlan({
          repo,
          version,
          offline: true,
          gitExec: makeStubGit({
            remotes,
            tags: [prefix + "0.4.2"],
            diffFiles: [file],
          }),
          changelogVersions: [],
          bundlePlan: { toBuild: ["web"], reused: [] },
        });
        const output = formatReleasePlan(plan);
        expect(plan.releaseRemote).toBe(remote);
        expect(output).toContain(
          `git fetch --no-tags ${remote} refs/heads/main`,
        );
        expect(output).toContain(`git tag ${tag} FETCH_HEAD`);
        expect(output).toContain(`git push ${remote} refs/tags/${tag}`);
        if (remote === "upstream") expect(output).not.toContain("origin");
      }
      const betaPlan = evaluateReleasePlan({
        repo,
        channel: "beta",
        version: version.includes("-") ? version : `${version}-beta.1`,
        offline: true,
        gitExec: makeStubGit({
          remotes,
          tags: [prefix + "0.4.2"],
          diffFiles: ["apps/web/src/app.ts"],
        }),
        changelogVersions: [],
        bundlePlan: { toBuild: ["web"], reused: [] },
      });
      const betaOutput = formatReleasePlan(betaPlan);
      expect(betaOutput).toContain(
        `gh workflow run app-release.yml --repo ${repo} --ref main`,
      );
      if (remote === "upstream") expect(betaOutput).not.toContain("origin");
    }
  });

  it.each([
    ["missing", {}, {}],
    [
      "wrong fetch",
      { origin: "https://github.com/oldwinter/linger" },
      { origin: "git@github.com:simplexai-labs/linger.git" },
    ],
    [
      "wrong push",
      { origin: "ssh://git@github.com/simplexai-labs/linger.git" },
      { origin: "git@github.com:oldwinter/linger.git" },
    ],
    [
      "multiple push URLs",
      { candidate: "git@github.com:simplexai-labs/linger.git" },
      {
        candidate:
          "git@github.com:simplexai-labs/linger.git\ngit@github.com:oldwinter/linger.git",
      },
    ],
    [
      "wrong host",
      { origin: "https://github.com.example.org/simplexai-labs/linger" },
      {},
    ],
  ] as const)("withholds release commands for %s", (_, remotes, pushes) => {
    for (const file of ["apps/web/src/app.ts", "apps/desktop/src/main.ts"]) {
      const result = evaluateReleasePlan({
        repo: "simplexai-labs/linger",
        offline: true,
        gitExec: makeStubGit({
          remotes,
          pushes,
          tags: ["desktop-v0.4.2"],
          diffFiles: [file],
        }),
        changelogVersions: [],
        bundlePlan: { toBuild: ["web"], reused: [] },
      });
      expect(result.releaseRemote).toBeNull();
      const output = formatReleasePlan(result);
      expect(output).toContain(
        "No verified fetch and push remote for simplexai-labs/linger",
      );
      expect(output).not.toMatch(/git (?:tag|fetch|push|pull)|gh workflow run/);
    }
  });

  it.each([
    ["oldwinter/linger", "v"],
    ["simplexai-labs/linger", "desktop-v"],
  ])(
    "keeps the manual test bridge scoped to %s without tagging",
    (repo, prefix) => {
      const version = "0.4.3-v2test.0";
      for (const trusted of [true, false]) {
        const output = evaluateReleasePlan({
          repo,
          version,
          offline: true,
          gitExec: makeStubGit({
            remotes: trusted ? { candidate: `https://github.com/${repo}` } : {},
            tags: [prefix + "0.4.2"],
            diffFiles: ["apps/desktop/src/main.ts"],
          }),
          changelogVersions: [],
          bundlePlan: { toBuild: [], reused: [] },
        });
        expect(output.recommendedTag).toBeNull();
        const text = formatReleasePlan(output);
        expect(text).not.toMatch(/git (?:tag|push)|publish=true/);
        if (trusted)
          expect(text).toContain(
            `gh workflow run desktop-release.yml --repo ${repo} --ref main -f version=${version} -f publish=false`,
          );
        else expect(text).not.toContain("gh workflow run");
      }
    },
  );

  it("targets the selected repository when a local baseline is missing", () => {
    for (const matched of [false, true]) {
      const stub = makeStubGit({
        remotes: matched
          ? { source: "ssh://git@github.com/simplexai-labs/linger.git" }
          : {},
        tags: ["desktop-v0.4.2"],
      });
      expect(() =>
        evaluateReleasePlan({
          repo: "simplexai-labs/linger",
          offline: true,
          changelogVersions: [],
          gitExec: (args: string[]) =>
            args[0] === "rev-parse" ? "" : stub(args),
        }),
      ).toThrow(
        matched
          ? /git fetch --tags source/
          : /No verified fetch and push remote for simplexai-labs\/linger/,
      );
    }
  });

  it.each(["web", "node-services"])(
    "does not recommend publishing an unchanged %s bundle for devDependencies alone",
    (app) => {
      const file = `apps/${app}/package.json`;
      const result = evaluateReleasePlan({
        offline: true,
        gitExec: makeStubGit({
          diffFiles: [file],
        }),
        changelogVersions: [],
        bundlePlan: {
          toBuild: [],
          reused: ["web", "backend", "node-native-deps"],
        },
      });
      expect(result.mode).toBe("none");
      expect(result.recommendedTag).toBeNull();
      expect(formatReleasePlan(result)).not.toContain("Next commands");
    },
  );

  it("distinguishes empty GitHub releases from lookup failures in the shell baseline CLI", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-release-gh-"));
    try {
      writeFileSync(
        path.join(dir, "gh"),
        `#!/bin/sh
[ "$1 $2 $3 $4" = "release list --repo $EXPECTED_REPO" ] || exit 77
if [ -n "$FAILURE" ]; then echo "$FAILURE" >&2; exit 1; fi
echo "$RELEASES"
`,
        { mode: 0o755 },
      );
      for (const [repo, prefix] of [
        ["oldwinter/linger", "v"],
        ["simplexai-labs/linger", "desktop-v"],
      ]) {
        const run = (releases: unknown[], failure = "") =>
          spawnSync(
            process.execPath,
            ["scripts/ci/release-policy.mjs", repo, "auto", ""],
            {
              cwd: REPO_ROOT,
              encoding: "utf8",
              env: {
                PATH: dir,
                EXPECTED_REPO: repo,
                FAILURE: failure,
                RELEASES: JSON.stringify(releases),
              },
            },
          );
        const empty = run([]);
        expect(empty.status).toBe(1);
        expect(empty.stderr).toContain("Set min_shell_version explicitly");
        for (const message of ["HTTP 401", "connection timed out"]) {
          const error = run([], message);
          expect(error.status).toBe(1);
          expect(error.stderr).toContain(message);
          expect(error.stderr).not.toContain(
            "No stable Desktop Shell baseline",
          );
        }
        expect(
          run([
            {
              tagName: prefix + "0.4.2",
              isLatest: true,
              isDraft: false,
              isPrerelease: false,
            },
          ]).stdout.trim(),
        ).toBe("0.4.2");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults to fork releases and rejects missing or unreliable shell baselines", () => {
    expect(parseArgs([]).repo).toBe("oldwinter/linger");
    expect(parseReleaseTag("desktop-v9.9.9")).toBeNull();
    expect(parseReleaseTag("v9.9.9", "simplexai-labs/linger")).toBeNull();
    const repo = "oldwinter/linger";
    for (const latestTag of [
      undefined,
      "v0.4.2-rc.1",
      "app-v0.4.2",
      "desktop-v0.4.2",
    ]) {
      expect(() => resolveMinShellVersion({ repo, latestTag })).toThrow(
        /min_shell_version/,
      );
    }
    expect(resolveMinShellVersion({ repo, latestTag: "v0.4.2" })).toBe("0.4.2");
    expect(
      resolveMinShellVersion({
        repo: "simplexai-labs/linger",
        latestTag: "desktop-v0.4.2",
      }),
    ).toBe("0.4.2");
    expect(
      resolveMinShellVersion({
        repo,
        latestTag: "v0.4.2",
        previous: { compat: { minShellVersion: "0.3.1" } },
      }),
    ).toBe("0.3.1");
    expect(resolveMinShellVersion({ repo, explicit: "0.3.2" })).toBe("0.3.2");
    expect(() =>
      evaluateReleasePlan({
        offline: true,
        gitExec: makeStubGit({ tags: [] }),
        changelogVersions: [],
      }),
    ).toThrow(/baseline/);
    const bridge = parse(
      readFileSync(".github/workflows/desktop-release.yml", "utf8"),
    ).jobs["v2-signed-test-pack"];
    expect(bridge.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(bridge.if).toContain("!inputs.publish");
    expect(bridge.if).toContain("-v2test");
    expect(bridge.uses).toBe("./.github/workflows/v2-signed-test-pack.yml");
    expect(bridge.with.base_version).toBe("${{ inputs.version }}");
  });

  it("supports the post-Step-1 state where releases.json already holds the upcoming version", () => {
    const baseOpts = {
      ref: "HEAD",
      channel: "stable",
      gitExec: makeStubGit({
        tags: ["v0.2.2"],
        diffFiles: [
          "apps/web/src/features/rooms/room-shell.tsx",
          "docs/changelog/releases.json",
        ],
      }),
      // Step 1 already merged 0.2.3 into docs/changelog/releases.json before tagging!
      changelogVersions: ["0.2.3", "0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.2",
          compat: { minShellVersion: "0.2.2" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    };

    const plan = evaluateReleasePlan(baseOpts);
    expect(plan.mode).toBe("app");
    expect(plan.delivery).toBe("unified-desktop-release");
    expect(plan.shellUpgradeRequired).toBe(false);
    expect(plan.recommendedMinShellVersion).toBe("0.2.2");
    expect(plan.recommendedVersion).toBe("0.2.3");
    expect(plan.recommendedTag).toBe("v0.2.3");
    expect(plan.hasChangelogEntry).toBe(true);
    expect(
      plan.warnings.some((w: string) =>
        w.includes("docs/changelog/releases.json"),
      ),
    ).toBe(false);

    // Passing --version 0.2.3 or 0.2.3-rc.1 must succeed before tagging.
    expect(
      evaluateReleasePlan({ ...baseOpts, version: "0.2.3" }).recommendedVersion,
    ).toBe("0.2.3");
    expect(
      evaluateReleasePlan({ ...baseOpts, version: "0.2.3-rc.1" })
        .recommendedVersion,
    ).toBe("0.2.3-rc.1");
  });

  it("recommends unified v* on stable and warns when minShellVersion trails latestDesktop", () => {
    const remotes = {
      origin: "https://github.com/oldwinter/linger.git",
      upstream: "git@github.com:simplexai-labs/linger.git",
    };
    const plan = evaluateReleasePlan({
      ref: "HEAD",
      channel: "stable",
      gitExec: makeStubGit({
        remotes,
        tags: ["v0.2.0", "app-v0.2.1", "v0.2.2"],
        diffFiles: ["apps/web/src/features/rooms/room-shell.tsx"],
      }),
      changelogVersions: ["0.2.0", "0.2.1", "0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.1",
          compat: { minShellVersion: "0.2.0" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    });

    expect(plan.mode).toBe("app");
    expect(plan.delivery).toBe("unified-desktop-release");
    expect(plan.shellUpgradeRequired).toBe(false);
    expect(plan.recommendedVersion).toBe("0.2.3");
    expect(plan.recommendedTag).toBe("v0.2.3");
    expect(plan.recommendedMinShellVersion).toBe("0.2.0");
    expect(
      plan.warnings.some(
        (w: string) =>
          w.includes("desktop-release.yml") &&
          w.includes("min_shell_version=0.2.2"),
      ),
    ).toBe(true);
    expect(
      plan.warnings.some((w: string) =>
        w.includes("docs/changelog/releases.json"),
      ),
    ).toBe(true);
    expect(formatReleasePlan(plan)).toContain(
      "UNIFIED RELEASE - 2+1 INCREMENTAL FOR EXISTING CLIENTS (v*)",
    );
    expect(formatReleasePlan(plan)).toContain("--sync-channel-stable");

    const betaPlan = evaluateReleasePlan({
      ref: "HEAD",
      repo: "simplexai-labs/linger",
      channel: "beta",
      gitExec: makeStubGit({
        remotes,
        tags: ["desktop-v0.2.2"],
        diffFiles: ["apps/web/src/features/rooms/room-shell.tsx"],
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.2",
          compat: { minShellVersion: "0.2.2" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    });
    expect(betaPlan.delivery).toBe("prerelease-app-bundle");
    expect(betaPlan.recommendedVersion).toBe("0.2.3-beta.1");
    expect(betaPlan.recommendedTag).toBe("app-v0.2.3-beta.1");
    expect(formatReleasePlan(betaPlan)).toContain(
      "gh workflow run app-release.yml",
    );
    expect(formatReleasePlan(betaPlan)).toContain("-f version=0.2.3-beta.1");

    // Passing an explicit prerelease --version must never double the suffix.
    const explicitBeta = evaluateReleasePlan({
      ref: "HEAD",
      repo: "simplexai-labs/linger",
      channel: "beta",
      version: "0.2.3-beta.2",
      gitExec: makeStubGit({
        remotes,
        tags: ["desktop-v0.2.2"],
        diffFiles: ["apps/web/src/features/rooms/room-shell.tsx"],
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.2",
          compat: { minShellVersion: "0.2.2" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    });
    expect(explicitBeta.recommendedVersion).toBe("0.2.3-beta.2");
    expect(explicitBeta.recommendedTag).toBe("app-v0.2.3-beta.2");
    expect(formatReleasePlan(explicitBeta)).not.toContain("-beta.2-beta.1");
  });

  it("matches CI auto minShellVersion when shell changed between prevMinShell and sinceTag, and marks initial unified cutover as shell upgrade required", () => {
    const plan = evaluateReleasePlan({
      ref: "HEAD",
      repo: "simplexai-labs/linger",
      channel: "stable",
      gitExec: (args: string[]) => {
        if (args[0] === "tag") return "desktop-v0.2.0\ndesktop-v0.2.2";
        if (args[0] === "rev-parse") return "deadbeef";
        if (args[0] === "diff") {
          const range = args[args.length - 1];
          if (range === "desktop-v0.2.0..HEAD") {
            return "apps/desktop/src/main/updater.ts\napps/web/src/features/rooms/room-shell.tsx";
          }
          return "apps/web/src/features/rooms/room-shell.tsx";
        }
        return "";
      },
      changelogVersions: ["0.2.0", "0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "desktop-v0.2.2",
        channelStatus: "ready",
        channelError: null,
        channelManifest: {
          appVersion: "0.2.2",
          compat: { minShellVersion: "0.2.0" },
        },
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: { toBuild: ["web"], reused: ["backend", "node-native-deps"] },
    });

    expect(plan.mode).toBe("app");
    expect(plan.delivery).toBe("unified-desktop-release");
    expect(plan.recommendedMinShellVersion).toBe("0.2.3");
    expect(plan.shellUpgradeRequired).toBe(true);
    expect(formatReleasePlan(plan)).toContain("(shell upgrade required)");
  });

  it("warns on destructive SQL migrations and distinguishes missing (404) vs errored channel probes", () => {
    const missingPlan = evaluateReleasePlan({
      ref: "HEAD",
      channel: "stable",
      gitExec: makeStubGit({
        tags: ["v0.2.2"],
        diffFiles: ["apps/teamhub/migrations/00950_drop_old.sql"],
        shows: {
          "HEAD:apps/teamhub/migrations/00950_drop_old.sql":
            "DROP TABLE obsolete_cache;",
        },
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "v0.2.2",
        channelStatus: "missing",
        channelError: null,
        channelManifest: null,
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: {
        toBuild: ["web", "backend", "node-native-deps"],
        reused: [],
      },
    });

    expect(missingPlan.mode).toBe("app");
    expect(missingPlan.recommendedMinShellVersion).toBe("0.2.3");
    expect(missingPlan.shellUpgradeRequired).toBe(true);
    expect(formatReleasePlan(missingPlan)).toContain(
      "Min Shell Version:   0.2.3 (shell upgrade required)",
    );
    expect(missingPlan.riskyMigrations).toEqual([
      "apps/teamhub/migrations/00950_drop_old.sql",
    ]);
    expect(
      missingPlan.warnings.some((w: string) =>
        w.includes("rollback_safe=false"),
      ),
    ).toBe(true);
    expect(
      missingPlan.warnings.some((w: string) =>
        w.includes("does not carry app-manifest.json yet"),
      ),
    ).toBe(true);
    expect(formatReleasePlan(missingPlan)).toContain(
      "not initialized yet (no app-manifest.json)",
    );

    const erroredPlan = evaluateReleasePlan({
      ref: "HEAD",
      channel: "stable",
      gitExec: makeStubGit({
        tags: ["v0.2.2"],
        diffFiles: ["apps/web/src/features/rooms/room-shell.tsx"],
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: true,
        latestDesktopTag: "v0.2.2",
        channelStatus: "error",
        channelError: "HTTP 502 Bad Gateway",
        channelManifest: null,
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: {
        toBuild: ["web", "backend", "node-native-deps"],
        reused: [],
      },
    });

    expect(erroredPlan.channelStatus).toBe("error");
    expect(
      erroredPlan.warnings.some((w: string) =>
        w.includes("does not carry app-manifest.json yet"),
      ),
    ).toBe(false);
    expect(
      erroredPlan.warnings.some((w: string) =>
        w.includes("HTTP 502 Bad Gateway"),
      ),
    ).toBe(true);
    expect(formatReleasePlan(erroredPlan)).toContain(
      "unavailable (HTTP 502 Bad Gateway)",
    );
  });

  it("selects desktop mode when Electron main files change and rejects reused --version", () => {
    const baseOpts = {
      ref: "HEAD",
      gitExec: makeStubGit({
        tags: ["v0.2.2", "app-v0.2.3"],
        diffFiles: [
          "apps/desktop/src/main/updater.ts",
          "apps/web/src/app/router.tsx",
        ],
      }),
      changelogVersions: ["0.2.2", "0.2.3"],
      ghState: {
        checked: false,
        latestDesktopTag: null,
        channelStatus: "skipped",
        channelError: null,
        channelManifest: null,
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: {
        toBuild: ["web", "backend", "node-native-deps"],
        reused: [],
      },
    };

    const plan = evaluateReleasePlan(baseOpts);
    expect(plan.mode).toBe("desktop");
    expect(plan.delivery).toBe("unified-desktop-release");
    expect(plan.shellUpgradeRequired).toBe(true);
    expect(plan.recommendedMinShellVersion).toBe("0.2.4");
    expect(plan.recommendedVersion).toBe("0.2.4");
    expect(plan.recommendedTag).toBe("v0.2.4");
    expect(formatReleasePlan(plan)).toContain(
      "UNIFIED RELEASE - FULL DESKTOP SHELL UPGRADE (v*)",
    );

    expect(() =>
      evaluateReleasePlan({ ...baseOpts, version: "0.2.3" }),
    ).toThrow(/already used/i);
  });

  it("reports mode=none when only docs or tests changed", () => {
    const plan = evaluateReleasePlan({
      ref: "HEAD",
      gitExec: makeStubGit({
        tags: ["v0.2.2"],
        diffFiles: [
          "docs/desktop-release.md",
          "apps/web/src/features/wiki/AGENTS.md",
          "apps/web/src/app/router.test.tsx",
        ],
      }),
      changelogVersions: ["0.2.2"],
      ghState: {
        checked: false,
        latestDesktopTag: null,
        channelStatus: "skipped",
        channelError: null,
        channelManifest: null,
        remoteTags: [],
        draftTags: [],
      },
      bundlePlan: {
        toBuild: [],
        reused: ["web", "backend", "node-native-deps"],
      },
    });

    expect(plan.mode).toBe("none");
    expect(plan.recommendedTag).toBeNull();
  });

  it("validates CLI arguments cleanly", () => {
    expect(parseArgs(["--since", "v0.2.2", "--offline", "--json"]).since).toBe(
      "v0.2.2",
    );
    expect(() => parseArgs(["--since"])).toThrow(/requires a value/);
    expect(() => parseArgs(["--channel", "nightly"])).toThrow(
      /Invalid --channel/,
    );
    expect(() => parseArgs(["--bogus"])).toThrow(/Unknown argument/);
  });

  it("detects moving a Shell file into docs/ via --no-renames in a real git repo and runs CLI --help", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-release-vitest-"));
    try {
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
      git(["init"]);
      mkdirSync(path.join(dir, "apps/desktop/src/main"), { recursive: true });
      mkdirSync(path.join(dir, "docs/changelog"), { recursive: true });
      writeFileSync(
        path.join(dir, "apps/desktop/src/main/helper.ts"),
        "export const desktopOnly = 1;\n",
      );
      writeFileSync(
        path.join(dir, "docs/changelog/releases.json"),
        JSON.stringify({ schema: 1, releases: [{ version: "0.2.2" }] }),
      );
      git(["add", "."]);
      git(["-c", "commit.gpgSign=false", "commit", "-m", "base"]);
      const since = git(["rev-parse", "HEAD"]).toString().trim();

      // Move a Shell file to docs/ — without --no-renames git diff would hide
      // the deleted apps/desktop/src/main/helper.ts path.
      git(["mv", "apps/desktop/src/main/helper.ts", "docs/helper-notes.md"]);
      git([
        "-c",
        "commit.gpgSign=false",
        "commit",
        "-m",
        "move shell file to docs",
      ]);

      const plan = evaluateReleasePlan({
        repoRoot: dir,
        since,
        version: "0.2.3",
        offline: true,
      });
      expect(plan.mode).toBe("desktop");
      expect(plan.shellRequiredFiles).toContain(
        "apps/desktop/src/main/helper.ts",
      );
      expect(plan.recommendedTag).toBe("v0.2.3");

      const helpOut = execFileSync(process.execPath, [SCRIPT_PATH, "--help"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      expect(helpOut).toContain("check-release-plan.mjs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies localmodelsTool-only distribution/*.json bumps as incremental (mode=app) without bumping minShellVersion", () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-release-localmodels-"),
    );
    try {
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
      git(["init"]);
      mkdirSync(path.join(dir, "apps/desktop/distribution"), {
        recursive: true,
      });
      mkdirSync(path.join(dir, "docs/changelog"), { recursive: true });

      const targets = [
        {
          target: "darwin-arm64",
          platform: "darwin",
          arch: "arm64",
          py: "python/bin/python3.12",
        },
        {
          target: "linux-x64",
          platform: "linux",
          arch: "x64",
          py: "python/bin/python3.12",
        },
        {
          target: "win32-x64",
          platform: "win32",
          arch: "x64",
          py: "python/python.exe",
        },
      ] as const;

      const writeDist = (kitVersion: string, kitSha: string, pgSha = "9") => {
        for (const t of targets) {
          writeFileSync(
            path.join(dir, "apps/desktop/distribution", `${t.target}.json`),
            JSON.stringify(
              {
                platform: t.platform,
                arch: t.arch,
                localmodelsTool: {
                  version: kitVersion,
                  url: `https://releases.heylinger.com/cli/localmodels/${kitVersion}/${t.target}.tgz`,
                  sha256: kitSha.repeat(64),
                  bytes: 2_189_594,
                  sourceCommit: "a".repeat(40),
                  manifestSha256: "b".repeat(64),
                  pythonRuntime: {
                    package: `@simplexai/localmodels-python-${t.target}`,
                    version: "3.12.16-r20261026.h111111111111",
                    url: `https://releases.heylinger.com/cli/localmodels/python/3.12.16-r20261026.h111111111111/${t.target}.tgz`,
                    sha256: "2".repeat(64),
                    bytes: 11_374_357,
                    manifestSha256: "c".repeat(64),
                    python: t.py,
                  },
                },
                nativeSources: [
                  {
                    target: t.target,
                    file: `native/postgres-${t.target}.tar.gz`,
                    sha256: pgSha.repeat(64),
                    bytes: 10_000_000,
                  },
                ],
              },
              null,
              2,
            ),
          );
        }
      };

      writeDist("0.2.0", "1");
      writeFileSync(
        path.join(dir, "docs/changelog/releases.json"),
        JSON.stringify({ schema: 1, releases: [{ version: "0.2.6" }] }),
      );
      git(["add", "."]);
      git(["commit", "-m", "v0.2.6 baseline"]);
      git(["tag", "desktop-v0.2.6"]);

      // Bump ONLY localmodelsTool thin kit across all 3 distribution files.
      writeDist("0.2.1", "3");
      git(["add", "."]);
      git(["commit", "-m", "bump localmodels pin to 0.2.1"]);

      const kitPlan = evaluateReleasePlan({
        repoRoot: dir,
        ghState: {
          checked: true,
          latestDesktopTag: "desktop-v0.2.6",
          channelStatus: "ready",
          channelError: null,
          channelManifest: {
            appVersion: "0.2.6",
            compat: { minShellVersion: "0.2.6" },
          },
          remoteTags: [],
          draftTags: [],
        },
        bundlePlan: {
          toBuild: [],
          external: ["localmodels"],
          reused: ["web", "backend", "node-native-deps", "localmodels-python"],
        },
      });
      expect(kitPlan.mode).toBe("app");
      expect(kitPlan.shellUpgradeRequired).toBe(false);
      expect(kitPlan.recommendedMinShellVersion).toBe("0.2.6");
      expect(kitPlan.changedByBundlePath.localmodels).toBe(3);
      expect(kitPlan.changedByBundlePath["localmodels-python"]).toBe(0);
      expect(kitPlan.exactBundlePlan.external).toEqual(["localmodels"]);

      // Changing nativeSources forces mode=desktop + shellUpgradeRequired=true.
      writeDist("0.2.1", "3", "7");
      git(["add", "."]);
      git(["commit", "-m", "bump postgres native archive"]);
      const pgPlan = evaluateReleasePlan({ repoRoot: dir, offline: true });
      expect(pgPlan.mode).toBe("desktop");
      expect(pgPlan.shellUpgradeRequired).toBe(true);
      expect(pgPlan.shellRequiredFiles).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
