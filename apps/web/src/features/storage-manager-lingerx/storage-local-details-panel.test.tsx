// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhA11y from "@/i18n/locales/lingerx/storage-local-details-a11y.zh-CN.json";
import zhStorage from "@/i18n/locales/lingerx/storage-manager.zh-CN.json";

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
          ? zhStorage.storageManager.dirContextViewsExpert
          : "Context views",
      );
      expect(section.textContent).toContain(
        language === "zh-CN"
          ? zhStorage.storageManager.dirTaskWorkspacesExpert
          : "Task workspaces",
      );
      expect(section.textContent).toContain(
        language === "zh-CN"
          ? zhA11y.storageLocalDetailsA11y.unknownContextExpert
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
      expect(folderButtons).toHaveLength(2);
      expect(modelLinks).toHaveLength(2);
      expect(
        new Set(folderButtons.map((button) => button.ariaLabel)).size,
      ).toBe(2);
      expect(new Set(modelLinks.map((link) => link.ariaLabel)).size).toBe(2);
      expect(folderButtons.map((button) => button.ariaLabel)).toEqual(
        language === "zh-CN"
          ? [
              zhA11y.storageLocalDetailsA11y.openFolderFor.replace(
                "{title}",
                zhStorage.storageManager.dirLocalModelsExpert,
              ),
              zhA11y.storageLocalDetailsA11y.openFolderFor.replace(
                "{title}",
                zhStorage.storageManager.dirLocalSpeechExpert,
              ),
            ]
          : [
              "Open folder for Local AI models (runtime/localmodels)",
              "Open folder for Local speech packs (local-speech)",
            ],
      );
      expect(modelLinks.map((link) => link.ariaLabel)).toEqual(
        language === "zh-CN"
          ? [
              zhA11y.storageLocalDetailsA11y.manageModelsFor.replace(
                "{title}",
                zhStorage.storageManager.dirLocalModelsExpert,
              ),
              zhA11y.storageLocalDetailsA11y.manageModelsFor.replace(
                "{title}",
                zhStorage.storageManager.dirLocalSpeechExpert,
              ),
            ]
          : [
              "Manage models for Local AI models (runtime/localmodels)",
              "Manage models for Local speech packs (local-speech)",
            ],
      );

      fireEvent.click(folderButtons[0]!);
      fireEvent.click(folderButtons[1]!);
      expect(onOpenFolder).toHaveBeenNthCalledWith(1, "localModels");
      expect(onOpenFolder).toHaveBeenNthCalledWith(2, "logs");
    },
  );
});
