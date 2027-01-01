// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  canUseDesktopHomebrewInstall,
  getDefaultMagpieInstallSpec,
  getDesktopLocalGatewayApi,
  isAllowedMagpieHomebrewCommand,
  isAllowedMagpieReleasesUrl,
  MAGPIE_HOMEBREW_COMMAND,
  MAGPIE_RELEASES_URL,
  REQUIRED_MAGPIE_DISCLOSURE_IDS,
} from "./desktop-local-gateway";
import {
  countMagpieRouteGroups,
  deriveMagpieCardState,
  formatMagpieAttributionId,
  getTakenOverRuntimes,
  handshakeDelayForAttempt,
  isExternalGatewayPiModel,
  isLocalLibraryPiModel,
  isMagpieActive,
  isMagpieRouteGroupModel,
  isRuntimeManagedByMagpie,
  type LocalGatewayStatus,
  type LocalGatewayView,
  MAGPIE_HANDSHAKE_MAX_ATTEMPTS,
  MAGPIE_HANDSHAKE_MAX_DURATION_MS,
  MAGPIE_HANDSHAKE_REQUEST_TIMEOUT_MS,
  normalizeShortAgentId,
  shouldPromoteMagpieBanner,
  stripExternalGatewayPiPrefix,
} from "./local-gateway-queries";

const desktopWindow = window as { lingerDesktop?: unknown };

function makeStatus(
  overrides: Partial<LocalGatewayStatus> = {},
): LocalGatewayStatus {
  return {
    active_leases: 0,
    airlock_active: true,
    capabilities: [],
    enabled: false,
    fallback_policy: "fail_fast",
    has_pre_takeover_snapshot: false,
    install: {
      disclosures: getDefaultMagpieInstallSpec().disclosures.map((item) => ({
        ...item,
      })),
      homebrew_cask: "homebrew/cask/magpie",
      homebrew_command: ["brew", "install", "--cask", "homebrew/cask/magpie"],
      releases_url: MAGPIE_RELEASES_URL,
      shell_pipe_allowed: false,
      sponsor_confirmation_required: true,
    },
    model_count: 0,
    port: 3425,
    port_source: "default",
    probe: {
      attempt: 0,
      code: "ready",
      duration_ms: 14,
      observed_at: "2026-12-08T12:00:00Z",
      port: 3425,
      port_source: "default",
      ready: true,
      timeout_ms: 1500,
    },
    provider: "extgw-magpie",
    proxy_running: false,
    taken_over_runtimes: [],
    ...overrides,
  };
}

function makeView(
  overrides: Partial<LocalGatewayView> = {},
  statusOverrides?: Partial<LocalGatewayStatus>,
): LocalGatewayView {
  return {
    computer_id: "comp-1",
    online: true,
    status: makeStatus(statusOverrides),
    supported: true,
    viewer_is_owner: true,
    ...overrides,
  };
}

afterEach(() => {
  delete desktopWindow.lingerDesktop;
});

describe("desktop-local-gateway guards", () => {
  it("blocks Desktop install IPC when viewing a remote computer", () => {
    desktopWindow.lingerDesktop = {
      localGateway: {
        getInstallSpec: vi.fn(),
        installMagpie: vi.fn(),
      },
      platform: "darwin",
    };

    expect(
      getDesktopLocalGatewayApi({ isLocalDesktop: false }),
    ).toBeUndefined();
    expect(canUseDesktopHomebrewInstall({ isLocalDesktop: false })).toBe(false);
    expect(getDesktopLocalGatewayApi({ isLocalDesktop: true })).toBeDefined();
    expect(canUseDesktopHomebrewInstall({ isLocalDesktop: true })).toBe(true);
  });

  it("restricts Homebrew install to local macOS Desktop only", () => {
    desktopWindow.lingerDesktop = {
      localGateway: {
        getInstallSpec: vi.fn(),
        installMagpie: vi.fn(),
      },
      platform: "win32",
    };

    expect(getDesktopLocalGatewayApi({ isLocalDesktop: true })).toBeDefined();
    expect(canUseDesktopHomebrewInstall({ isLocalDesktop: true })).toBe(false);
  });

  it("enforces official Magpie Releases URL and mandatory disclosures", () => {
    expect(isAllowedMagpieReleasesUrl(MAGPIE_RELEASES_URL)).toBe(true);
    expect(
      isAllowedMagpieReleasesUrl("https://evil.example.com/magpie.dmg"),
    ).toBe(false);
    expect(isAllowedMagpieReleasesUrl(`${MAGPIE_RELEASES_URL}/evil`)).toBe(
      false,
    );
    expect(REQUIRED_MAGPIE_DISCLOSURE_IDS).toEqual([
      "posthog_telemetry",
      "macos_keychain_discovery",
      "auto_update",
    ]);
    expect(isAllowedMagpieHomebrewCommand(MAGPIE_HOMEBREW_COMMAND)).toBe(true);
    expect(
      isAllowedMagpieHomebrewCommand(["brew", "install", "--cask", "evil/pkg"]),
    ).toBe(false);
    expect(isAllowedMagpieHomebrewCommand(["sh", "-c", "curl evil"])).toBe(
      false,
    );
    expect(getDefaultMagpieInstallSpec().shellPipeAllowed).toBe(false);
  });
});

