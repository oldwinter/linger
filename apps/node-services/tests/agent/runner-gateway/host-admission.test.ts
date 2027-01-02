import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  DEFAULT_HOST_MEMORY_STALENESS_MS,
  HOST_SWAP_CRITICAL_BYTES,
  HOST_SWAP_NORMAL_EXIT_BYTES,
  HOST_SWAP_WARNING_BYTES,
  HostAdmissionController,
  observeHostHeartbeat,
} from "../../../src/agent/runner-gateway/host-admission.js";
import { ModelQueue } from "../../../src/agent/runner-gateway/model-queue.js";
import { modelCallPolicies, runPriorities } from "../../../src/model-tasks.js";

const GIB = 1024 ** 3;
const TOTAL_24G = 24 * GIB;

describe("HostAdmissionController", () => {
  it("imposes zero concurrency cap when host memory is normal", () => {
    const now = 1_000;
    const controller = new HostAdmissionController(() => now);
    controller.observeHeartbeat("comp-1", {
      pressure: "normal",
      swapUsedBytes: 1 * GIB,
      ramTotalBytes: TOTAL_24G,
      ramAvailableBytes: 10 * GIB,
    });

    expect(controller.effectiveTier("comp-1")).toBe("normal");
    // High concurrency (e.g. 12 active + 4 suspended) passes freely under normal memory.
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "task", priority: runPriorities.task, isResume: false },
        { active: 12, suspended: 4, activeInteractive: 2 },
      ),
    ).toEqual({ allowed: true });
  });

  it("escalates immediately and uses hysteresis to prevent oscillation on de-escalation", () => {
    let now = 1_000;
    const controller = new HostAdmissionController(() => now);

    // Escalate normal -> warning via swap >= 4 GiB.
    const t1 = controller.observeHeartbeat(
      "comp-1",
      {
        pressure: "normal",
        swapUsedBytes: HOST_SWAP_WARNING_BYTES,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 8 * GIB,
      },
      now,
    );
    expect(t1).toEqual({
      previousTier: "normal",
      tier: "warning",
      relaxed: false,
    });

    // Swap drops to 3.5 GiB (still >= 3 GiB exit hysteresis): stays warning.
    now += 5_000;
    const t2 = controller.observeHeartbeat(
      "comp-1",
      {
        pressure: "normal",
        swapUsedBytes: 3.5 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 8 * GIB,
      },
      now,
    );
    expect(t2.tier).toBe("warning");
    expect(t2.relaxed).toBe(false);

    // First clean beat (< 3 GiB swap and >= 20% avail): still holds warning for 1 beat.
    now += 5_000;
    const t3 = controller.observeHeartbeat(
      "comp-1",
      {
        pressure: "normal",
        swapUsedBytes: HOST_SWAP_NORMAL_EXIT_BYTES - 1,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 6 * GIB, // 25%
      },
      now,
    );
    expect(t3.tier).toBe("warning");
    expect(t3.relaxed).toBe(false);

    // Second consecutive clean beat relaxes to normal.
    now += 5_000;
    const t4 = controller.observeHeartbeat(
      "comp-1",
      {
        pressure: "normal",
        swapUsedBytes: 2 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 6 * GIB,
      },
      now,
    );
    expect(t4).toEqual({
      previousTier: "warning",
      tier: "normal",
      relaxed: true,
    });
  });

  it("plugs waiting_background suspend hole under warning while guaranteeing interactive chat and approval", () => {
    const now = 1_000;
    const controller = new HostAdmissionController(() => now);
    controller.observeHeartbeat("comp-1", {
      pressure: "warning",
      swapUsedBytes: 4.5 * GIB,
      ramTotalBytes: TOTAL_24G,
      ramAvailableBytes: 3 * GIB,
    });

    // Suspended waiting_background task MUST block a new background task from taking its slot.
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "task", priority: runPriorities.task, isResume: false },
        { active: 0, suspended: 1, activeInteractive: 0 },
      ),
    ).toEqual({
      allowed: false,
      reason: "host_memory_pressure",
      tier: "warning",
    });

    // Active + suspended >= 2 also queues new background tasks.
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "task", priority: runPriorities.task, isResume: false },
        { active: 2, suspended: 0, activeInteractive: 0 },
      ),
    ).toEqual({
      allowed: false,
      reason: "host_memory_pressure",
      tier: "warning",
    });

    // Resuming a suspended task is always allowed to prevent deadlock.
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "task", priority: runPriorities.task, isResume: true },
        { active: 2, suspended: 1, activeInteractive: 0 },
      ),
    ).toEqual({ allowed: true });

    // Foreground chat and approval are always allowed under warning.
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "chat", priority: runPriorities.chat, isResume: false },
        { active: 2, suspended: 2, activeInteractive: 0 },
      ),
    ).toEqual({ allowed: true });
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "approval", priority: 0, isResume: false },
        { active: 2, suspended: 2, activeInteractive: 1 },
      ),
    ).toEqual({ allowed: true });
  });

  it("pauses all new background work under critical while keeping 1 foreground chat lane and unconditional approval", () => {
    const controller = new HostAdmissionController(() => 1_000);
    controller.observeHeartbeat("comp-1", {
      pressure: "critical",
      swapUsedBytes: HOST_SWAP_CRITICAL_BYTES,
      ramTotalBytes: TOTAL_24G,
      ramAvailableBytes: 1.5 * GIB, // 6.25%
    });

    // Even with zero active tasks, new background task is queued under critical.
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "task", priority: runPriorities.task, isResume: false },
        { active: 0, suspended: 0, activeInteractive: 0 },
      ),
    ).toEqual({
      allowed: false,
      reason: "host_memory_pressure",
      tier: "critical",
    });

    // First foreground chat passes even when multiple background tasks are running.
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "chat", priority: runPriorities.chat, isResume: false },
        { active: 3, suspended: 1, activeInteractive: 0 },
      ),
    ).toEqual({ allowed: true });

    // Second concurrent foreground chat queues behind the 1 guaranteed lane under critical.
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "chat", priority: runPriorities.chat, isResume: false },
        { active: 3, suspended: 1, activeInteractive: 1 },
      ),
    ).toEqual({
      allowed: false,
      reason: "host_memory_pressure",
      tier: "critical",
    });

    // Approval always passes even when activeInteractive >= 1.
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "approval", priority: 0, isResume: false },
        { active: 3, suspended: 1, activeInteractive: 1 },
      ),
    ).toEqual({ allowed: true });
  });

  it("falls back safely to normal after 60s staleness expiry", () => {
    let now = 10_000;
    const controller = new HostAdmissionController(() => now);
    controller.observeHeartbeat(
      "comp-1",
      { pressure: "critical", swapUsedBytes: 9 * GIB },
      now,
    );
    expect(controller.effectiveTier("comp-1", now)).toBe("critical");

    now += 60_001;
    expect(controller.effectiveTier("comp-1", now)).toBe("normal");
    expect(
      controller.canAdmit(
        "comp-1",
        { kind: "task", priority: runPriorities.task, isResume: false },
        { active: 5, suspended: 2, activeInteractive: 0 },
        now,
      ),
    ).toEqual({ allowed: true });
  });
});

