import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import type {
  ComputerPermissionAction,
  ComputerPermissionStatus,
} from "./computer-permissions-api";
import { computersMessages } from "./computers.messages";
import type {
  DesktopExtendedPermissionId,
  DesktopPermissionOverview,
  DesktopPermissionOverviewEntry,
  DesktopPermissionStep,
  DesktopPromptablePermissionId,
} from "./desktop-computer";

type Subject = ComputerPermissionAction["subject"];
type PermissionId = NonNullable<ComputerPermissionAction["permission"]>;
export type AnyMacPermissionId = DesktopExtendedPermissionId;

export interface MacPermissionEntry {
  id: string;
  prompt: "available" | "settings_only";
  relaunch_required: boolean;
  state: "granted" | "denied" | "not_determined" | "unknown";
}

export interface ComputerPermissionSummary {
  total: number;
  granted: number;
  attention: number;
  relaunchRequired: boolean;
}

export function computerCanDoPath(tenantId: string, computerId: string) {
  return `/t/${encodeURIComponent(tenantId)}/settings/computers/${encodeURIComponent(computerId)}/can-do`;
}

export const computerPermissionNames: Record<PermissionId, string> = {
  accessibility: "Accessibility",
  screen_recording: "Screen Recording",
};

export const computerSubjectNames: Record<Subject, string> = {
  computer_use: "Computer use",
  linger: "LingerX",
};

export const computerPermissionStates: Record<
  MacPermissionEntry["state"],
  string
> = {
  denied: "Not allowed",
  granted: "Granted",
  not_determined: "Not requested yet",
  unknown: "Unknown",
};

const permissionNameMessages: Record<AnyMacPermissionId, Message<string>> = {
  accessibility: computersMessages.permissionAccessibility,
  app_management: computersMessages.permissionAppManagement,
  automation: computersMessages.permissionAutomation,
  folders: computersMessages.permissionFolders,
  full_disk: computersMessages.permissionFullDisk,
  microphone: computersMessages.permissionMicrophone,
  screen_recording: computersMessages.permissionScreenRecording,
};

const lingerDescriptionMessages: Record<AnyMacPermissionId, Message<string>> = {
  accessibility: computersMessages.descAccessibility,
  app_management: computersMessages.descAppManagement,
  automation: computersMessages.descAutomation,
  folders: computersMessages.descFolders,
  full_disk: computersMessages.descFullDisk,
  microphone: computersMessages.descMicrophone,
  screen_recording: computersMessages.descScreenRecording,
};

const computerUseDescriptionMessages: Partial<
  Record<AnyMacPermissionId, Message<string>>
> = {
  accessibility: computersMessages.descCuaAccessibility,
  screen_recording: computersMessages.descCuaScreenRecording,
};

const subjectNameMessages: Record<Subject, Message<string>> = {
  computer_use: computersMessages.subjectComputerUse,
  linger: computersMessages.subjectLinger,
};

const permissionStateMessages: Record<
  MacPermissionEntry["state"],
  Message<string>
> = {
  denied: computersMessages.permissionDenied,
  granted: computersMessages.permissionGranted,
  not_determined: computersMessages.permissionNotDetermined,
  unknown: computersMessages.permissionUnknown,
};

export function computerPermissionName(
  permission: string,
  t: Translate = translate,
) {
  if (Object.hasOwn(permissionNameMessages, permission)) {
    return t(permissionNameMessages[permission as AnyMacPermissionId]);
  }
  return typeof permission === "string" && permission.trim()
    ? permission.trim()
    : t(computersMessages.permissionUnknown);
}

export function computerPermissionDescription(
  subject: string,
  permission: string,
  t: Translate = translate,
): string | undefined {
  if (
    subject === "computer_use" &&
    Object.hasOwn(computerUseDescriptionMessages, permission)
  ) {
    const message =
      computerUseDescriptionMessages[permission as AnyMacPermissionId];
    return message ? t(message) : undefined;
  }
  if (
    subject === "linger" &&
    Object.hasOwn(lingerDescriptionMessages, permission)
  ) {
    return t(lingerDescriptionMessages[permission as AnyMacPermissionId]);
  }
  return undefined;
}

export function computerSubjectName(subject: string, t: Translate = translate) {
  if (Object.hasOwn(subjectNameMessages, subject)) {
    return t(subjectNameMessages[subject as Subject]);
  }
  return typeof subject === "string" && subject.trim()
    ? subject.trim()
    : t(computersMessages.permissionUnknown);
}

