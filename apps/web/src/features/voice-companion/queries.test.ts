import { describe, expect, it, vi } from "vitest";

import type { VoiceCompanionClient } from "./api";
import {
  MEETING_COACH_POLL_INTERVAL_MS,
  meetingCoachQueryOptions,
} from "./queries";

describe("meetingCoachQueryOptions", () => {
  const client = {
    getMeetingCoachState: vi.fn(),
  } as unknown as VoiceCompanionClient;

  it("polls live Meeting Coach state only while active, healthy, and foregrounded", () => {
    const options = meetingCoachQueryOptions(client, "local");
    expect(options.refetchIntervalInBackground).toBe(false);
    expect(typeof options.refetchInterval).toBe("function");

    const intervalFn = options.refetchInterval as (query: {
      state: {
        status: "pending" | "error" | "success";
        data?: { quietMode: boolean };
      };
    }) => number | false;

    expect(
      intervalFn({
        state: { status: "success", data: { quietMode: false } },
      }),
    ).toBe(MEETING_COACH_POLL_INTERVAL_MS);

    expect(
      intervalFn({
        state: { status: "success", data: { quietMode: true } },
      }),
    ).toBe(false);

    expect(
      intervalFn({
        state: { status: "error" },
      }),
    ).toBe(false);
  });
});
