import { describe, expect, it } from "vitest";

import {
  CI_KEYS,
  EVERYTHING_PATHS,
  formatPlan,
  planChecks,
  planFromBase,
  planFromList,
  readWorkspace,
} from "./check-plan.mjs";

const workspace = readWorkspace();
const local = (changed: string[] | "ALL") =>
  formatPlan(planChecks(changed, workspace), "make").split(" ");
const ci = (changed: string[]) =>
  Object.fromEntries(
    formatPlan(planChecks(changed, workspace), "github")
      .split("\n")
      .map((line) => line.split("=")),
  );
const allLocal = formatPlan(planChecks("ALL", {}), "make").split(" ");

describe("CI outputs", () => {
  // One path per alternative of the regexes the CI changes job used before
  // it read this plan; each must still select its key.
  const previousRegexExamples: Record<string, string[]> = {
    web: [
      "apps/web/src/main.tsx",
      "packages/service-kit/src/index.ts",
      "contracts/generated/typescript/src/index.ts",
    ],
    "node-services": [
      "apps/node-services/src/main.ts",
      "apps/teamhub-cli/src/main.ts",
      "apps/computer/local-daemon/internal/permission/action.go",
      "apps/teamhub/internal/permissionreview/service.go",
      "apps/teamhub/internal/typedcard/decision_runtime_permission.go",
      "packages/document-model/src/index.ts",
      "contracts/runner-gateway/envelope.schema.json",
      "scripts/test-fixtures/example.mjs",
    ],
    packages: [
      "packages/document-model/src/index.ts",
      "contracts/generated/typescript/src/index.ts",
      "contracts/fixtures/example.json",
    ],
    "voice-runtime": [
      "apps/voice-runtime/src/main.ts",
      "packages/service-kit/src/index.ts",
      "contracts/generated/typescript/src/index.ts",
    ],
    "teamhub-cli": [
      "apps/teamhub-cli/src/main.ts",
      "packages/service-kit/src/index.ts",
      "contracts/openapi/teamhub-agent-api/openapi.yaml",
    ],
    "chrome-extension": ["apps/chrome-extension/src/background.ts"],
    installer: [
      "apps/linger-installer/src/main.ts",
      "packages/local-installation/src/index.ts",
      "contracts/generated/typescript/src/index.ts",
    ],
    desktop: [
      "apps/desktop/src/main/index.ts",
      "apps/computer/local-daemon/go.mod",
      "apps/computer/package.json",
      "apps/teamhub/internal/mobilegateway/allowlist.go",
      "packages/local-installation/src/index.ts",
      "contracts/generated/typescript/src/index.ts",
    ],
    contracts: ["contracts/openapi/components/example.yaml"],
    "node-services": [
      "apps/node-services/src/main.ts",
      "apps/teamhub-cli/src/main.ts",
      "packages/service-kit/src/index.ts",
      "contracts/generated/typescript/src/index.ts",
      "contracts/runner-gateway/fixtures/example.json",
      "apps/teamhub/internal/typedcard/decisions.go",
      "apps/teamhub/internal/permissionreview/service.go",
    ],
    teamhub: [
      "apps/teamhub/internal/app/app.go",
      "skills/builtin/catalog.yaml",
      "contracts/generated/go/teamhub/types.go",
      "contracts/fixtures/example.json",
      ".golangci.yml",
      "Makefile",
      ".github/workflows/ci.yml",
    ],
    relay: [
      "apps/relay/cmd/relay/main.go",
      "apps/relay/internal/push/push.go",
      "contracts/mobile-session/example.json",
      ".golangci.yml",
      "Makefile",
      ".github/workflows/ci.yml",
    ],
    "companion-cloud": [
      "services/companion-cloud/cmd/companion-cloud/main.go",
      "services/companion-cloud/internal/compliance/isolation_test.go",
      "services/companion-cloud/go.mod",
      "Makefile",
      ".github/workflows/ci.yml",
    ],
    "computer-go": [
      "apps/computer/package.json",
      "apps/computer/tools/pi-mcp.mjs",
      "apps/computer/tests/computer-tools.test.ts",
      "pnpm-lock.yaml",
      "apps/computer/local-daemon/internal/daemon/daemon.go",
      "apps/computer/run-test.sh",
      "contracts/generated/go/runnergateway/types.go",
      "contracts/runner-gateway/fixtures/example.json",
      "scripts/computer-tool-bundle.mjs",
      "scripts/managed-tools-install.mjs",
      "scripts/local-computer-node-distributions.mjs",
      "scripts/test-fixtures/managed-tools-fixture.mjs",
      "Makefile",
      ".github/workflows/ci.yml",
    ],
    "teamhub-migrations": [
      "apps/teamhub/cmd/migrate/main.go",
      "apps/teamhub/migrations/00898_voice_settings.sql",
      "apps/teamhub/internal/platform/migrations/migrations.go",
      "apps/teamhub/tests/integration/fresh_postgres_migration_test.go",
      "apps/teamhub/tests/integration/local_plugin_migration_test.go",
      "apps/teamhub/internal/store/queries/im_channels.sql",
      "apps/teamhub/tests/integration/repository_path_test.go",
      "apps/teamhub/tests/testsupport/database/control.go",
      "apps/teamhub/scripts/with-test-database.sh",
      "apps/teamhub/go.mod",
      ".github/workflows/ci.yml",
    ],
    "p0-agent-runtime": [
      "scripts/ci/p0-agent-runtime-gate.sh",
      "scripts/ci/test-upgrade-resume-live.mjs",
      "scripts/ci/test-upgrade-resume-live.test.ts",
      "apps/node-services/tests/agent/runner-gateway/p0-daemon-build.ts",
      "apps/node-services/tests/agent/runner-gateway/upgrade-resume-e2e.test.ts",
      ".github/workflows/p0-agent-runtime-gate.yml",
    ],
    tear: [
      "apps/chrome-extension/src/connection-broker.tear.ts",
      "apps/desktop/src/main/companion/pairing.tear.ts",
      "apps/node-services/src/agent/runner-gateway/local-mcp-relay.tear.ts",
      "apps/voice-runtime/src/turn-controller.tear.ts",
      "apps/web/src/features/rooms/chat/voice-mode/voice-mode-controller.tear.ts",
      "packages/local-installation/src/download.tear.ts",
      "evolution/guards/run-tear-suite.mjs",
      "apps/computer/src/nested/deep/model.tear.ts",
    ],
    formal: [
      ".agents/skills/document-durability/DocumentDurability.tla",
      ".agents/skills/quiet-wake-delivery/QuietWakeDelivery.cfg",
      ".agents/skills/inferencepool-quotamath-gobra/mutations.json",
      "scripts/formal/formal-gate.mjs",
      "scripts/formal/tla-ts/models/pressureCooldown.tla.ts",
      "evolution/guards/run-tear-suite.mjs",
      "apps/node-services/src/document/realtime-admission.tear.ts",
      "apps/web/src/features/rooms/chat/example.system.ts",
      "apps/computer/local-daemon/internal/privacy/proxy.go",
      "apps/teamhub/internal/enterprise/inferencepool/quotamath/quotamath.go",
      "apps/teamhub/internal/reminder/quiet_wake.go",
      "apps/computer/local-daemon/internal/runcommunication/client.go",
      "apps/node-services/src/agent/runner-gateway/model-queue.ts",
      "apps/web/src/features/library/use-my-documents-uploads.ts",
    ],
  };
  const nodeEverything = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".npmrc",
    ".node-version",
    "patches/example.patch",
    "eslint.config.mjs",
    "tsconfig.base.json",
    "vitest.config.ts",
    "Makefile",
    ".github/actions/setup/action.yml",
  ];
  const nodeKeys = [
    "web",
    "node-services",
    "packages",
    "voice-runtime",
    "teamhub-cli",
    "chrome-extension",
    "installer",
    "desktop",
    "contracts",
    "tear",
    "teamhub-launcher-go",
  ];

  it("lists the CI output keys", () => {
    expect([...CI_KEYS].sort()).toEqual(
      [
        ...nodeKeys,
        "formal",
        "relay",
        "companion-cloud",
        "teamhub",
        "computer-go",
        "teamhub-migrations",
        "p0-agent-runtime",
      ].sort(),
    );
  });

  it("triggers p0-agent-runtime on a single-file edit to scripts/ci/p0-agent-runtime-gate.sh", () => {
    const outputs = ci(["scripts/ci/p0-agent-runtime-gate.sh"]);
    expect(outputs["p0-agent-runtime"]).toBe("true");
    expect(outputs["computer-go"]).toBe("false");
    expect(outputs["node-services"]).toBe("false");
    expect(outputs["teamhub-cli"]).toBe("false");
  });

  for (const [key, paths] of Object.entries(previousRegexExamples)) {
    for (const file of paths) {
      it(`${file} selects ${key}`, () => {
        expect(ci([file])[key]).toBe("true");
      });
    }
  }

  for (const file of nodeEverything) {
    it(`${file} selects every Node key`, () => {
      const outputs = ci([file]);
      for (const key of nodeKeys) expect(outputs[key]).toBe("true");
    });
  }

  it("selects nothing for an unrelated path", () => {
    expect(Object.values(ci(["README.md"]))).toEqual(
      CI_KEYS.map(() => "false"),
    );
  });

  it("scopes Relay changes to check (relay) and check-relay", () => {
    const outputs = ci(["apps/relay/internal/push/push.go"]);
    expect(outputs.relay).toBe("true");
    expect(outputs.teamhub).toBe("false");
    expect(outputs.web).toBe("false");
    expect(local(["apps/relay/internal/push/push.go"])).toEqual([
      "check-repository",
      "check-docs",
      "check-ratchets",
      "check-relay",
    ]);
  });

  it("scopes Companion Cloud changes to check (companion-cloud) and check-companion-cloud", () => {
    const outputs = ci([
      "services/companion-cloud/internal/compliance/isolation_test.go",
    ]);
    expect(outputs["companion-cloud"]).toBe("true");
    expect(outputs.relay).toBe("false");
    expect(outputs.teamhub).toBe("false");
    expect(outputs.web).toBe("false");
    expect(
      local(["services/companion-cloud/internal/compliance/isolation_test.go"]),
    ).toEqual([
      "check-repository",
      "check-docs",
      "check-ratchets",
      "check-companion-cloud",
    ]);
  });

  it("scopes Node Services changes to check (node-services)", () => {
    const outputs = ci(["apps/node-services/src/main.ts"]);
    expect(outputs["node-services"]).toBe("true");
    expect(outputs.teamhub).toBe("false");
    expect(outputs.web).toBe("false");
    expect(outputs.desktop).toBe("false");
    expect(outputs.packages).toBe("false");
    expect(outputs.relay).toBe("false");
  });

  it("skips the fresh migration job for other TeamHub changes", () => {
    const outputs = ci(["apps/teamhub/internal/app/app.go"]);
    expect(outputs.teamhub).toBe("true");
    expect(outputs["teamhub-migrations"]).toBe("false");
    expect(outputs["node-services"]).toBe("false");
  });

  it("keeps a nested package.json out of the everything set", () => {
    const outputs = ci(["apps/teamhub/package.json"]);
    expect(outputs.teamhub).toBe("true");
    expect(outputs.web).toBe("false");
  });

  it("triggers p0-agent-runtime CI gate for P0 gate scripts including p0-agent-runtime-local-smoke.mjs", () => {
    for (const file of [
      "scripts/ci/p0-agent-runtime-gate.sh",
      "scripts/ci/p0-agent-runtime-local-smoke.mjs",
      "scripts/ci/test-upgrade-resume-live.mjs",
      "scripts/ci/test-upgrade-resume-live.test.ts",
    ]) {
      const outputs = ci([file]);
      expect(
        outputs["p0-agent-runtime"],
        `expected p0-agent-runtime for ${file}`,
      ).toBe("true");
      expect(outputs.web).toBe("false");
      expect(outputs.teamhub).toBe("false");
      expect(outputs["node-services"]).toBe("false");
    }
  });

  it("runs the daemon-backed import suite for changes on either side", () => {
    for (const file of [
      "apps/desktop/src/main/local-plugins.ts",
      "apps/desktop/src/main/local-plugins.test.ts",
      "apps/desktop/src/main/plugin-manifest.ts",
      "apps/desktop/src/main/plugin-archive.ts",
      "apps/computer/local-daemon/internal/plugins/manifest.go",
    ]) {
      expect(ci([file])["computer-go"], file).toBe("true");
      expect(local([file]), file).toContain("check-computer");
    }
    expect(ci(["apps/desktop/src/main/index.ts"])["computer-go"]).toBe("false");
  });
});