export function computerPermissionStateLabel(
  state: MacPermissionEntry["state"],
  t: Translate = translate,
) {
  if (Object.hasOwn(permissionStateMessages, state)) {
    return t(permissionStateMessages[state]);
  }
  return typeof state === "string" && state.trim()
    ? state.trim()
    : t(computersMessages.permissionUnknown);
}

/** The one step that moves a TeamHub permission forward. Granted permissions wait. */
export function nextComputerPermissionStep(
  subject: Subject,
  entry: {
    id: PermissionId;
    prompt: "available" | "settings_only";
    relaunch_required: boolean;
    state: "granted" | "denied" | "not_determined" | "unknown";
  },
): ComputerPermissionAction | undefined {
  if (entry.state === "granted" && !entry.relaunch_required) return undefined;
  if (entry.relaunch_required) {
    return { action: "relaunch", permission: entry.id, subject };
  }
  if (entry.prompt === "available" && entry.state === "not_determined") {
    return { action: "prompt", permission: entry.id, subject };
  }
  return { action: "open_settings", permission: entry.id, subject };
}

const isPromptableDesktopPermission = (
  id: DesktopExtendedPermissionId,
): id is DesktopPromptablePermissionId =>
  id === "screen_recording" ||
  id === "accessibility" ||
  id === "microphone" ||
  id === "automation" ||
  id === "folders";

/** Next step for an extended local Desktop macOS permission entry. */
export function nextDesktopPermissionStep(
  entry: DesktopPermissionOverviewEntry,
): DesktopPermissionStep | undefined {
  if (entry.state === "granted" && !entry.relaunch_required) return undefined;
  if (entry.relaunch_required) {
    return { action: "relaunch", subject: "linger" };
  }
  if (
    entry.prompt === "available" &&
    entry.state === "not_determined" &&
    isPromptableDesktopPermission(entry.id)
  ) {
    return { action: "prompt", permission: entry.id, subject: "linger" };
  }
  return { action: "open_settings", permission: entry.id, subject: "linger" };
}

export function computerPermissionActionLabel(
  action: ComputerPermissionAction,
  t: Translate = translate,
) {
  const permission = action.permission
    ? computerPermissionName(action.permission, t)
    : t(computersMessages.permissionFallbackGrant);
  if (action.action === "relaunch") {
    return t(computersMessages.actionRelaunchPermission, { permission });
  }
  if (action.action === "prompt") {
    return t(computersMessages.actionPromptPermission, { permission });
  }
  return t(computersMessages.actionOpenSettingsPermission, { permission });
}

export function desktopPermissionActionLabel(
  step: DesktopPermissionStep,
  t: Translate = translate,
) {
  if (step.action === "relaunch") {
    return t(computersMessages.actionRelaunchLinger);
  }
  const permission = computerPermissionName(step.permission, t);
  if (step.action === "prompt") {
    return t(computersMessages.actionPromptPermission, { permission });
  }
  return t(computersMessages.actionOpenSettingsPermission, { permission });
}

/**
 * Summarizes core macOS permission readiness for badges and entry rows.
 * Optional (`full_disk`) and unprobeable (`app_management`) items are excluded
 * from the attention count so the Mac can cleanly reach "All set".
 */
export function summarizeComputerPermissions(
  status?: ComputerPermissionStatus,
  overview?: DesktopPermissionOverview,
): ComputerPermissionSummary | undefined {
  const entries: Array<{
    id: string;
    state: string;
    relaunch_required: boolean;
  }> = [];

  if (status && Array.isArray(status.subjects) && status.subjects.length > 0) {
    for (const subject of status.subjects) {
      if (!subject || typeof subject !== "object") continue;
      for (const entry of Array.isArray(subject.permissions)
        ? subject.permissions
        : []) {
        if (!entry || typeof entry !== "object") continue;
        entries.push(entry);
      }
    }
  } else if (overview && Array.isArray(overview.permissions)) {
    for (const entry of overview.permissions) {
      if (!entry || typeof entry !== "object") continue;
      if (
        entry.id === "screen_recording" ||
        entry.id === "accessibility" ||
        entry.id === "microphone"
      ) {
        entries.push(entry);
      }
    }
  }

  if (entries.length === 0) return undefined;

  let granted = 0;
  let relaunchRequired = false;
  for (const entry of entries) {
    if (entry.relaunch_required) relaunchRequired = true;
    if (entry.state === "granted" && !entry.relaunch_required) granted += 1;
  }

  return {
    attention: entries.length - granted,
    granted,
    relaunchRequired,
    total: entries.length,
  };
}
