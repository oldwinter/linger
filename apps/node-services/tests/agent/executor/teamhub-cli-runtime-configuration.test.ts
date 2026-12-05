import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeTeamHubCliConfiguration } from "../../../src/agent/executor/local-backend.js";

const HOUR = 60 * 60 * 1000;
const signal = () => new AbortController().signal;
const input = { type: "text" as const, text: "hello" };

afterEach(() => vi.useRealTimers());

describe("active Runtime CLI configuration", () => {
  it("ensures the credential before run.start and passes the scoped run context", async () => {
    const ensure = vi.fn(async (_signal: AbortSignal) => undefined);
    const runtime = createRuntimeTeamHubCliConfiguration({
      buildRunContext: ({ runId }) => ({
        run_id: runId,
        scope: { kind: "room", id: "room_one" },
      }),
      ensure,
    });
    runtime.setActiveRunContext({ runId: "run_one", sourceInboxIds: [] });
    expect(
      (await runtime.prepareRunInput(input, signal())).cliRunContext,
    ).toEqual({ run_id: "run_one", scope: { kind: "room", id: "room_one" } });
    expect(ensure).toHaveBeenCalledOnce();
  });

  it("asks the Gateway again for every Run input", async () => {
    // The Gateway sends nothing while the Computer holds the credential.
    const ensure = vi.fn(async (_signal: AbortSignal) => undefined);
    const runtime = createRuntimeTeamHubCliConfiguration({ ensure });
    runtime.setActiveRunContext({ runId: "run_one", sourceInboxIds: [] });
    await runtime.prepareRunInput(input, signal());
    await runtime.prepareRunInput(input, signal());
    expect(ensure).toHaveBeenCalledTimes(2);
  });

  it("never renews the credential on a timer during a long Run", async () => {
    vi.useFakeTimers();
    const ensure = vi.fn(async (_signal: AbortSignal) => undefined);
    const runtime = createRuntimeTeamHubCliConfiguration({ ensure });
    runtime.setActiveRunContext({ runId: "run_one", sourceInboxIds: [] });
    await vi.advanceTimersByTimeAsync(100 * HOUR);
    expect(ensure).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails the Run input when the Gateway cannot provide a usable credential", async () => {
    const refusal = Object.assign(new Error("Runner refused"), {
      retryable: false,
    });
    const runtime = createRuntimeTeamHubCliConfiguration({
      ensure: async () => {
        throw refusal;
      },
    });
    runtime.setActiveRunContext({ runId: "run_one", sourceInboxIds: [] });
    await expect(runtime.prepareRunInput(input, signal())).rejects.toBe(
      refusal,
    );
  });

  it("issues short-lived Run Token in parallel with ensure and attaches it to cliRunContext", async () => {
    const runToken = `th_run_eyJydW5faWQiOiJydW5fb25lIn0.${"a".repeat(43)}`;
    const expiresAt = "2026-12-05T12:15:00.000Z";
    const ensure = vi.fn(async (_signal: AbortSignal) => undefined);
    const issueRunToken = vi.fn(async () => ({
      accessToken: runToken,
      expiresAt,
    }));
    const runtime = createRuntimeTeamHubCliConfiguration({
      buildRunContext: ({ runId }) => ({
        run_id: runId,
        scope: { kind: "task", id: "task_one" },
      }),
      ensure,
      issueRunToken,
    });
    runtime.setActiveRunContext({ runId: "run_one", sourceInboxIds: [] });
    const prepared = await runtime.prepareRunInput(input, signal());
    expect(prepared.cliRunContext).toEqual({
      run_id: "run_one",
      run_token: runToken,
      run_token_expires_at: expiresAt,
      scope: { kind: "task", id: "task_one" },
    });
    expect(ensure).toHaveBeenCalledOnce();
    expect(issueRunToken).toHaveBeenCalledWith(
      { runId: "run_one", scope: { kind: "task", id: "task_one" } },
      expect.any(AbortSignal),
    );
  });
});
