export type ParsedSkillFilterQuery =
  | { readonly kind: "empty" }
  | {
      readonly kind: "slash";
      /** Lowercased text following a single leading "/". Empty when only "/" was entered. */
      readonly prefix: string;
      readonly raw: string;
    }
  | {
      readonly kind: "text";
      readonly query: string;
    };

export interface SkillFilterTarget {
  /** Skill names displayed with a leading "/" in the UI (e.g. skill.name, package_name). */
  readonly slashNames: ReadonlyArray<string | null | undefined>;
  /** Additional searchable fields (description, skill_id, access_scope, runtime label, etc.). */
  readonly fields?: ReadonlyArray<string | null | undefined>;
}

function normalizeSlashSkillName(value: string | null | undefined): string {
  if (!value) return "";
  return value.trim().replace(/^\/+/u, "").toLocaleLowerCase();
}

/**
 * Parses a user-entered Skill filter query.
 * - Blank or whitespace-only input is treated as unfiltered (`kind: "empty"`).
 * - Queries beginning with "/" match against displayed slash command names (`/{name}`)
 *   without matching unrelated prose or descriptions, and a bare "/" matches nothing.
 * - All other queries perform case-insensitive substring matching across names and fields,
 *   preserving non-prefix slash searches such as "ci/cd" or "scripts/".
 */
export function parseSkillFilterQuery(
  rawQuery: string,
): ParsedSkillFilterQuery {
  const normalized = rawQuery.trim().toLocaleLowerCase();
  if (!normalized) {
    return { kind: "empty" };
  }
  if (normalized.startsWith("/")) {
    return {
      kind: "slash",
      prefix: normalized.slice(1),
      raw: normalized,
    };
  }
  return {
    kind: "text",
    query: normalized,
  };
}

export function isSkillFilterActive(query: ParsedSkillFilterQuery): boolean {
  return query.kind !== "empty";
}

export function matchesSkillFilter(
  query: ParsedSkillFilterQuery | string,
  target: SkillFilterTarget,
): boolean {
  const parsed =
    typeof query === "string" ? parseSkillFilterQuery(query) : query;

  switch (parsed.kind) {
    case "empty":
      return true;
    case "slash":
      if (parsed.prefix.length === 0) {
        return false;
      }
      return target.slashNames.some((rawName) => {
        const bare = normalizeSlashSkillName(rawName);
        return bare.length > 0 && bare.startsWith(parsed.prefix);
      });
    case "text": {
      const haystack = [...target.slashNames, ...(target.fields ?? [])]
        .filter((value): value is string => Boolean(value))
        .join(" ")
        .toLocaleLowerCase();
      return haystack.includes(parsed.query);
    }
    default: {
      const _exhaustive: never = parsed;
      return _exhaustive;
    }
  }
}
