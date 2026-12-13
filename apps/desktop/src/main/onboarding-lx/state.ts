import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import {
  ONBOARDING_LX_MILESTONE_IDS,
  type OnboardingLxBackgroundResumeState,
  type OnboardingLxInterfaceMode,
  type OnboardingLxMilestoneId,
  type OnboardingLxMilestones,
  type OnboardingLxStatePatch,
} from "../../shared/onboarding-lx.js";

export const ONBOARDING_LX_STATE_FILENAME = "onboarding-lx-state.json";

const backgroundResumeSchema = z.object({
  modelId: z.string().min(1).max(200),
  modelName: z.string().max(200).optional(),
  state: z.enum([
    "pending",
    "downloading",
    "verifying",
    "done",
    "failed",
    "cancelled",
  ]),
  completed: z.number().finite().nonnegative().default(0),
  total: z.number().finite().positive().optional(),
  bytesPerSecond: z.number().finite().nonnegative().optional(),
  updatedAt: z.string().min(1),
  message: z.string().max(600).optional(),
});

const milestoneValueSchema = z.string().min(1).max(64);

const milestonesSchema = z
  .object({
    first_chat: milestoneValueSchema.optional(),
    quick_panel: milestoneValueSchema.optional(),
    folder_grant: milestoneValueSchema.optional(),
    routine_or_helper: milestoneValueSchema.optional(),
    phone_paired: milestoneValueSchema.optional(),
    expert_preview: milestoneValueSchema.optional(),
  })
  .partial();

const persistedStateSchema = z.object({
  version: z.literal(1).default(1),
  completedAt: z.string().min(1).max(64).optional(),
  skippedAt: z.string().min(1).max(64).optional(),
  checklistDismissed: z.boolean().optional(),
  interfaceMode: z.enum(["simple", "expert"]).optional(),
  milestones: milestonesSchema.optional(),
  pendingModelDownload: backgroundResumeSchema.optional(),
});

export interface OnboardingLxPersistedState {
  readonly version: 1;
  readonly completedAt?: string;
  readonly skippedAt?: string;
  readonly checklistDismissed?: boolean;
  readonly interfaceMode?: OnboardingLxInterfaceMode;
  readonly milestones?: OnboardingLxMilestones;
  readonly pendingModelDownload?: OnboardingLxBackgroundResumeState;
}

const EMPTY_STATE: OnboardingLxPersistedState = { version: 1 };

/**
 * Fork-only JSON store persisted at `<userData>/onboarding-lx-state.json`.
 * Keeps onboarding completion, checklist milestones, dismissal state, and
 * cross-exit `.part` model resume metadata. Corrupt or unreadable files fail
 * safe to an empty state without throwing.
 */
export class OnboardingLxStateStore {
  readonly #filePath: string;
  #state: OnboardingLxPersistedState;

  constructor(userDataDir: string, fileName = ONBOARDING_LX_STATE_FILENAME) {
    this.#filePath = path.join(userDataDir, fileName);
    this.#state = this.#load();
  }

  filePath(): string {
    return this.#filePath;
  }

  get(): OnboardingLxPersistedState {
    return this.#state;
  }

  update(
    patch: Partial<Omit<OnboardingLxPersistedState, "version">>,
  ): OnboardingLxPersistedState {
    const merged: Record<string, unknown> = {
      ...this.#state,
      ...patch,
      version: 1,
    };
    for (const [key, value] of Object.entries(merged)) {
      if (value === undefined) delete merged[key];
    }
    const parsed = persistedStateSchema.safeParse(merged);
    this.#state = parsed.success ? parsed.data : EMPTY_STATE;
    this.#save(this.#state);
    return this.#state;
  }

  applyPatch(patch: OnboardingLxStatePatch): OnboardingLxPersistedState {
    const next: Record<string, unknown> = {
      ...this.#state,
      version: 1,
    };
    if (patch.completedAt !== undefined) {
      if (patch.completedAt === null) delete next.completedAt;
      else next.completedAt = patch.completedAt;
    }
    if (patch.skippedAt !== undefined) {
      if (patch.skippedAt === null) delete next.skippedAt;
      else next.skippedAt = patch.skippedAt;
    }
    if (patch.checklistDismissed !== undefined) {
      next.checklistDismissed = patch.checklistDismissed;
    }
    if (patch.interfaceMode !== undefined) {
      if (patch.interfaceMode === null) delete next.interfaceMode;
      else next.interfaceMode = patch.interfaceMode;
    }
    if (patch.milestones) {
      const mergedMilestones: Record<string, string> = {
        ...(this.#state.milestones ?? {}),
      };
      for (const id of ONBOARDING_LX_MILESTONE_IDS) {
        const value = patch.milestones[id];
        if (value === undefined) continue;
        if (value === null) delete mergedMilestones[id];
        else mergedMilestones[id] = value;
      }
      if (Object.keys(mergedMilestones).length > 0) {
        next.milestones = mergedMilestones;
      } else {
        delete next.milestones;
      }
    }
    const parsed = persistedStateSchema.safeParse(next);
    this.#state = parsed.success ? parsed.data : EMPTY_STATE;
    this.#save(this.#state);
    return this.#state;
  }

  markMilestone(
    id: OnboardingLxMilestoneId,
    timestampIso: string,
  ): OnboardingLxPersistedState {
    if (this.#state.milestones?.[id]) return this.#state;
    return this.applyPatch({ milestones: { [id]: timestampIso } });
  }

  #load(): OnboardingLxPersistedState {
    try {
      const text = readFileSync(this.#filePath, "utf8");
      const raw: unknown = JSON.parse(text.replace(/^\uFEFF/u, ""));
      const parsed = persistedStateSchema.safeParse(raw);
      return parsed.success ? parsed.data : EMPTY_STATE;
    } catch {
      return EMPTY_STATE;
    }
  }

  #save(value: OnboardingLxPersistedState): void {
    try {
      mkdirSync(path.dirname(this.#filePath), { recursive: true, mode: 0o700 });
      const staged = `${this.#filePath}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(staged, `${JSON.stringify(value, null, 2)}\n`, {
        mode: 0o600,
      });
      renameSync(staged, this.#filePath);
    } catch {
      // Persistence failure never blocks onboarding UI progression.
    }
  }
}
