import {
  AiBrain01Icon,
  AnalyticsUpIcon,
  BookOpen01Icon,
  CleanIcon,
  Clock04Icon,
  CpuSettingsIcon,
  FileCodeIcon,
  Globe02Icon,
  HelpCircleIcon,
  Layers01Icon,
  MagicWand01Icon,
  MessageAdd01Icon,
  NoteEditIcon,
  Rocket01Icon,
  Settings01Icon,
  SparklesIcon,
  Target02Icon,
  UserGroupIcon,
  WorkflowSquare06Icon,
} from "@hugeicons/core-free-icons";

import type { IconSvgElement } from "@/components/ui/icon";
import type { TeamHubRuntimeCommand } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import type {
  ComposerSlashBadge,
  ComposerSlashCommand,
} from "../message-composer-references";
import { runtimeSlashMessages as m } from "./runtime-slash.messages";

export const RUNTIME_COMMAND_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
export const MAX_RUNTIME_COMMAND_NAME_LENGTH = 64;

/**
 * Commands that MUST NEVER route to Layer 1 passthrough regardless of what a
 * runtime advertises.
 */
export const LAYER1_EXCLUDED_COMMANDS: ReadonlySet<string> = new Set([
  "btw",
  "skills",
  "usage",
]);

/**
 * Layer 2 cross-runtime native LingerX actions (Room actions + Session shortcuts).
 * Note: `compact` is handled specially — bare `/compact` routes to Layer 2,
 * while `/compact <instructions>` on Antigravity routes to Layer 1 passthrough.
 */
export const LAYER2_NATIVE_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "btw",
  "jury",
  "teach",
  "skills",
  "context",
  "model",
  "effort",
  "usage",
  "clear",
  "new",
  "diff",
]);

export type Layer3GuidanceCategory =
  | "voice"
  | "settings"
  | "window"
  | "session"
  | "integrations"
  | "usageQuota"
  | "help";

/**
 * Layer 3 hidden CLI-only commands. Never displayed in the `/` completion menu;
 * intercepted on submit with a concise localized notice pointing to the
 * corresponding LingerX UI feature.
 */
export const LAYER3_UNSUPPORTED_COMMANDS: ReadonlyMap<
  string,
  Layer3GuidanceCategory
> = new Map<string, Layer3GuidanceCategory>([
  ["exit", "window"],
  ["quit", "window"],
  ["detach", "window"],
  ["logout", "window"],
  ["open", "window"],
  ["copy", "window"],
  ["remote-control", "window"],
  ["config", "settings"],
  ["settings", "settings"],
  ["theme", "settings"],
  ["keybindings", "settings"],
  ["statusline", "settings"],
  ["thinking", "settings"],
  ["migrate-agent-settings", "settings"],
  ["title", "session"],
  ["resume", "session"],
  ["fork", "session"],
  ["branch", "session"],
  ["rewind", "session"],
  ["undo", "session"],
  ["rename", "session"],
  ["tasks", "session"],
  ["artifact", "session"],
  ["projects", "session"],
  ["agents", "integrations"],
  ["permissions", "integrations"],
  ["mcp", "integrations"],
  ["hooks", "integrations"],
  ["plugin", "integrations"],
  ["add-dir", "integrations"],
  ["credentials", "integrations"],
  ["credits", "usageQuota"],
  ["voice", "voice"],
  ["help", "help"],
  ["changelog", "help"],
  ["feedback", "help"],
]);

export interface StaticLayer1CommandSpec {
  readonly name: string;
  readonly everydayVisible: boolean;
  readonly title: Message;
  readonly description: Message;
  readonly hint: Message;
  readonly icon: IconSvgElement;
  readonly badge?: ComposerSlashBadge;
  readonly keywords: readonly string[];
}

