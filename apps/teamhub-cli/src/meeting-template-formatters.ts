import { renderPendingConfirmation } from "./confirmation-contract.js";
import { displayText } from "./display-text.js";
import { isDryRunPlanResult, renderDryRunPlan } from "./dry-run-contract.js";
import {
  cleanLine,
  type MeetingWorkspaceJson,
} from "./meeting-workspace-schemas.js";

function asRecord(value: unknown): MeetingWorkspaceJson | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as MeetingWorkspaceJson)
    : undefined;
}

export function renderMeetingPreferences(result: MeetingWorkspaceJson): string {
  const autoSum = result.auto_summarize_meetings === true;
  const defaultTpl = cleanLine(result.default_template_id);
  const defaultLen = cleanLine(result.default_length_mode);
  const updatedAt =
    typeof result.updated_at === "string" && result.updated_at
      ? `  updated=${cleanLine(result.updated_at)}`
      : "";
  const lines = [
    `Meeting Workspace Preferences (auto_summarize=${String(autoSum)}, default_template=${defaultTpl}, default_length=${defaultLen}${updatedAt})`,
    `State version: ${cleanLine(result.state_version)}`,
  ];
  const autoFmt = asRecord(result.auto_format_preference);
  if (autoFmt) {
    const vars = Array.isArray(autoFmt.variables)
      ? autoFmt.variables.map((v) => cleanLine(v)).filter(Boolean)
      : [];
    const instr =
      typeof autoFmt.instructions === "string"
        ? autoFmt.instructions.trim()
        : "";
    lines.push(
      `Auto format: ${instr ? displayText(instr) : "(default)"}${vars.length > 0 ? `  variables=[${vars.join(", ")}]` : ""}`,
    );
  }
  const selfProfile = asRecord(result.self_speaker_profile);
  if (selfProfile) {
    const parts: string[] = [];
    if (
      typeof selfProfile.display_name === "string" &&
      selfProfile.display_name
    ) {
      parts.push(`name=${cleanLine(selfProfile.display_name)}`);
    }
    if (
      typeof selfProfile.default_speaker_id === "string" &&
      selfProfile.default_speaker_id
    ) {
      parts.push(`speaker=${cleanLine(selfProfile.default_speaker_id)}`);
    }
    if (
      typeof selfProfile.wiki_contact_id === "string" &&
      selfProfile.wiki_contact_id
    ) {
      parts.push(`wiki=${cleanLine(selfProfile.wiki_contact_id)}`);
    }
    lines.push(
      `Self speaker profile: ${parts.length > 0 ? parts.join(", ") : "(none)"}`,
    );
  } else {
    lines.push("Self speaker profile: (none)");
  }
  return lines.join("\n");
}

export function renderMeetingPreferencesSet(
  result: MeetingWorkspaceJson,
): string {
  return isDryRunPlanResult(result)
    ? renderDryRunPlan(result, { command: ["meetings", "preferences", "set"] })
    : renderMeetingPreferences(result);
}

export function renderMeetingTemplate(result: MeetingWorkspaceJson): string {
  const id = cleanLine(result.id);
  const slug = cleanLine(result.slug);
  const kind = result.is_builtin === true ? "builtin" : "custom";
  const favTag = result.is_favorite === true ? " [favorite]" : "";
  const name = asRecord(result.name);
  const desc = asRecord(result.description);
  const nameEn = cleanLine(name?.en);
  const nameZh = cleanLine(name?.zh_cn);
  const title = nameZh && nameZh !== nameEn ? `${nameEn} / ${nameZh}` : nameEn;
  const sections = Array.isArray(result.sections)
    ? (result.sections as MeetingWorkspaceJson[])
    : [];
  const vars = Array.isArray(result.allowed_variables)
    ? result.allowed_variables.map((v) => cleanLine(v)).filter(Boolean)
    : [];
  const lines = [
    `Meeting Summary Template ${id} (slug=${slug}, ${kind}, length=${cleanLine(result.default_length_mode)})${favTag}`,
    `Name: ${title}`,
    `State version: ${cleanLine(result.state_version)}`,
  ];
  const descEn = cleanLine(desc?.en);
  if (descEn) {
    lines.push(`Description: ${descEn}`);
  }
  lines.push(`Sections (${sections.length}):`);
  for (const sec of sections) {
    const key = cleanLine(sec.key);
    const heading = cleanLine(sec.heading_en);
    const guidance = cleanLine(sec.guidance);
    lines.push(`  - ${key}: ${heading}${guidance ? ` — ${guidance}` : ""}`);
  }
  if (vars.length > 0) {
    lines.push(`Allowed variables: ${vars.join(", ")}`);
  }
  const prompt =
    typeof result.prompt_instructions === "string"
      ? result.prompt_instructions.trim()
      : "";
  if (prompt) {
    lines.push(`Prompt instructions: ${displayText(prompt)}`);
  }
  return lines.join("\n");
}

