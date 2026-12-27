// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubScheduledRoutine } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import RoutineDialogContent from "./routine-dialog-content";

const ROOM_ID = "room-grace-presets";
const TENANT_ID = "tenant-grace-presets";
const zhRoutines = zhCN.routines;

function makeRoutine(): TeamHubScheduledRoutine {
  return {
    id: "routine-grace-presets",
    room_id: ROOM_ID,
    created_by_actor_id: "actor-human",
    name: "Grace preset test",
    instruction: "Check the status",
    cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    enabled: true,
    revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  };
}

function renderDialog() {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);

  render(
    <QueryClientProvider client={queryClient}>
      <AirgapProvider initialState={{ available: true, enabled: false }}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoutineDialogContent
            accountId={runtime.seed.identity.account.id}
            client={runtime.client}
            mentionOptions={[]}
            onClose={() => undefined}
            onSaved={async () => undefined}
            roomId={ROOM_ID}
            routine={makeRoutine()}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </AirgapProvider>
    </QueryClientProvider>,
  );
}

function openGracePresets() {
  fireEvent.click(screen.getByTestId("routine-advanced-toggle"));
  return screen.getByTestId("routine-advanced-section");
}

afterEach(() => resetLanguageForTest());

describe("RoutineDialog grace presets", () => {
  it("renders Chinese unit labels and updates the selected value", async () => {
    await setLanguage("zh-CN");
    renderDialog();

    const advanced = openGracePresets();
    const input = within(advanced).getByLabelText(
      zhRoutines.missedRunGraceLabel,
    );
    const labels = [
      zhRoutines.minutesShort.replace("{count}", "15"),
      zhRoutines.hoursShort.replace("{count}", "1"),
      zhRoutines.hoursShort.replace("{count}", "6"),
    ];

    expect(
      labels.every((label) =>
        within(advanced).getByRole("button", { name: label }),
      ),
    ).toBe(true);
    expect(within(advanced).queryByRole("button", { name: "15m" })).toBeNull();
    expect(within(advanced).queryByRole("button", { name: "1h" })).toBeNull();
    expect(within(advanced).queryByRole("button", { name: "6h" })).toBeNull();

    for (const [value, label] of [
      ["15", labels[0]!],
      ["60", labels[1]!],
      ["360", labels[2]!],
    ] as const) {
      const button = within(advanced).getByRole("button", { name: label });
      fireEvent.click(button);
      expect(input).toHaveValue(Number(value));
      expect(button).toHaveAttribute("aria-pressed", "true");
    }
  });

  it("renders concise English labels and preserves the default preset", () => {
    renderDialog();

    const advanced = openGracePresets();
    const input = within(advanced).getByLabelText("Missed-run grace (minutes)");
    const none = within(advanced).getByRole("button", { name: "Default" });

    for (const [value, label] of [
      ["15", "15m"],
      ["60", "1h"],
      ["360", "6h"],
    ] as const) {
      const button = within(advanced).getByRole("button", { name: label });
      fireEvent.click(button);
      expect(input).toHaveValue(Number(value));
      expect(button).toHaveAttribute("aria-pressed", "true");
    }

    fireEvent.click(none);
    expect(input).toHaveValue(null);
    expect(none).toHaveAttribute("aria-pressed", "true");
  });
});
