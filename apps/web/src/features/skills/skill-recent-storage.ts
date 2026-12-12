const RECENT_SKILLS_STORAGE_PREFIX = "linger:recent-skills:v1:";
const MAX_RECENT_SKILLS = 12;

export function readRecentSkillKeys(tenantId: string): string[] {
  if (!tenantId || typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(
      `${RECENT_SKILLS_STORAGE_PREFIX}${tenantId}`,
    );
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.length > 0,
      )
      .slice(0, MAX_RECENT_SKILLS);
  } catch {
    return [];
  }
}

export function recordRecentSkillKey(
  tenantId: string,
  skillKey: string,
): string[] {
  if (!tenantId || !skillKey) return [];
  const current = readRecentSkillKeys(tenantId);
  const next = [
    skillKey,
    ...current.filter((entry) => entry !== skillKey),
  ].slice(0, MAX_RECENT_SKILLS);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(
        `${RECENT_SKILLS_STORAGE_PREFIX}${tenantId}`,
        JSON.stringify(next),
      );
    } catch {
      // Ignore storage quota or private browsing errors.
    }
  }
  return next;
}
