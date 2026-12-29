// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubTenantStorageSummary } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhStorageShard from "@/i18n/locales/lingerx/storage-manager.zh-CN.json";

import { toSafeStorageCount } from "./storage-count-format";
import { StorageLargeFilesPanel } from "./storage-large-files-panel";
import type { DesktopStorageSummary } from "./storage-manager-client";
import { StorageOverviewHeader } from "./storage-overview-header";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeInterfaceContextValue(simple: boolean) {
  return {
    simple,
    mode: simple ? ("simple" as const) : ("expert" as const),
    choose: vi.fn(),
    ComposerTools: () => null,
    rooms: [],
    pending: 0,
    busy: false,
    openSearch: vi.fn(),
    openActions: vi.fn(),
    openSettings: vi.fn(),
    createRoom: vi.fn(),
    direct: false,
    inChat: false,
  } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;
}

function makeTenantSummary(
  overrides: Partial<Record<keyof TeamHubTenantStorageSummary, unknown>> = {},
): TeamHubTenantStorageSummary {
  return {
    active_documents_count: 10,
    active_logical_bytes: 1024 * 1024,
    active_unique_bytes: 1024 * 1024,
    trash_documents_count: 0,
    trash_logical_bytes: 0,
    trash_reclaimable_bytes: 0,
    trash_snapshot_token: "snap_v1",
    owned: {
      unique_bytes: 1024 * 1024,
      logical_bytes: 1024 * 1024,
      documents_count: 10,
    },
    shared: { unique_bytes: 0, logical_bytes: 0, documents_count: 0 },
    top_large_documents: [],
    by_owner: [],
    database_size_bytes: 512 * 1024,
    ...overrides,
  } as TeamHubTenantStorageSummary;
}

function makeDesktopSummary(): DesktopStorageSummary {
  return {
    scannedAtMs: 1_798_286_400_000,
    cached: false,
    disk: {
      available: true,
      totalBytes: 512 * 1024 * 1024 * 1024,
      freeBytes: 256 * 1024 * 1024 * 1024,
      availableBytes: 256 * 1024 * 1024 * 1024,
      usedBytes: 256 * 1024 * 1024 * 1024,
    },
    totalLingerBytes: 0,
    totalReclaimableBytes: 0,
    daemonStatus: "online",
    activeOperationsCount: 0,
    buckets: {
      libraryBytes: 0,
      assistantsBytes: 0,
      modelsBytes: 0,
      databaseBackupsBytes: 0,
      logsPreviewsBytes: 0,
      reclaimableBytes: 0,
      userWorkspaceBytes: 0,
    },
    entries: [],
    daemonContexts: [],
  };
}

function renderHeader(
  simple: boolean,
  options: {
    readonly desktopSummary?: DesktopStorageSummary;
    readonly isDesktopAvailable?: boolean;
    readonly tenantSummary?: TeamHubTenantStorageSummary;
  } = {},
) {
  return render(
    <MemoryRouter>
      <InterfaceContext.Provider value={makeInterfaceContextValue(simple)}>
        <StorageOverviewHeader
          desktopSummary={options.desktopSummary}
          isDesktopAvailable={options.isDesktopAvailable ?? false}
          isRefreshing={false}
          mode="expert"
          onChangeMode={vi.fn()}
          onRefresh={vi.fn()}
          onSelectSegment={vi.fn()}
          tenantId="tenant-1"
          tenantSummary={options.tenantSummary ?? makeTenantSummary()}
        />
      </InterfaceContext.Provider>
    </MemoryRouter>,
  );
}