export function renderMeetingTemplatesList(
  result: MeetingWorkspaceJson,
): string {
  const items = Array.isArray(result.items)
    ? (result.items as MeetingWorkspaceJson[])
    : [];
  const defaults = Array.isArray(result.series_defaults)
    ? (result.series_defaults as MeetingWorkspaceJson[])
    : [];
  const lines = [
    `Meeting Summary Templates (${items.length} templates, ${defaults.length} series defaults)`,
    `State version: ${cleanLine(result.state_version)}`,
  ];
  for (const item of items) {
    const name = asRecord(item.name);
    const kind = item.is_builtin === true ? "builtin" : "custom";
    const fav = item.is_favorite === true ? " [favorite]" : "";
    const sectionsCount = Array.isArray(item.sections)
      ? item.sections.length
      : 0;
    lines.push(
      `  - ${cleanLine(item.id)} (${kind}, slug=${cleanLine(item.slug)}, length=${cleanLine(item.default_length_mode)}, sections=${sectionsCount})${fav}: ${cleanLine(name?.en)}`,
    );
  }
  if (defaults.length > 0) {
    lines.push("Recurring series defaults:");
    for (const def of defaults) {
      lines.push(
        `  - ${cleanLine(def.calendar_series_id)} -> template=${cleanLine(def.template_id)} (length=${cleanLine(def.length_mode)})`,
      );
    }
  }
  return lines.join("\n");
}

export function renderMeetingTemplateCreate(
  result: MeetingWorkspaceJson,
): string {
  return isDryRunPlanResult(result)
    ? renderDryRunPlan(result, {
        command: ["meetings", "templates", "create"],
      })
    : renderMeetingTemplate(result);
}

export function renderMeetingTemplateUpdate(
  result: MeetingWorkspaceJson,
): string {
  return isDryRunPlanResult(result)
    ? renderDryRunPlan(result, {
        command: ["meetings", "templates", "update"],
      })
    : renderMeetingTemplate(result);
}

export function renderMeetingTemplateFavorite(
  result: MeetingWorkspaceJson,
): string {
  return isDryRunPlanResult(result)
    ? renderDryRunPlan(result, {
        command: ["meetings", "templates", "favorite"],
      })
    : renderMeetingTemplate(result);
}

export function renderMeetingTemplateDelete(
  result: MeetingWorkspaceJson,
): string {
  return isDryRunPlanResult(result)
    ? renderDryRunPlan(result, {
        command: ["meetings", "templates", "delete"],
      })
    : renderPendingConfirmation(result);
}

export function renderMeetingSeriesDefaultSet(
  result: MeetingWorkspaceJson,
): string {
  if (isDryRunPlanResult(result)) {
    return renderDryRunPlan(result, {
      command: ["meetings", "series-defaults", "set"],
    });
  }
  return [
    `Saved recurring series default ${cleanLine(result.calendar_series_id)} -> template=${cleanLine(result.template_id)} (length=${cleanLine(result.length_mode)})`,
    `State version: ${cleanLine(result.state_version)}`,
  ].join("\n");
}

export function renderMeetingSeriesDefaultDelete(
  result: MeetingWorkspaceJson,
): string {
  if (isDryRunPlanResult(result)) {
    return renderDryRunPlan(result, {
      command: ["meetings", "series-defaults", "delete"],
    });
  }
  return `Removed recurring series default override for ${cleanLine(result.calendar_series_id)} (deleted=${String(result.deleted === true)}).`;
}