describe("local plan", () => {
  it("runs TeamHub and ratchets for a TeamHub change", () => {
    expect(local(["apps/teamhub/internal/app/app.go"])).toEqual([
      "check-repository",
      "check-docs",
      "check-ratchets",
      "check-teamhub",
    ]);
  });

  it("follows workspace dependencies from packages/service-kit", () => {
    expect(local(["packages/service-kit/src/index.ts"])).toEqual([
      "check-repository",
      "check-docs",
      "check-ratchets",
      "check-packages",
      "check-voice-runtime",
      "check-teamhub-cli",
      "check-installer",
      "check-desktop",
      "check-scripts-fast",
      "check-windows-console-spawns",
      "check-web",
      "check-node-services",
      "check-computer",
    ]);
  });

  it("runs the Daemon process test for any Node Services change", () => {
    expect(
      local(["apps/node-services/src/agent/agent-features/compose.ts"]),
    ).toEqual([
      "check-repository",
      "check-docs",
      "check-ratchets",
      "check-scripts-fast",
      "check-windows-console-spawns",
      "check-node-services",
      "check-computer",
    ]);
  });

  it("runs check-packages and its dependents for packages/local-installation", () => {
    expect(local(["packages/local-installation/src/index.ts"])).toEqual([
      "check-repository",
      "check-docs",
      "check-ratchets",
      "check-packages",
      "check-installer",
      "check-desktop",
      "check-scripts-fast",
      "check-windows-console-spawns",
    ]);
    expect(ci(["packages/local-installation/src/index.ts"])).toMatchObject({
      packages: "true",
      installer: "true",
      desktop: "true",
      web: "false",
      "node-services": "false",
      "teamhub-cli": "false",
    });
  });

  it("scopes packages/document-model to the apps that actually depend on it", () => {
    expect(ci(["packages/document-model/src/index.ts"])).toMatchObject({
      packages: "true",
      web: "true",
      "node-services": "true",
      installer: "false",
      desktop: "false",
      "teamhub-cli": "false",
    });
  });

  it("includes the TeamHub CLI that Node Services depends on", () => {
    expect(local(["apps/teamhub-cli/src/main.ts"])).toContain(
      "check-node-services",
    );
  });

  it("includes the Pi extension whose text a Node Services test reads", () => {
    expect(local(["apps/computer/tools/pi-mcp.mjs"])).toContain(
      "check-node-services",
    );
    expect(local(["apps/computer/tools/browser.mjs"])).not.toContain(
      "check-node-services",
    );
  });

  it("runs every check for each everything-set path", () => {
    for (const prefix of EVERYTHING_PATHS) {
      const file = prefix.endsWith("/") ? `${prefix}x` : prefix;
      expect(local([file])).toEqual(allLocal);
      expect(planChecks([file], workspace).all).toBe(true);
    }
  });

  it("never runs the CI-only computer Go, tear, or formal targets locally", () => {
    expect(allLocal).not.toContain("check-computer-go");
    expect(allLocal).not.toContain("check-tear");
    expect(allLocal).not.toContain("check-formal");
    expect(local(["apps/computer/local-daemon/go.mod"])).toContain(
      "check-computer",
    );
  });

  it("plans a mixed change set", () => {
    expect(
      local([
        "apps/web/src/x.ts",
        "apps/node-services/src/agent/runner-gateway/y.ts",
        "apps/computer/local-daemon/internal/daemon/z.go",
        "apps/desktop/src/main/a.ts",
        "packages/local-installation/src/b.ts",
      ]),
    ).toEqual([
      "check-repository",
      "check-docs",
      "check-ratchets",
      "check-packages",
      "check-installer",
      "check-desktop",
      "check-scripts-fast",
      "check-windows-console-spawns",
      "check-web",
      "check-node-services",
      "check-computer",
    ]);
  });

  it("runs only the always-on checks for a docs change", () => {
    expect(local(["docs/index.md"])).toEqual([
      "check-repository",
      "check-docs",
    ]);
  });

  it("runs check-scripts-fast for verify harness script changes", () => {
    const file = ".agents/skills/verify/scripts/verify-linger.mjs";
    expect(local([file])).toEqual([
      "check-repository",
      "check-docs",
      "check-scripts-fast",
    ]);
    expect(Object.values(ci([file]))).toEqual(CI_KEYS.map(() => "false"));
  });

  it("tests the channel helper when the guide, packaging or example changes", () => {
    for (const file of [
      "README.md",
      "bundle-channel.mjs",
      "channel-stdio.mjs",
      "channel-stdio.test.mjs",
    ]) {
      expect(local([`examples/plugins/${file}`])).toContain(
        "check-scripts-fast",
      );
    }
  });
  it("runs check-scripts-fast for verify-linger script changes", () => {
    const file =
      ".agents/skills/verify-linger/scripts/verify-network-faults.mjs";
    expect(local([file])).toEqual([
      "check-repository",
      "check-docs",
      "check-scripts-fast",
    ]);
    expect(Object.values(ci([file]))).toEqual(CI_KEYS.map(() => "false"));
  });

  it("runs check-scripts-fast for linger-release script changes", () => {
    const file = ".agents/skills/linger-release/scripts/check-release-plan.mjs";
    expect(local([file])).toEqual([
      "check-repository",
      "check-docs",
      "check-scripts-fast",
    ]);
    expect(Object.values(ci([file]))).toEqual(CI_KEYS.map(() => "false"));
  });

  it("runs check-ratchets and check-scripts-fast for linger-perf-audit and ratchet script changes", () => {
    for (const file of [
      ".agents/skills/linger-perf-audit/scripts/perf-scan.mjs",
      "scripts/ratchets/run-ratchets.mjs",
      "scripts/file-size-ratchet.mjs",
      "scripts/file-size-ratchet-baseline.json",
    ]) {
      expect(local([file]), file).toEqual([
        "check-repository",
        "check-docs",
        "check-ratchets",
        "check-scripts-fast",
      ]);
      expect(Object.values(ci([file])), file).toEqual(
        CI_KEYS.map(() => "false"),
      );
    }
  });
});