export const STATIC_ANTIGRAVITY_LAYER1_CATALOG: readonly StaticLayer1CommandSpec[] =
  [
    {
      name: "goal",
      everydayVisible: true,
      title: m.cmdGoalTitle,
      description: m.cmdGoalDescription,
      hint: m.cmdGoalHint,
      icon: Target02Icon,
      keywords: ["goal", "verify", "objective", "autonomous", "finish"],
    },
    {
      name: "plan",
      everydayVisible: true,
      title: m.cmdPlanTitle,
      description: m.cmdPlanDescription,
      hint: m.cmdPlanHint,
      icon: NoteEditIcon,
      keywords: ["plan", "design", "outline", "roadmap", "draft"],
    },
    {
      name: "compact",
      everydayVisible: true,
      title: m.cmdCompactTitle,
      description: m.cmdCompactDescription,
      hint: m.cmdCompactHint,
      icon: CleanIcon,
      keywords: ["compact", "summarize", "memory", "context", "compress"],
    },
    {
      name: "browser",
      everydayVisible: true,
      title: m.cmdBrowserTitle,
      description: m.cmdBrowserDescription,
      hint: m.cmdBrowserHint,
      icon: Globe02Icon,
      keywords: ["browser", "web", "page", "url", "check"],
    },
    {
      name: "grill-me",
      everydayVisible: false,
      title: m.cmdGrillMeTitle,
      description: m.cmdGrillMeDescription,
      hint: m.cmdGrillMeHint,
      icon: HelpCircleIcon,
      keywords: ["grill", "interview", "clarify", "questions", "requirements"],
    },
    {
      name: "schedule",
      everydayVisible: false,
      title: m.cmdScheduleTitle,
      description: m.cmdScheduleDescription,
      hint: m.cmdScheduleHint,
      icon: Clock04Icon,
      keywords: ["schedule", "timer", "cron", "reminder", "delay"],
    },
    {
      name: "swarm",
      everydayVisible: false,
      title: m.cmdSwarmTitle,
      description: m.cmdSwarmDescription,
      hint: m.cmdSwarmHint,
      icon: UserGroupIcon,
      badge: "quotaHeavy",
      keywords: ["swarm", "parallel", "helpers", "fanout", "workers"],
    },
    {
      name: "teamwork",
      everydayVisible: false,
      title: m.cmdTeamworkTitle,
      description: m.cmdTeamworkDescription,
      hint: m.cmdTeamworkHint,
      icon: SparklesIcon,
      badge: "paidPlanOnly",
      keywords: ["teamwork", "team", "specialists", "coordinate", "multi"],
    },
    {
      name: "boost",
      everydayVisible: false,
      title: m.cmdBoostTitle,
      description: m.cmdBoostDescription,
      hint: m.cmdBoostHint,
      icon: Rocket01Icon,
      badge: "paidPlanOnly",
      keywords: ["boost", "deep", "reasoning", "verify", "hard"],
    },
    {
      name: "learn",
      everydayVisible: false,
      title: m.cmdLearnTitle,
      description: m.cmdLearnDescription,
      hint: m.cmdLearnHint,
      icon: BookOpen01Icon,
      keywords: ["learn", "lesson", "remember", "preference", "correction"],
    },
    {
      name: "run-workflow",
      everydayVisible: false,
      title: m.cmdRunWorkflowTitle,
      description: m.cmdRunWorkflowDescription,
      hint: m.cmdRunWorkflowHint,
      icon: WorkflowSquare06Icon,
      keywords: ["workflow", "pipeline", "script", "orchestrate", "automation"],
    },
    {
      name: "agy-customizations",
      everydayVisible: false,
      title: m.cmdAgyCustomizationsTitle,
      description: m.cmdAgyCustomizationsDescription,
      hint: m.cmdAgyCustomizationsHint,
      icon: Settings01Icon,
      keywords: ["customizations", "skills", "rules", "extensions", "agy"],
    },
    {
      name: "antigravity-guide",
      everydayVisible: false,
      title: m.cmdAntigravityGuideTitle,
      description: m.cmdAntigravityGuideDescription,
      hint: m.cmdAntigravityGuideHint,
      icon: BookOpen01Icon,
      keywords: ["antigravity", "guide", "plans", "models", "features"],
    },
  ];

const STATIC_LAYER1_BY_NAME: ReadonlyMap<string, StaticLayer1CommandSpec> =
  new Map(STATIC_ANTIGRAVITY_LAYER1_CATALOG.map((spec) => [spec.name, spec]));

export function normalizeRuntimeCommandSlug(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^\/+/, "").toLowerCase();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_RUNTIME_COMMAND_NAME_LENGTH ||
    !RUNTIME_COMMAND_SLUG_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function isExcludedFromLayer1(name: string): boolean {
  return (
    LAYER1_EXCLUDED_COMMANDS.has(name) ||
    LAYER2_NATIVE_ONLY_COMMANDS.has(name) ||
    LAYER3_UNSUPPORTED_COMMANDS.has(name)
  );
}

export interface ResolvedLayer1Catalog {
  /** Authoritative set of allowed Layer 1 command names for submission routing. */
  readonly allowedNames: ReadonlySet<string>;
  /** Menu entries filtered for the current Everyday / Engineering mode. */
  readonly menuCommands: readonly ComposerSlashCommand[];
  /** Whether `/compact <instructions>` is supported as a Layer 1 passthrough. */
  readonly supportsLayer1Compact: boolean;
}