describe("toSafeStorageCount", () => {
  it("normalizes omitted, nullable, non-finite, negative, and fractional counts", () => {
    expect(toSafeStorageCount(undefined)).toBe(0);
    expect(toSafeStorageCount(null)).toBe(0);
    expect(toSafeStorageCount(Number.NaN)).toBe(0);
    expect(toSafeStorageCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(toSafeStorageCount(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(toSafeStorageCount(-5)).toBe(0);
    expect(Object.is(toSafeStorageCount(-0), 0)).toBe(true);
    expect(toSafeStorageCount(0)).toBe(0);
    expect(toSafeStorageCount(0.9)).toBe(0);
    expect(toSafeStorageCount(1)).toBe(1);
    expect(toSafeStorageCount(42)).toBe(42);
    expect(toSafeStorageCount(42.9)).toBe(42);
    expect(toSafeStorageCount("42" as unknown as number)).toBe(0);
  });
});

describe("StorageOverviewHeader Everyday declutter", () => {
  it("hides the nested Simple/Expert segmented toggle in Everyday Mode", () => {
    renderHeader(true);
    expect(screen.queryByTestId("storage-mode-simple")).toBeNull();
    expect(screen.queryByTestId("storage-mode-expert")).toBeNull();
  });

  it("preserves the Simple/Expert segmented toggle in Engineering Mode", () => {
    renderHeader(false);
    expect(screen.getByTestId("storage-mode-simple")).toBeVisible();
    expect(screen.getByTestId("storage-mode-expert")).toBeVisible();
  });
});

describe("StorageOverviewHeader count interpolation (#3144)", () => {
  const webCases: ReadonlyArray<{
    readonly bytes: unknown;
    readonly count: unknown;
    readonly expectedCount: string;
    readonly expectedSize: string;
    readonly label: string;
  }> = [
    {
      label: "omitted (undefined)",
      bytes: 0,
      count: undefined,
      expectedSize: "0 B",
      expectedCount: "0",
    },
    {
      label: "null",
      bytes: 0,
      count: null,
      expectedSize: "0 B",
      expectedCount: "0",
    },
    {
      label: "NaN",
      bytes: Number.NaN,
      count: Number.NaN,
      expectedSize: "0 B",
      expectedCount: "0",
    },
    {
      label: "negative",
      bytes: -10,
      count: -3,
      expectedSize: "0 B",
      expectedCount: "0",
    },
    {
      label: "Infinity",
      bytes: Number.POSITIVE_INFINITY,
      count: Number.POSITIVE_INFINITY,
      expectedSize: "0 B",
      expectedCount: "0",
    },
    {
      label: "negative zero",
      bytes: -0,
      count: -0,
      expectedSize: "0 B",
      expectedCount: "0",
    },
    {
      label: "zero",
      bytes: 0,
      count: 0,
      expectedSize: "0 B",
      expectedCount: "0",
    },
    {
      label: "one",
      bytes: 1024,
      count: 1,
      expectedSize: "1 KB",
      expectedCount: "1",
    },
    {
      label: "forty-two",
      bytes: 1024 * 1024,
      count: 42,
      expectedSize: "1 MB",
      expectedCount: "42",
    },
  ];

  it.each(["en", "zh-CN"] as const)(
    "renders normalized Web library footprint copy without raw placeholders in %s",
    async (language) => {
      await setLanguage(language);

      for (const testCase of webCases) {
        const summary = makeTenantSummary({
          active_unique_bytes: testCase.bytes,
        });
        if (testCase.count === undefined) {
          delete (summary as Record<string, unknown>).active_documents_count;
        } else {
          (summary as Record<string, unknown>).active_documents_count =
            testCase.count;
        }

        renderHeader(true, { tenantSummary: summary });

        const readout = screen.getByTestId("storage-disk-free");
        const expectedText =
          language === "zh-CN"
            ? zhStorageShard.storageManager.libraryFootprintWeb
                .replace("{size}", testCase.expectedSize)
                .replace("{count}", testCase.expectedCount)
            : `${testCase.expectedSize} across ${testCase.expectedCount} files`;

        expect(readout.textContent, testCase.label).toBe(expectedText);
        expect(readout.textContent, testCase.label).not.toMatch(
          /\{[a-zA-Z_]+\}|NaN|null|Infinity|-0/,
        );
        cleanup();
      }
    },
  );

  it("normalizes Desktop logical summary strip counts when payload fields are omitted or non-finite", () => {
    const partialSummary = makeTenantSummary({
      active_unique_bytes: 0,
      trash_reclaimable_bytes: 0,
      owned: undefined,
      shared: undefined,
    });
    delete (partialSummary as Record<string, unknown>).active_documents_count;
    (partialSummary as Record<string, unknown>).trash_documents_count =
      Number.POSITIVE_INFINITY;

    renderHeader(false, {
      desktopSummary: makeDesktopSummary(),
      isDesktopAvailable: true,
      tenantSummary: partialSummary,
    });

    const strip = screen.getByTestId("storage-logical-summary-strip");
    expect(strip.textContent).toContain("0 active files · 0 B deduplicated");
    expect(strip.textContent).toContain("Mine 0 B · Shared/Helpers 0 B");
    expect(strip.textContent).toContain("Trash is empty");
    expect(strip.textContent).not.toMatch(/\{[a-zA-Z_]+\}|NaN|null|Infinity/);
  });

  it("truncates finite positive trash_documents_count in Desktop logical summary strip", () => {
    renderHeader(false, {
      desktopSummary: makeDesktopSummary(),
      isDesktopAvailable: true,
      tenantSummary: makeTenantSummary({
        active_documents_count: 5,
        active_unique_bytes: 2048,
        trash_documents_count: 3.7,
        trash_reclaimable_bytes: 1024,
      }),
    });

    const strip = screen.getByTestId("storage-logical-summary-strip");
    expect(strip.textContent).toContain("5 active files · 2 KB deduplicated");
    expect(strip.textContent).toContain("Trash: 3 files · 1 KB reclaimable");
  });
});

describe("StorageLargeFilesPanel owner count interpolation", () => {
  it("normalizes omitted, null, and NaN documents_count in by_owner rows", () => {
    const summary = makeTenantSummary({
      by_owner: [
        {
          owner: {
            id: "actor-omitted",
            tenant_id: "tenant-1",
            kind: "human",
            display_name: "Alex",
          },
          scope: "owned",
          logical_bytes: 0,
          unique_bytes: 0,
        },
        {
          owner: {
            id: "actor-nan",
            tenant_id: "tenant-1",
            kind: "agent",
            display_name: "Helper",
          },
          scope: "shared",
          documents_count: Number.NaN,
          logical_bytes: 0,
          unique_bytes: 0,
        },
        {
          owner: {
            id: "actor-valid",
            tenant_id: "tenant-1",
            kind: "human",
            display_name: "Sam",
          },
          scope: "shared",
          documents_count: 7,
          logical_bytes: 2048,
          unique_bytes: 1024,
        },
      ],
    });

    render(
      <MemoryRouter>
        <StorageLargeFilesPanel
          busy={false}
          onBatchTrash={vi.fn(async () => true)}
          tenantId="tenant-1"
          tenantSummary={summary}
        />
      </MemoryRouter>,
    );

    const omittedRow = screen.getByTestId("storage-owner-row-actor-omitted");
    const nanRow = screen.getByTestId("storage-owner-row-actor-nan");
    const validRow = screen.getByTestId("storage-owner-row-actor-valid");

    expect(omittedRow.textContent).toContain("0 files");
    expect(omittedRow.textContent).not.toMatch(/\{count\}|null|NaN/);
    expect(nanRow.textContent).toContain("0 files");
    expect(nanRow.textContent).not.toMatch(/\{count\}|null|NaN/);
    expect(validRow.textContent).toContain("7 files");
  });
});