describe("formal CI routing", () => {
  it("selects formal for TLA+ specs, formal harness, tear/system models, and modeled state machines", () => {
    const formalHits = [
      ".agents/skills/cross-tenant-account-cache-isolation/CrossTenantAccountCacheIsolation.tla",
      ".agents/skills/document-durability/crosscheck/TraceDocumentDurability.tla",
      ".agents/skills/privacy-airlock-strict/PrivacyAirlockStrict.tla",
      ".agents/skills/quiet-wake-delivery/scripts/check.mjs",
      ".agents/skills/run-communication-safety/mutations.json",
      ".agents/skills/runner-operation-lifecycle/RunnerOperationLifecycle.cfg",
      ".agents/skills/inferencepool-quotamath-gobra/SKILL.md",
      ".agents/skills/future-formal-model/NewModel.tla",
      "scripts/formal/formal-gate.manifest.json",
      "scripts/formal/tlc-runner.mjs",
      "scripts/formal/tla-ts/models/retryDismiss.tla.ts",
      "scripts/formal-gate.test.ts",
      "scripts/formal-gobra-trust-gate.test.ts",
      "evolution/guards/run-tear-suite.mjs",
      "apps/web/src/features/rooms/files/artifact-preview-cache.tear.ts",
      "apps/web/src/features/rooms/files/widget.tear.tsx",
      "apps/node-services/src/agent/runner-gateway/model.system.ts",
      "apps/computer/local-daemon/internal/provider/quota_cooldown.go",
      "apps/computer/local-daemon/internal/provider/antigravity_lkg_cache.go",
      "apps/computer/local-daemon/internal/provider/account_cache_isolation_formal_trace_test.go",
      "apps/node-services/src/document/document-changes.ts",
      "apps/teamhub/internal/enterprise/inferencepool/quotamath/quotamath.go",
      "apps/teamhub/internal/enterprise/service/inference_pool_service.go",
      "apps/computer/local-daemon/internal/privacy/strict.go",
      "apps/computer/local-daemon/internal/localmodels/byok_proxy.go",
      "apps/computer/local-daemon/internal/localmodels/external_gateway_proxy.go",
      "apps/teamhub/internal/reminder/quiet_wake.go",
      "apps/teamhub/internal/store/queries/quiet_wake.sql",
      "apps/teamhub/internal/store/queries/reminder.sql",
      "apps/teamhub/internal/store/queries/thread_room.sql",
      "apps/computer/local-daemon/internal/runcommunication/client.go",
      "apps/computer/local-daemon/internal/provider/native/codex_communication.go",
      "apps/computer/local-daemon/internal/provider/native/codex_events.go",
      "apps/computer/local-daemon/internal/permission/reviewer.go",
      "apps/node-services/src/agent/runner-gateway/host-admission.ts",
      "apps/computer/local-daemon/internal/daemon/operations.go",
      "apps/web/src/features/library/library-folder-listing.tsx",
      "apps/web/src/features/library/use-my-documents-uploads.ts",
    ];
    for (const file of formalHits) {
      expect(ci([file]).formal, file).toBe("true");
    }
  });

  it("skips formal for unrelated app, docs, and non-formal skill paths", () => {
    const formalMisses = [
      "README.md",
      "docs/index.md",
      "apps/web/src/main.tsx",
      "apps/web/src/features/rooms/chat/composer.tsx",
      "apps/teamhub/internal/app/app.go",
      "apps/desktop/src/main/index.ts",
      "apps/node-services/src/main.ts",
      "apps/relay/internal/push/push.go",
      "apps/computer/local-daemon/internal/computerconfig/config.go",
      "apps/computer/local-daemon/internal/localmodels/manager.go",
      "evolution/policy.json",
      ".agents/skills/verify/scripts/verify-linger.mjs",
      ".agents/skills/linger-perf-audit/scripts/perf-scan.mjs",
    ];
    for (const file of formalMisses) {
      expect(ci([file]).formal, file).toBe("false");
    }
  });
});

