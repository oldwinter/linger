// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import type { DesktopStorageSummary } from "./storage-manager-client";
import { StorageLocalDetailsPanel } from "./storage-local-details-panel";

const MB = 1024 * 1024;

function makeSummary(): DesktopStorageSummary {
  return {
    scannedAtMs: 1_798_286_400_000,
    cached: false,
    disk: {
      available: true,
      totalBytes: 100 * MB,
      freeBytes: 40 * MB,
      availableBytes: 40 * MB,
      usedBytes: 60 * MB,
    },
    totalLingerBytes: 20 * MB,
    totalReclaimableBytes: 0,
    daemonStatus: "online",
    activeOperationsCount: 0,
    buckets: {
      libraryBytes: 0,
      assistantsBytes: 0,
      modelsBytes: 20 * MB,
      databaseBackupsBytes: 0,
      logsPreviewsBytes: 0,
      reclaimableBytes: 0,
      userWorkspaceBytes: 0,
    },
    entries: [
      {
        key: "local_models",
        bucket: "models",
        source: "desktop",
        bytes: 12 * MB,
        reclaimableBytes: 0,
        entryCount: 2,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/demo/.lingerx/runtime/localmodels",
        openFolderTarget: "localModels",
      },
      {
        key: "local_speech",
        bucket: "models",
        source: "desktop",
        bytes: 8 * MB,
        reclaimableBytes: 0,
        entryCount: 1,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/demo/.lingerx/runtime/local-speech",
        openFolderTarget: "logs",
      },
      {
        key: "daemon_local_models",
        bucket: "models",
        source: "daemon",
        bytes: 10 * MB,
        reclaimableBytes: 0,
        entryCount: 2,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/demo/.lingerx/daemon/localmodels",
        openFolderTarget: "localModels",
      },
      {
        key: "future_backend_entry",
        bucket: "models",
        source: "desktop",
        bytes: 1 * MB,
        reclaimableBytes: 0,
        entryCount: 1,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/demo/.lingerx/future-backend-entry",
      },
    ],
    daemonContexts: [
      {
        id: "ctx-known",
        category: "context_views",
        label: "Planning context",
        bytes: 3 * MB,
        reclaimableBytes: 0,
        active: true,
        updatedAtMs: 1_798_286_400_000,
      },
      {
        id: "ctx-task",
        category: "task_workspaces",
        label: "Build task",
        bytes: 2 * MB,
        reclaimableBytes: 0,
        active: false,
        updatedAtMs: 1_798_286_400_000,
      },
      {
        id: "ctx-unknown",
        category: "future_backend_category",
        label: "Future context",
        bytes: 1 * MB,
        reclaimableBytes: 0,
        active: false,
        updatedAtMs: 1_798_286_400_000,
      },
    ],
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("StorageLocalDetailsPanel", () => {
  it.each(["en", "zh-CN"] as const)(
    "localizes daemon context categories in %s without raw backend keys",
    async (language) => {
      await setLanguage(language);

      render(
        <MemoryRouter>
          <StorageLocalDetailsPanel
            desktopSummary={makeSummary()}
            isDesktopAvailable
            mode="expert"
            onOpenFolder={vi.fn(async () => undefined)}
            openingTarget={null}
            tenantId="tenant-demo"
          />
        </MemoryRouter>,
      );

      const section = screen.getByTestId("storage-local-contexts-section");
      expect(section.textContent).toContain(
        language === "zh-CN"
          ? "\u4e0a\u4e0b\u6587\u5de5\u4f5c\u89c6\u56fe (context-views)"
          : "Context views",
      );
      expect(section.textContent).toContain(
        language === "zh-CN"
          ? "\u4efb\u52a1\u5de5\u4f5c\u533a (task-workspaces)"
          : "Task workspaces",
      );
      expect(section.textContent).toContain(
        language === "zh-CN"
          ? "\u5176\u4ed6\u52a9\u624b\u76ee\u5f55"
          : "Other helper folder",
      );
      expect(section.textContent).not.toMatch(
        /context_views|task_workspaces|future_backend_category/,
      );
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "scopes repeated folder and model actions to their target title in %s",
    async (language) => {
      await setLanguage(language);
      const onOpenFolder = vi.fn(async () => undefined);

      render(
        <MemoryRouter>
          <StorageLocalDetailsPanel
            desktopSummary={makeSummary()}
            isDesktopAvailable
            mode="expert"
            onOpenFolder={onOpenFolder}
            openingTarget={null}
            tenantId="tenant-demo"
          />
        </MemoryRouter>,
      );

      const folderButtons = screen.getAllByTestId(/storage-open-folder-/u);
      const modelLinks = screen.getAllByRole("link");
      expect(folderButtons).toHaveLength(3);
      expect(modelLinks).toHaveLength(3);
      expect(
        new Set(folderButtons.map((button) => button.ariaLabel)).size,
      ).toBe(folderButtons.length);
      expect(new Set(modelLinks.map((link) => link.ariaLabel)).size).toBe(
        modelLinks.length,
      );
      const openFolderPrefix =
        language === "zh-CN" ? "\u6253\u5f00\u6587\u4ef6\u5939" : "Open folder";
      const manageModelsPrefix =
        language === "zh-CN"
          ? "\u524d\u5f80\u6a21\u578b\u7ba1\u7406"
          : "Manage models";
      for (const button of folderButtons) {
        expect(button.ariaLabel).toMatch(new RegExp(`^${openFolderPrefix}`));
      }
      for (const link of modelLinks) {
        expect(link.ariaLabel).toMatch(new RegExp(`^${manageModelsPrefix}`));
      }
      if (language === "zh-CN") {
        expect(folderButtons.map((button) => button.ariaLabel)).toEqual([
          "\u6253\u5f00\u6587\u4ef6\u5939\uff1a\u672c\u5730\u6a21\u578b\u76ee\u5f55 (runtime/localmodels) \u00b7 \u684c\u9762\u7aef",
          "\u6253\u5f00\u6587\u4ef6\u5939\uff1a\u672c\u5730\u6a21\u578b\u76ee\u5f55 (runtime/localmodels) \u00b7 \u672c\u673a\u670d\u52a1",
          "\u6253\u5f00\u6587\u4ef6\u5939\uff1a\u672c\u5730\u8bed\u97f3\u8bc6\u522b\u76ee\u5f55 (local-speech)",
        ]);
        expect(modelLinks.map((link) => link.ariaLabel)).toEqual([
          "\u524d\u5f80\u6a21\u578b\u7ba1\u7406\uff08\u672c\u5730\u6a21\u578b\u76ee\u5f55 (runtime/localmodels) \u00b7 \u684c\u9762\u7aef\uff09",
          "\u524d\u5f80\u6a21\u578b\u7ba1\u7406\uff08\u672c\u5730\u6a21\u578b\u76ee\u5f55 (runtime/localmodels) \u00b7 \u672c\u673a\u670d\u52a1\uff09",
          "\u524d\u5f80\u6a21\u578b\u7ba1\u7406\uff08\u672c\u5730\u8bed\u97f3\u8bc6\u522b\u76ee\u5f55 (local-speech)\uff09",
        ]);
      }

      fireEvent.click(folderButtons[0]!);
      fireEvent.click(folderButtons[1]!);
      expect(onOpenFolder).toHaveBeenNthCalledWith(1, "localModels");
      expect(onOpenFolder).toHaveBeenNthCalledWith(2, "localModels");
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "keeps Simple mode localized and path-free for duplicate model entries in %s",
    async (language) => {
      await setLanguage(language);

      render(
        <MemoryRouter>
          <StorageLocalDetailsPanel
            desktopSummary={makeSummary()}
            isDesktopAvailable
            mode="simple"
            onOpenFolder={vi.fn(async () => undefined)}
            openingTarget={null}
            tenantId="tenant-demo"
          />
        </MemoryRouter>,
      );

      const panel = screen.getByTestId("storage-local-details-panel");
      expect(panel.textContent).toContain(
        language === "zh-CN" ? "\u5176\u4ed6\u76ee\u5f55" : "Other folder",
      );
      expect(panel.textContent).not.toMatch(
        /local_models|daemon_local_models|future_backend_entry|\/Users\/demo\//,
      );
      expect(screen.queryAllByTestId(/storage-open-folder-/u)).toHaveLength(0);
      const modelLinks = screen.getAllByRole("link");
      expect(modelLinks).toHaveLength(3);
      expect(new Set(modelLinks.map((link) => link.ariaLabel)).size).toBe(
        modelLinks.length,
      );
      const manageModelsPrefix =
        language === "zh-CN"
          ? "\u524d\u5f80\u6a21\u578b\u7ba1\u7406"
          : "Manage models";
      for (const link of modelLinks) {
        expect(link.ariaLabel).toMatch(new RegExp(`^${manageModelsPrefix}`));
      }
    },
  );

  it("normalizes omitted or non-finite entryCount and activeCount in Expert mode", () => {
    const summary = makeSummary();
    const mutatedEntry = {
      ...summary.entries[0]!,
      activeCount: Number.POSITIVE_INFINITY,
    } as Record<string, unknown>;
    delete mutatedEntry.entryCount;

    render(
      <MemoryRouter>
        <StorageLocalDetailsPanel
          desktopSummary={{
            ...summary,
            entries: [
              mutatedEntry as unknown as DesktopStorageSummary["entries"][number],
            ],
          }}
          isDesktopAvailable
          mode="expert"
          onOpenFolder={vi.fn(async () => undefined)}
          openingTarget={null}
          tenantId="tenant-demo"
        />
      </MemoryRouter>,
    );

    const row = screen.getByTestId("storage-local-entry-local_models");
    expect(row.textContent).toContain("0 files");
    expect(row.textContent).not.toMatch(/\{count\}|null|NaN|Infinity|\u221e/);
  });
});