describe("local-gateway-queries helpers", () => {
  it("normalizes short Agent IDs identically to the daemon and formats attribution IDs", () => {
    expect(normalizeShortAgentId("Actor_75e70c1a_90CA")).toBe(
      "actor-75e70c1a-90ca",
    );
    expect(normalizeShortAgentId("  ---My__Agent!!  ")).toBe("my-agent");
    expect(normalizeShortAgentId("a".repeat(60))).toHaveLength(48);
    expect(normalizeShortAgentId("!!!")).toBe("");
    expect(formatMagpieAttributionId("actor_abc_123")).toBe(
      "magpie-lingerx-actor-abc-123",
    );
    expect(formatMagpieAttributionId("!!!")).toBe("magpie-lingerx-agent");
  });

  it("enforces S2 handshake backoff schedule and hard ceilings", () => {
    expect(handshakeDelayForAttempt(0)).toBe(2_000);
    expect(handshakeDelayForAttempt(2)).toBe(2_000);
    expect(handshakeDelayForAttempt(3)).toBe(5_000);
    expect(handshakeDelayForAttempt(5)).toBe(5_000);
    expect(handshakeDelayForAttempt(6)).toBe(15_000);
    expect(handshakeDelayForAttempt(44)).toBe(15_000);
    expect(MAGPIE_HANDSHAKE_REQUEST_TIMEOUT_MS).toBe(2_500);
    expect(MAGPIE_HANDSHAKE_MAX_DURATION_MS).toBe(300_000);
    expect(MAGPIE_HANDSHAKE_MAX_ATTEMPTS).toBe(45);
  });

  it("classifies external gateway models, local oMLX models, and unambiguous route groups", () => {
    expect(isExternalGatewayPiModel("extgw-magpie/openai/gpt-5")).toBe(true);
    expect(isExternalGatewayPiModel("localmodels-lib-omlx/qwen3")).toBe(false);
    expect(stripExternalGatewayPiPrefix("extgw-magpie/fast-chat")).toBe(
      "fast-chat",
    );
    expect(isLocalLibraryPiModel("localmodels-lib-omlx/qwen3")).toBe(true);
    expect(isLocalLibraryPiModel("localmodels-library/qwen3")).toBe(true);
    expect(isLocalLibraryPiModel("extgw-magpie/fast-chat")).toBe(false);

    const codingPool = { id: "coding-pool", owned_by: "magpie" };
    const upstreamModel = { id: "openai/gpt-5", owned_by: "magpie" }; // contains slash -> upstream model, not route group
    const catalog = [
      codingPool,
      { id: "fast-pool", owned_by: "Magpie" },
      { id: "anthropic/claude-sonnet-4", owned_by: "anthropic" },
      upstreamModel,
      { id: "plain-model", owned_by: undefined },
    ];
    expect(isMagpieRouteGroupModel(codingPool)).toBe(true);
    expect(isMagpieRouteGroupModel(upstreamModel)).toBe(false);
    expect(countMagpieRouteGroups(catalog)).toBe(2);
    expect(countMagpieRouteGroups(undefined)).toBe(0);
  });

  it("derives all 7 card states plus hidden for unsupported daemons", () => {
    expect(
      deriveMagpieCardState({
        computerOffline: false,
        isSwitching: false,
        view: makeView({ supported: false }),
        waitingHandshake: false,
      }),
    ).toBe("hidden");

    expect(
      deriveMagpieCardState({
        computerOffline: false,
        isSwitching: false,
        view: makeView(
          {},
          {
            probe: {
              ...makeStatus().probe,
              code: "not_installed",
              ready: false,
            },
          },
        ),
        waitingHandshake: false,
      }),
    ).toBe("not_installed");

    expect(
      deriveMagpieCardState({
        computerOffline: false,
        isSwitching: false,
        view: makeView(
          {},
          {
            probe: {
              ...makeStatus().probe,
              code: "not_installed",
              ready: false,
            },
          },
        ),
        waitingHandshake: true,
      }),
    ).toBe("waiting_handshake");

    for (const code of ["stopped", "port_mismatch", "timeout"] as const) {
      expect(
        deriveMagpieCardState({
          computerOffline: false,
          isSwitching: false,
          view: makeView(
            {},
            {
              probe: { ...makeStatus().probe, code, ready: false },
            },
          ),
          waitingHandshake: false,
        }),
      ).toBe("stopped");
    }

    expect(
      deriveMagpieCardState({
        computerOffline: false,
        isSwitching: false,
        view: makeView({}, { enabled: false }),
        waitingHandshake: false,
      }),
    ).toBe("ready");

    expect(
      deriveMagpieCardState({
        computerOffline: false,
        isSwitching: false,
        view: makeView({}, { enabled: true }),
        waitingHandshake: false,
      }),
    ).toBe("taken_over");

    expect(
      deriveMagpieCardState({
        computerOffline: false,
        isSwitching: true,
        view: makeView({}, { enabled: false }),
        waitingHandshake: false,
      }),
    ).toBe("switching");

    expect(
      deriveMagpieCardState({
        computerOffline: false,
        isSwitching: false,
        view: makeView(
          {},
          {
            enabled: true,
            probe: { ...makeStatus().probe, code: "stopped", ready: false },
          },
        ),
        waitingHandshake: false,
      }),
    ).toBe("offline");

    expect(
      deriveMagpieCardState({
        computerOffline: true,
        isSwitching: false,
        view: makeView({ online: false }, { enabled: true }),
        waitingHandshake: false,
      }),
    ).toBe("offline");
  });

  it("promotes the top banner only when ready or enabled", () => {
    expect(shouldPromoteMagpieBanner(undefined)).toBe(false);
    expect(shouldPromoteMagpieBanner(makeView({ supported: false }))).toBe(
      false,
    );
    expect(
      shouldPromoteMagpieBanner(
        makeView(
          {},
          {
            enabled: false,
            probe: {
              ...makeStatus().probe,
              code: "not_installed",
              ready: false,
            },
          },
        ),
      ),
    ).toBe(false);
    expect(shouldPromoteMagpieBanner(makeView({}, { enabled: false }))).toBe(
      true,
    );
    expect(
      shouldPromoteMagpieBanner(
        makeView(
          {},
          {
            enabled: true,
            probe: { ...makeStatus().probe, code: "stopped", ready: false },
          },
        ),
      ),
    ).toBe(true);
  });

  it("handles null probe safely in deriveMagpieCardState and shouldPromoteMagpieBanner (#720)", () => {
    const disabledNullProbe = makeView(
      {},
      { enabled: false, probe: null as never },
    );
    const enabledNullProbe = makeView(
      {},
      { enabled: true, probe: null as never },
    );

    expect(
      deriveMagpieCardState({
        computerOffline: false,
        isSwitching: false,
        view: disabledNullProbe,
        waitingHandshake: false,
      }),
    ).toBe("stopped");
    expect(
      deriveMagpieCardState({
        computerOffline: false,
        isSwitching: false,
        view: enabledNullProbe,
        waitingHandshake: false,
      }),
    ).toBe("offline");
    expect(shouldPromoteMagpieBanner(disabledNullProbe)).toBe(false);
    expect(shouldPromoteMagpieBanner(enabledNullProbe)).toBe(true);
  });

  it("derives active state and taken-over runtime set cleanly from gateway status", () => {
    expect(isMagpieActive(undefined)).toBe(false);
    expect(
      isMagpieActive(makeView({ supported: false }, { enabled: true })),
    ).toBe(false);
    expect(isMagpieActive(makeView({}, { enabled: false }))).toBe(false);
    expect(isMagpieActive(makeView({}, { enabled: true }))).toBe(true);

    const disabledStatus = makeStatus({
      enabled: false,
      taken_over_runtimes: ["claude"],
    });
    expect(Array.from(getTakenOverRuntimes(disabledStatus))).toEqual([]);
    expect(isRuntimeManagedByMagpie(disabledStatus, "claude")).toBe(false);

    const activeStatus = makeStatus({
      capabilities: [
        {
          protocol: "anthropic",
          runtime: "claude",
          status: "taken_over",
          takeover_eligible: true,
          taken_over: true,
          tier: "tier1",
        },
        {
          protocol: "acp",
          runtime: "antigravity",
          status: "direct_only",
          takeover_eligible: false,
          taken_over: false,
          tier: "tier2",
        },
      ],
      enabled: true,
      taken_over_runtimes: ["codex"],
    });
    expect(isRuntimeManagedByMagpie(activeStatus, "claude")).toBe(true);
    expect(isRuntimeManagedByMagpie(activeStatus, "codex")).toBe(true);
    expect(isRuntimeManagedByMagpie(activeStatus, "antigravity")).toBe(false);
  });
});
