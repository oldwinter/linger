import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TEACH_TASK_MASK_PLACEHOLDER,
  TEACH_TASK_MAX_DURATION_MS,
} from "../../shared/teach-task.js";
import { TeachTaskRecorder } from "./recorder.js";

describe("TeachTaskRecorder session lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults microphone to off and enforces the 10-minute auto-stop cap", () => {
    vi.useFakeTimers();
    let now = 1_000_000;
    const snapshots: string[] = [];
    const recorder = new TeachTaskRecorder({
      now: () => now,
      onChange: (snap) =>
        snapshots.push(`${snap.status}:${snap.stopReason ?? ""}`),
    });

    const started = recorder.start({
      mode: "isolated_browser",
      initialUrl: "https://app.example.com/dashboard",
    });
    expect(started.status).toBe("recording");
    expect(started.recordMicrophone).toBe(false);
    expect(started.maxDurationMs).toBe(TEACH_TASK_MAX_DURATION_MS);
    expect(started.steps).toHaveLength(1);
    expect(started.steps[0]!.kind).toBe("navigate");

    now += TEACH_TASK_MAX_DURATION_MS;
    vi.advanceTimersByTime(TEACH_TASK_MAX_DURATION_MS);

    const stopped = recorder.getSnapshot();
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopReason).toBe("max_duration");
    expect(stopped.elapsedMs).toBe(TEACH_TASK_MAX_DURATION_MS);
    expect(snapshots.at(-1)).toBe("stopped:max_duration");

    // Further steps are ignored once stopped.
    recorder.appendStep({
      kind: "click",
      source: "browser_dom",
      appName: "Isolated Browser",
      targetLabel: "Late Click",
    });
    expect(recorder.getSnapshot().steps).toHaveLength(1);
    recorder.dispose();
  });

  it("excludes paused intervals from active recording duration", () => {
    vi.useFakeTimers();
    let now = 10_000;
    const recorder = new TeachTaskRecorder({
      maxDurationMs: 60_000,
      now: () => now,
    });

    recorder.start();
    now += 20_000;
    const paused = recorder.pause();
    expect(paused.status).toBe("paused");
    expect(paused.elapsedMs).toBe(20_000);

    // 100 seconds pass while paused -> must NOT auto-stop.
    now += 100_000;
    vi.advanceTimersByTime(100_000);
    expect(recorder.getSnapshot().status).toBe("paused");

    const resumed = recorder.resume();
    expect(resumed.status).toBe("recording");
    now += 15_000;
    expect(recorder.getSnapshot().elapsedMs).toBe(35_000);
    recorder.dispose();
  });

  it("coalesces rapid input updates on the same field without ever dropping privacy masks", () => {
    let now = 5_000;
    const recorder = new TeachTaskRecorder({ now: () => now });
    recorder.start();

    recorder.appendStep({
      kind: "input",
      source: "browser_dom",
      appName: "Isolated Browser",
      url: "https://app.example.com/login",
      targetLabel: "API Key",
      targetSelectorHint: 'input[name="api_key"]',
      rawValue: "sk-proj-secret1234567890abcd",
    });
    now += 800;
    recorder.appendStep({
      kind: "input",
      source: "browser_dom",
      appName: "Isolated Browser",
      url: "https://app.example.com/login",
      targetLabel: "API Key",
      targetSelectorHint: 'input[name="api_key"]',
      rawValue: "sk-proj-secret1234567890abcdef",
    });

    const snap = recorder.getSnapshot();
    expect(snap.steps).toHaveLength(1);
    expect(snap.steps[0]!.masked).toBe(true);
    expect(snap.steps[0]!.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    expect(snap.maskedFieldCount).toBe(1);
    recorder.dispose();
  });

  it("strips screenshot anchors on masked steps and caps total anchors", () => {
    const recorder = new TeachTaskRecorder({ maxScreenshotAnchors: 2 });
    recorder.start();

    const anchor = {
      dataUrl: "data:image/jpeg;base64,AAAA",
      width: 320,
      height: 180,
      capturedAtMs: 1,
    };

    recorder.appendStep({
      kind: "input",
      source: "browser_dom",
      appName: "Isolated Browser",
      targetLabel: "Password",
      inputType: "password",
      rawValue: "hunter2",
      screenshotAnchor: anchor,
    });
    expect(recorder.getSnapshot().steps[0]!.screenshotAnchor).toBeUndefined();

    for (let i = 0; i < 3; i += 1) {
      recorder.appendStep({
        kind: "click",
        source: "browser_dom",
        appName: "Isolated Browser",
        targetLabel: `Button ${i}`,
        screenshotAnchor: anchor,
      });
    }

    const withAnchors = recorder
      .getSnapshot()
      .steps.filter((step) => Boolean(step.screenshotAnchor));
    expect(withAnchors).toHaveLength(2);
    recorder.dispose();
  });

  it("preserves secret_masked inputKind when coalescing a masked input with a follow-up plain text input (#1527)", () => {
    let now = 5_000;
    const recorder = new TeachTaskRecorder({ now: () => now });
    recorder.start();

    recorder.appendStep({
      kind: "input",
      source: "browser_dom",
      appName: "Isolated Browser",
      url: "https://app.example.com/settings",
      targetLabel: "Note",
      targetSelectorHint: 'input[name="note"]',
      rawValue: "sk-proj-secret1234567890abcdef",
    });
    expect(recorder.getSnapshot().steps[0]!.inputKind).toBe("secret_masked");

    now += 500;
    recorder.appendStep({
      kind: "input",
      source: "browser_dom",
      appName: "Isolated Browser",
      url: "https://app.example.com/settings",
      targetLabel: "Note",
      targetSelectorHint: 'input[name="note"]',
      inputType: "text",
      rawValue: "harmless edit",
    });

    const snap = recorder.getSnapshot();
    expect(snap.steps).toHaveLength(1);
    expect(snap.steps[0]!.masked).toBe(true);
    expect(snap.steps[0]!.inputKind).toBe("secret_masked");
    expect(snap.steps[0]!.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    recorder.dispose();
  });
});