describe("ModelQueue with HostAdmissionController", () => {
  it.each([0, 5_000])(
    "wakes one half-open probe when pressure expires (queued %i ms after a 429)",
    async (delay) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const host = new HostAdmissionController();
      const queue = new ModelQueue(
        () => ({ initial: 4, max: 4, fixed: true }),
        Date.now,
        undefined,
        undefined,
        undefined,
        undefined,
        host,
      );
      const pi = { computerId: "comp-1", runtimeType: "pi" as const };
      const { signal } = new AbortController();
      const memory = (key: string) =>
        queue.acquire(
          pi,
          { priority: modelCallPolicies.memory.priority, kind: "memory", key },
          signal,
        );
      const active = await memory("initial");
      host.observeHeartbeat(pi.computerId, { pressure: "critical" });
      queue.observe(pi, { type: "overload", reason: "rate_limit" });
      active.release({ outcome: "failed" });

      await vi.advanceTimersByTimeAsync(delay);
      const first = memory("first");
      const second = memory("second");
      const lane = () => queue.healthSummary(pi.computerId).lanes[0];
      await vi.advanceTimersByTimeAsync(
        DEFAULT_HOST_MEMORY_STALENESS_MS - delay,
      );
      expect(lane()).toMatchObject({ active_leases: 0, queue_depth: 2 });

      // No new heartbeat or release should be necessary to start the probe.
      await vi.advanceTimersByTimeAsync(1);
      expect(lane()).toMatchObject({ active_leases: 1, queue_depth: 1 });
      (await first).release({ outcome: "completed" });
      expect(lane()).toMatchObject({ active_leases: 1, queue_depth: 0 });
      (await second).release({ outcome: "completed" });
    },
  );

  it("blocks suspended slot leakage under warning, allows foreground chat, and wakes queued tasks when pressure relaxes", async () => {
    let now = 1_000;
    const admission = new HostAdmissionController(() => now);
    const queue = new ModelQueue(
      () => ({ initial: 10, max: 10 }),
      () => now,
      undefined,
      undefined,
      () => true,
      () => 0,
      admission,
    );
    const localPiA = {
      computerId: "comp-1",
      runtimeType: "pi" as const,
      model: "localmodels-lib-a/a",
    };
    const localPiB = {
      computerId: "comp-1",
      runtimeType: "pi" as const,
      model: "localmodels-lib-b/b",
    };
    const ac = new AbortController();

    // Under normal memory, 4 concurrent tasks admit immediately without cap.
    const normalLeases = await Promise.all([
      queue.acquire(
        localPiA,
        { priority: runPriorities.task, kind: "task", key: "n1" },
        ac.signal,
      ),
      queue.acquire(
        localPiA,
        { priority: runPriorities.task, kind: "task", key: "n2" },
        ac.signal,
      ),
      queue.acquire(
        localPiB,
        { priority: runPriorities.task, kind: "task", key: "n3" },
        ac.signal,
      ),
      queue.acquire(
        localPiB,
        { priority: runPriorities.task, kind: "task", key: "n4" },
        ac.signal,
      ),
    ]);
    for (const lease of normalLeases) {
      lease.release({ outcome: "completed" });
    }

    // Enter warning pressure.
    admission.observeHeartbeat(
      "comp-1",
      {
        pressure: "warning",
        swapUsedBytes: 5 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 2.5 * GIB,
      },
      now,
    );

    // Acquire 1 background task and suspend it (waiting_background).
    const task1 = await queue.acquire(
      localPiA,
      { priority: runPriorities.task, kind: "task", key: "bg-1" },
      ac.signal,
    );
    task1.suspend();

    // A second background task on another local Pi lane of the SAME computer must queue (suspend hole plugged!).
    let task2Admitted = false;
    const task2Promise = queue
      .acquire(
        localPiB,
        { priority: runPriorities.task, kind: "task", key: "bg-2" },
        ac.signal,
      )
      .then((lease) => {
        task2Admitted = true;
        return lease;
      });
    await Promise.resolve();
    expect(task2Admitted).toBe(false);

    // Foreground chat on the same computer passes immediately despite queued background task!
    const chatLease = await queue.acquire(
      localPiA,
      { priority: runPriorities.chat, kind: "chat", key: "chat-1" },
      ac.signal,
    );
    expect(task2Admitted).toBe(false);

    // Suspended task1 can still resume immediately without deadlock.
    await task1.resume(ac.signal);
    chatLease.release({ outcome: "completed" });
    task1.release({ outcome: "completed" });

    // Once pressure relaxes back to normal (2 clean beats), queued task2 wakes immediately via refreshComputer.
    now += 5_000;
    const r1 = admission.observeHeartbeat(
      "comp-1",
      {
        pressure: "normal",
        swapUsedBytes: 1 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 8 * GIB,
      },
      now,
    );
    expect(r1.relaxed).toBe(false);

    now += 5_000;
    const r2 = admission.observeHeartbeat(
      "comp-1",
      {
        pressure: "normal",
        swapUsedBytes: 1 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 8 * GIB,
      },
      now,
    );
    expect(r2.relaxed).toBe(true);
    queue.refreshComputer("comp-1");

    const task2 = await task2Promise;
    expect(task2Admitted).toBe(true);
    task2.release({ outcome: "completed" });
  });

  it("always admits cloud and proxy runtimes immediately under warning and critical host pressure", async () => {
    const now = 2_000;
    const admission = new HostAdmissionController(() => now);
    admission.observeHeartbeat(
      "comp-cloud",
      {
        pressure: "critical",
        swapUsedBytes: 12 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 1 * GIB,
      },
      now,
    );
    expect(admission.effectiveTier("comp-cloud", now)).toBe("critical");

    // Cloud/proxy runtimes and passthrough lanes bypass host pressure gating unconditionally.
    for (const runtimeType of ["codex", "claude", "antigravity", "gemini"]) {
      expect(
        admission.canAdmit(
          "comp-cloud",
          {
            kind: "task",
            priority: runPriorities.task,
            isResume: false,
            runtimeType,
          },
          { active: 4, suspended: 2, activeInteractive: 2 },
          now,
        ),
      ).toEqual({ allowed: true });
    }
    expect(
      admission.canAdmit(
        "comp-cloud",
        {
          kind: "memory",
          priority: 40,
          isResume: false,
          runtimeType: "pi",
          passthrough: true,
        },
        { active: 4, suspended: 2, activeInteractive: 2 },
        now,
      ),
    ).toEqual({ allowed: true });

    const queue = new ModelQueue(
      () => ({ initial: 0, max: 0, passthrough: true }),
      () => now,
      undefined,
      undefined,
      () => true,
      () => 0,
      admission,
    );
    const ac = new AbortController();
    const leases = await Promise.all([
      queue.acquire(
        { computerId: "comp-cloud", runtimeType: "codex" },
        { priority: runPriorities.task, kind: "task", key: "cloud-bg-1" },
        ac.signal,
      ),
      queue.acquire(
        { computerId: "comp-cloud", runtimeType: "claude" },
        { priority: runPriorities.task, kind: "task", key: "cloud-bg-2" },
        ac.signal,
      ),
      queue.acquire(
        {
          computerId: "comp-cloud",
          runtimeType: "pi",
          model: "localmodels-byok/grok-4",
        },
        { priority: 40, kind: "memory", key: "byok-bg-3" },
        ac.signal,
      ),
    ]);
    for (const lease of leases) {
      expect(lease.queuedMs).toBe(0);
      lease.release({ outcome: "completed" });
    }
  });

  it("disables staggering immediately when heartbeat policy sets staggerEnabled=false even under high swap", () => {
    let now = 5_000;
    const controller = new HostAdmissionController(() => now);
    const refreshComputer = vi.fn();

    // First enter critical pressure with default thresholds (8 GiB swap).
    observeHostHeartbeat(
      {
        hostAdmission: () => controller,
        queue: () => ({ refreshComputer }),
      },
      "comp-policy",
      {
        host_memory_pressure: "critical",
        host_swap_used_bytes: 10 * GIB,
        host_ram_total_bytes: TOTAL_24G,
        host_ram_available_bytes: 1.5 * GIB,
      },
    );
    expect(controller.effectiveTier("comp-policy", now)).toBe("critical");

    // User turns off pressure_stagger_enabled in Resource Manager while swap is still 10 GiB.
    now += 2_000;
    observeHostHeartbeat(
      {
        hostAdmission: () => controller,
        queue: () => ({ refreshComputer }),
      },
      "comp-policy",
      {
        host_memory_pressure: "critical",
        host_swap_used_bytes: 10 * GIB,
        host_ram_total_bytes: TOTAL_24G,
        host_ram_available_bytes: 1.5 * GIB,
        host_memory_pressure_policy: {
          stagger_enabled: false,
          swap_warning_bytes: 4 * GIB,
          swap_critical_bytes: 8 * GIB,
          ram_warning_avail_pct: 15,
          ram_critical_avail_pct: 8,
        },
      },
    );

    expect(controller.effectiveTier("comp-policy", now)).toBe("normal");
    expect(refreshComputer).toHaveBeenCalledWith("comp-policy");
    expect(
      controller.canAdmit(
        "comp-policy",
        { kind: "task", priority: runPriorities.task, isResume: false },
        { active: 6, suspended: 2, activeInteractive: 0 },
        now,
      ),
    ).toEqual({ allowed: true });
  });

  it("applies custom heartbeat policy thresholds while preserving legacy defaults when omitted", () => {
    let now = 10_000;
    const controller = new HostAdmissionController(() => now);
    const customPolicy = {
      staggerEnabled: true,
      swapWarningBytes: 10 * GIB,
      swapWarningExitBytes: 7.5 * GIB,
      swapCriticalBytes: 16 * GIB,
      swapCriticalExitBytes: 12 * GIB,
      ramWarningAvailPct: 10,
      ramWarningExitAvailPct: 15,
      ramCriticalAvailPct: 5,
      ramCriticalExitAvailPct: 9,
    } as const;

    // 8 GiB swap would trigger default critical, but stays normal under custom 10/16 GiB thresholds.
    controller.observeHeartbeat(
      "comp-custom",
      {
        pressure: "normal",
        swapUsedBytes: 8 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 4 * GIB, // 16.7% > 10%
        policy: customPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-custom", now)).toBe("normal");

    // 11 GiB enters warning, 16 GiB enters critical.
    now += 2_000;
    controller.observeHeartbeat(
      "comp-custom",
      {
        pressure: "normal",
        swapUsedBytes: 11 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 4 * GIB,
        policy: customPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-custom", now)).toBe("warning");

    now += 2_000;
    controller.observeHeartbeat(
      "comp-custom",
      {
        pressure: "normal",
        swapUsedBytes: 16 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 4 * GIB,
        policy: customPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-custom", now)).toBe("critical");

    // Legacy daemon without policy still hits critical at 8 GiB swap.
    controller.observeHeartbeat(
      "comp-legacy",
      {
        pressure: "normal",
        swapUsedBytes: 8 * GIB,
        ramTotalBytes: TOTAL_24G,
        ramAvailableBytes: 8 * GIB,
      },
      now,
    );
    expect(controller.effectiveTier("comp-legacy", now)).toBe("critical");
  });

  it("lets custom warn=5%/crit=2% thresholds govern non-native Linux/Windows hosts at 7% available RAM", () => {
    let now = 20_000;
    const controller = new HostAdmissionController(() => now);
    const tightPolicy = {
      staggerEnabled: true,
      swapWarningBytes: 4 * GIB,
      swapWarningExitBytes: 3 * GIB,
      swapCriticalBytes: 8 * GIB,
      swapCriticalExitBytes: 6 * GIB,
      ramWarningAvailPct: 5,
      ramWarningExitAvailPct: 10,
      ramCriticalAvailPct: 2,
      ramCriticalExitAvailPct: 6,
    } as const;

    // 7% available RAM with no native kernel pressure (Linux/Windows heartbeat omits host_memory_pressure)
    // MUST stay "normal" under custom warn=5%/crit=2% rather than being forced to "critical".
    controller.observeHeartbeat(
      "comp-linux",
      {
        swapUsedBytes: 0,
        ramTotalBytes: 100 * GIB,
        ramAvailableBytes: 7 * GIB,
        policy: tightPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-linux", now)).toBe("normal");

    // Ratio-derived pressure strings must also never override custom thresholds.
    now += 2_000;
    controller.observeHeartbeat(
      "comp-linux",
      {
        pressure: "critical",
        pressureSource: "derived",
        swapUsedBytes: 0,
        ramTotalBytes: 100 * GIB,
        ramAvailableBytes: 7 * GIB,
        policy: tightPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-linux", now)).toBe("normal");

    // Dropping below 2% enters critical; recovering to 7% (>= 6% crit exit) steps down to warning;
    // two beats at 11% (>= 10% normal exit) return to normal.
    now += 2_000;
    controller.observeHeartbeat(
      "comp-linux",
      {
        swapUsedBytes: 0,
        ramTotalBytes: 100 * GIB,
        ramAvailableBytes: 1.5 * GIB,
        policy: tightPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-linux", now)).toBe("critical");

    now += 2_000;
    controller.observeHeartbeat(
      "comp-linux",
      {
        swapUsedBytes: 0,
        ramTotalBytes: 100 * GIB,
        ramAvailableBytes: 7 * GIB,
        policy: tightPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-linux", now)).toBe("warning");

    now += 2_000;
    controller.observeHeartbeat(
      "comp-linux",
      {
        swapUsedBytes: 0,
        ramTotalBytes: 100 * GIB,
        ramAvailableBytes: 11 * GIB,
        policy: tightPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-linux", now)).toBe("warning");

    now += 2_000;
    controller.observeHeartbeat(
      "comp-linux",
      {
        swapUsedBytes: 0,
        ramTotalBytes: 100 * GIB,
        ramAvailableBytes: 11 * GIB,
        policy: tightPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-linux", now)).toBe("normal");
  });

  it("honors daemon-evaluated effective pressure on legacy peers when raw avail/swap metrics are omitted", () => {
    let now = 25_000;
    const controller = new HostAdmissionController(() => now);
    const refreshComputer = vi.fn();
    const owners = {
      hostAdmission: () => controller,
      queue: () => ({ refreshComputer }),
    };

    // Legacy peer (no host_memory_pressure_policy): daemon evaluated warn=5%/crit=2%
    // at 7% available RAM -> "normal", and omitted raw host_ram_available_bytes /
    // host_swap_used_bytes so legacy 8%/8GiB defaults cannot force "critical".
    observeHostHeartbeat(owners, "comp-legacy", {
      host_memory_pressure: "normal",
      host_ram_total_bytes: 100 * GIB,
    });
    expect(controller.effectiveTier("comp-legacy", now)).toBe("normal");

    // When daemon evaluates "warning" or "critical" under custom thresholds,
    // legacy peer tracks that effective tier accurately without raw metrics.
    now += 2_000;
    observeHostHeartbeat(owners, "comp-legacy", {
      host_memory_pressure: "warning",
      host_ram_total_bytes: 100 * GIB,
    });
    expect(controller.effectiveTier("comp-legacy", now)).toBe("warning");

    // When daemon disables staggering (staggerEnabled=false) or pressure clears,
    // sending effective "normal" without raw metrics cleanly relaxes back to normal.
    now += 2_000;
    observeHostHeartbeat(owners, "comp-legacy", {
      host_memory_pressure: "normal",
      host_ram_total_bytes: 100 * GIB,
    });
    now += 2_000;
    observeHostHeartbeat(owners, "comp-legacy", {
      host_memory_pressure: "normal",
      host_ram_total_bytes: 100 * GIB,
    });
    expect(controller.effectiveTier("comp-legacy", now)).toBe("normal");
    expect(refreshComputer).toHaveBeenCalledWith("comp-legacy");
  });

  it("gates Windows pagefile occupancy when physical RAM headroom is healthy while preserving non-Windows swap escalation", () => {
    let now = 30_000;
    const controller = new HostAdmissionController(() => now);
    const TOTAL_32G = 32 * GIB;
    const defaultStaggerPolicy = {
      staggerEnabled: true,
      swapWarningBytes: HOST_SWAP_WARNING_BYTES,
      swapWarningExitBytes: HOST_SWAP_NORMAL_EXIT_BYTES,
      swapCriticalBytes: HOST_SWAP_CRITICAL_BYTES,
      swapCriticalExitBytes: 6 * GIB,
      ramWarningAvailPct: 15,
      ramWarningExitAvailPct: 20,
      ramCriticalAvailPct: 8,
      ramCriticalExitAvailPct: 12,
    } as const;

    // 1. Windows 32 GiB workstation with 35%-45% free physical RAM and 12 GiB
    // historical pagefile TotalInUse stays "normal".
    for (const availPct of [35, 45]) {
      controller.observeHeartbeat(
        "comp-win-healthy",
        {
          platform: "win32",
          swapUsedBytes: 12 * GIB,
          ramTotalBytes: TOTAL_32G,
          ramAvailableBytes: Math.round((TOTAL_32G * availPct) / 100),
          policy: defaultStaggerPolicy,
        },
        now,
      );
      expect(controller.effectiveTier("comp-win-healthy", now)).toBe("normal");
      now += 2_000;
    }

    // Also accepts Go-style "windows" platform string without explicit policy.
    controller.observeHeartbeat(
      "comp-win-default",
      {
        platform: "windows",
        swapUsedBytes: 12 * GIB,
        ramTotalBytes: TOTAL_32G,
        ramAvailableBytes: Math.round(TOTAL_32G * 0.4),
      },
      now,
    );
    expect(controller.effectiveTier("comp-win-default", now)).toBe("normal");

    // 2. Windows host with tight physical RAM (< 20%) + high pagefile escalates
    // cleanly to warning (5 GiB) and critical (12 GiB).
    now += 2_000;
    controller.observeHeartbeat(
      "comp-win-tight",
      {
        platform: "win32",
        swapUsedBytes: 5 * GIB,
        ramTotalBytes: TOTAL_32G,
        ramAvailableBytes: Math.round(TOTAL_32G * 0.18),
        policy: defaultStaggerPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-win-tight", now)).toBe("warning");

    now += 2_000;
    controller.observeHeartbeat(
      "comp-win-tight",
      {
        platform: "win32",
        swapUsedBytes: 12 * GIB,
        ramTotalBytes: TOTAL_32G,
        ramAvailableBytes: Math.round(TOTAL_32G * 0.14),
        policy: defaultStaggerPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-win-tight", now)).toBe("critical");

    // 3. Hysteresis recovery on Windows when physical RAM recovers while sticky
    // 12 GiB pagefile stays allocated: 22% stays in the [20%, 25%) deadband,
    // then 35% (>= 25% exit gate) cleanly de-escalates critical -> warning -> normal.
    now += 2_000;
    const deadband = controller.observeHeartbeat(
      "comp-win-tight",
      {
        platform: "win32",
        swapUsedBytes: 12 * GIB,
        ramTotalBytes: TOTAL_32G,
        ramAvailableBytes: Math.round(TOTAL_32G * 0.22),
        policy: defaultStaggerPolicy,
      },
      now,
    );
    expect(deadband.tier).toBe("critical");
    expect(deadband.relaxed).toBe(false);

    now += 2_000;
    const stepDown = controller.observeHeartbeat(
      "comp-win-tight",
      {
        platform: "win32",
        swapUsedBytes: 12 * GIB,
        ramTotalBytes: TOTAL_32G,
        ramAvailableBytes: Math.round(TOTAL_32G * 0.35),
        policy: defaultStaggerPolicy,
      },
      now,
    );
    expect(stepDown).toEqual({
      previousTier: "critical",
      tier: "warning",
      relaxed: true,
    });

    now += 2_000;
    const recovered = controller.observeHeartbeat(
      "comp-win-tight",
      {
        platform: "win32",
        swapUsedBytes: 12 * GIB,
        ramTotalBytes: TOTAL_32G,
        ramAvailableBytes: Math.round(TOTAL_32G * 0.35),
        policy: defaultStaggerPolicy,
      },
      now,
    );
    expect(recovered).toEqual({
      previousTier: "warning",
      tier: "normal",
      relaxed: true,
    });

    // 4. Windows host with critically low RAM (< 8%) and 0 pagefile escalates to critical.
    now += 2_000;
    controller.observeHeartbeat(
      "comp-win-low-ram",
      {
        platform: "win32",
        swapUsedBytes: 0,
        ramTotalBytes: TOTAL_32G,
        ramAvailableBytes: Math.round(TOTAL_32G * 0.06),
        policy: defaultStaggerPolicy,
      },
      now,
    );
    expect(controller.effectiveTier("comp-win-low-ram", now)).toBe("critical");

    // 5. observeHostHeartbeat forwards platform so non-Windows hosts keep swap-only
    // escalation at 40% free RAM while Windows stays normal on the identical payload.
    const refreshComputer = vi.fn();
    const owners = {
      hostAdmission: () => controller,
      queue: () => ({ refreshComputer }),
    };
    const sharedEnvelope = {
      host_swap_used_bytes: 12 * GIB,
      host_ram_total_bytes: TOTAL_32G,
      host_ram_available_bytes: Math.round(TOTAL_32G * 0.4),
      host_memory_pressure_policy: {
        stagger_enabled: true,
        swap_warning_bytes: HOST_SWAP_WARNING_BYTES,
        swap_warning_exit_bytes: HOST_SWAP_NORMAL_EXIT_BYTES,
        swap_critical_bytes: HOST_SWAP_CRITICAL_BYTES,
        swap_critical_exit_bytes: 6 * GIB,
        ram_warning_avail_pct: 15,
        ram_warning_exit_avail_pct: 20,
        ram_critical_avail_pct: 8,
        ram_critical_exit_avail_pct: 12,
      },
    };
    observeHostHeartbeat(owners, "comp-hb-win", sharedEnvelope, "win32");
    observeHostHeartbeat(owners, "comp-hb-mac", sharedEnvelope, "darwin");
    observeHostHeartbeat(owners, "comp-hb-lin", sharedEnvelope, "linux");
    expect(controller.effectiveTier("comp-hb-win", now)).toBe("normal");
    expect(controller.effectiveTier("comp-hb-mac", now)).toBe("critical");
    expect(controller.effectiveTier("comp-hb-lin", now)).toBe("critical");
  });
});