function formatDynamicTitle(name: string): string {
  return name
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Fuses dynamically advertised runtime `available_commands` with the static
 * localized Antigravity catalog, enforcing exclusions (`btw`, `skills`, `usage`,
 * Layer 2 native actions, and Layer 3 CLI-only commands) and Everyday Mode
 * filtering.
 */
export function buildLayer1RuntimeCatalog(input: {
  readonly availableCommands?: readonly TeamHubRuntimeCommand[];
  readonly runtimeType?: string;
  readonly simpleMode: boolean;
  readonly t: Translate;
}): ResolvedLayer1Catalog {
  const { availableCommands, runtimeType, simpleMode, t } = input;
  const isAntigravity = runtimeType === "antigravity";

  // Deduplicate and sanitize advertised commands.
  const advertised: Array<{
    readonly name: string;
    readonly description?: string;
    readonly hint?: string;
  }> = [];
  const seen = new Set<string>();
  if (Array.isArray(availableCommands)) {
    for (const raw of availableCommands) {
      if (!raw || typeof raw !== "object" || typeof raw.name !== "string") {
        continue;
      }
      const slug = normalizeRuntimeCommandSlug(raw.name);
      if (!slug || seen.has(slug) || isExcludedFromLayer1(slug)) continue;
      seen.add(slug);
      const description =
        typeof raw.description === "string"
          ? raw.description.trim() || undefined
          : undefined;
      const rawHint =
        raw.input && typeof raw.input === "object" ? raw.input.hint : undefined;
      const hint =
        typeof rawHint === "string" ? rawHint.trim() || undefined : undefined;
      advertised.push({
        name: slug,
        description,
        hint,
      });
    }
  }

  const allowedNames = new Set<string>();
  const menuCommands: ComposerSlashCommand[] = [];
  const noopSelect = () => undefined;

  if (advertised.length > 0) {
    // Advertised list is the authoritative allowlist, enriched with static metadata.
    for (const entry of advertised) {
      allowedNames.add(entry.name);
      const staticSpec = STATIC_LAYER1_BY_NAME.get(entry.name);
      if (staticSpec) {
        if (simpleMode && !staticSpec.everydayVisible) continue;
        menuCommands.push({
          id: `runtime:${entry.name}`,
          command: `/${entry.name}`,
          title: t(staticSpec.title),
          description: t(staticSpec.description),
          hint: t(staticSpec.hint),
          icon: staticSpec.icon,
          badge: staticSpec.badge,
          keywords: staticSpec.keywords,
          mode: "prefix",
          section: "engine",
          onSelect: noopSelect,
        });
      } else if (!simpleMode) {
        menuCommands.push({
          id: `runtime:${entry.name}`,
          command: `/${entry.name}`,
          title: formatDynamicTitle(entry.name),
          description:
            entry.description ??
            t(m.dynamicCommandFallbackDescription, { name: entry.name }),
          hint:
            entry.hint ?? t(m.dynamicCommandFallbackHint, { name: entry.name }),
          icon: MagicWand01Icon,
          keywords: [entry.name, ...entry.name.split(/[-_]+/)],
          mode: "prefix",
          section: "engine",
          onSelect: noopSelect,
        });
      }
    }
  } else if (isAntigravity) {
    // Fallback to static Antigravity catalog when an older daemon or cold session
    // has not yet advertised `available_commands`.
    for (const spec of STATIC_ANTIGRAVITY_LAYER1_CATALOG) {
      if (isExcludedFromLayer1(spec.name)) continue;
      allowedNames.add(spec.name);
      if (simpleMode && !spec.everydayVisible) continue;
      menuCommands.push({
        id: `runtime:${spec.name}`,
        command: `/${spec.name}`,
        title: t(spec.title),
        description: t(spec.description),
        hint: t(spec.hint),
        icon: spec.icon,
        badge: spec.badge,
        keywords: spec.keywords,
        mode: "prefix",
        section: "engine",
        onSelect: noopSelect,
      });
    }
  }

  return {
    allowedNames,
    menuCommands,
    supportsLayer1Compact: allowedNames.has("compact"),
  };
}

export interface SessionShortcutHandlers {
  readonly onClear: () => void;
  readonly onCompact: () => void;
  readonly onContext: () => void;
  readonly onDiff: () => void;
  readonly onEffort: () => void;
  readonly onModel: () => void;
  readonly onNew: () => void;
  readonly onUsage: () => void;
}

/**
 * Builds cross-runtime Layer 2 Session shortcuts.
 * - Everyday Mode: only `/compact` (if not already provided in Engine modes).
 * - Engineering Mode: `/compact` (if not already in Engine modes), `/context`,
 *   `/model`, `/effort`, `/usage`, `/diff`, `/clear`, `/new`.
 */
export function buildSessionShortcutCommands(input: {
  readonly handlers: SessionShortcutHandlers;
  readonly includeCompactInSession: boolean;
  readonly simpleMode: boolean;
  readonly t: Translate;
}): readonly ComposerSlashCommand[] {
  const { handlers, includeCompactInSession, simpleMode, t } = input;
  const commands: ComposerSlashCommand[] = [];

  if (includeCompactInSession) {
    commands.push({
      id: "session:compact",
      command: "/compact",
      title: t(m.cmdCompactTitle),
      description: t(m.cmdCompactDescription),
      hint: t(m.cmdCompactHint),
      icon: CleanIcon,
      keywords: ["compact", "summarize", "memory", "context", "compress"],
      mode: "action",
      section: "session",
      voiceRisk: "never",
      onSelect: () => handlers.onCompact(),
    });
  }

  if (simpleMode) {
    return commands;
  }

  commands.push(
    {
      id: "session:context",
      command: "/context",
      title: t(m.cmdContextTitle),
      description: t(m.cmdContextDescription),
      hint: t(m.cmdContextHint),
      icon: Layers01Icon,
      keywords: ["context", "window", "tokens", "gauge", "memory"],
      mode: "action",
      section: "session",
      onSelect: () => handlers.onContext(),
    },
    {
      id: "session:model",
      command: "/model",
      title: t(m.cmdModelTitle),
      description: t(m.cmdModelDescription),
      hint: t(m.cmdModelHint),
      icon: CpuSettingsIcon,
      keywords: ["model", "switch", "provider", "engine"],
      mode: "action",
      section: "session",
      onSelect: () => handlers.onModel(),
    },
    {
      id: "session:effort",
      command: "/effort",
      title: t(m.cmdEffortTitle),
      description: t(m.cmdEffortDescription),
      hint: t(m.cmdEffortHint),
      icon: AiBrain01Icon,
      keywords: ["effort", "thinking", "reasoning", "depth"],
      mode: "action",
      section: "session",
      onSelect: () => handlers.onEffort(),
    },
    {
      id: "session:usage",
      command: "/usage",
      title: t(m.cmdUsageTitle),
      description: t(m.cmdUsageDescription),
      hint: t(m.cmdUsageHint),
      icon: AnalyticsUpIcon,
      keywords: ["usage", "tokens", "quota", "allowance", "stats"],
      mode: "action",
      section: "session",
      onSelect: () => handlers.onUsage(),
    },
    {
      id: "session:diff",
      command: "/diff",
      title: t(m.cmdDiffTitle),
      description: t(m.cmdDiffDescription),
      hint: t(m.cmdDiffHint),
      icon: FileCodeIcon,
      keywords: ["diff", "changes", "files", "patch", "turn"],
      mode: "action",
      section: "session",
      onSelect: () => handlers.onDiff(),
    },
    {
      id: "session:clear",
      command: "/clear",
      title: t(m.cmdClearTitle),
      description: t(m.cmdClearDescription),
      hint: t(m.cmdClearHint),
      icon: CleanIcon,
      keywords: ["clear", "reset", "fresh", "restart"],
      mode: "action",
      section: "session",
      voiceRisk: "never",
      onSelect: () => handlers.onClear(),
    },
    {
      id: "session:new",
      command: "/new",
      title: t(m.cmdNewTitle),
      description: t(m.cmdNewDescription),
      hint: t(m.cmdNewHint),
      icon: MessageAdd01Icon,
      keywords: ["new", "fresh", "chat", "conversation"],
      mode: "action",
      section: "session",
      voiceRisk: "never",
      onSelect: () => handlers.onNew(),
    },
  );

  return commands;
}

export function resolveLayer3GuidanceMessage(category: Layer3GuidanceCategory) {
  switch (category) {
    case "voice":
      return m.layer3Voice;
    case "settings":
      return m.layer3Settings;
    case "window":
      return m.layer3Window;
    case "session":
      return m.layer3Session;
    case "integrations":
      return m.layer3Integrations;
    case "usageQuota":
      return m.layer3UsageQuota;
    case "help":
      return m.layer3Help;
  }
}