describe("failures select every check", () => {
  const failingGit = () => {
    throw new Error("fatal: Not a valid object name nope");
  };

  it("on a git failure or unresolvable base", () => {
    const plan = planFromBase("nope", {
      git: failingGit,
      workspace: () => workspace,
    });
    expect(plan.all).toBe(true);
    expect(formatPlan(plan, "make").split(" ")).toEqual(allLocal);
    expect(formatPlan(plan, "scope")).toBe("all");
  });

  it("on an empty merge base", () => {
    const plan = planFromBase("main", {
      git: () => "",
      workspace: () => workspace,
    });
    expect(plan.all).toBe(true);
  });

  it("on an unreadable workspace", () => {
    const plan = planFromList("apps/web/x.ts\n", () => {
      throw new Error("ENOENT");
    });
    expect(plan.all).toBe(true);
  });

  it("for the literal ALL", () => {
    expect(planFromList("ALL\n", () => workspace).all).toBe(true);
  });

  it("reads committed, uncommitted, deleted and untracked paths", () => {
    const calls: string[][] = [];
    const git = (args: string[]) => {
      calls.push(args);
      if (args[0] === "merge-base") return "abc\n";
      if (args[0] === "diff")
        return "apps/teamhub/a.go\0apps/teamhub/gone.go\0";
      return "skills/new.md\0";
    };
    const plan = planFromBase("main", { git, workspace: () => workspace });
    expect(calls[1]).toEqual([
      "diff",
      "-z",
      "--name-only",
      "--no-renames",
      "abc",
    ]);
    expect(formatPlan(plan, "make")).toBe(
      "check-repository check-docs check-ratchets check-teamhub",
    );
  });
});
