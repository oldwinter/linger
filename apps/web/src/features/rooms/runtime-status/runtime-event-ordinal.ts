/**
 * Defensive parsing and deterministic ordering for TeamHub runtime presentation
 * event ordinals (`event_ordinal`). Handles missing, null, or malformed legacy
 * ordinals without throwing BigInt SyntaxErrors or reversing input order.
 */

export interface EventOrdinalSortKey {
  readonly hasAnchor: boolean;
  readonly inputIndex: number;
  readonly primary: bigint;
  readonly subIndex: number;
}

const NON_NEGATIVE_INTEGER_STRING_PATTERN = /^\d+$/u;

export function parseValidEventOrdinal(ordinal: unknown): bigint | undefined {
  if (typeof ordinal === "bigint") {
    return ordinal >= 0n ? ordinal : undefined;
  }
  if (
    typeof ordinal === "number" &&
    Number.isSafeInteger(ordinal) &&
    ordinal >= 0
  ) {
    return BigInt(ordinal);
  }
  if (typeof ordinal === "string") {
    const trimmed = ordinal.trim();
    if (NON_NEGATIVE_INTEGER_STRING_PATTERN.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  return undefined;
}

export function buildEventOrdinalSortKey(
  ordinal: unknown,
  inputIndex: number,
  runningMaxValidOrdinal: bigint | undefined,
): {
  readonly nextMaxValidOrdinal: bigint | undefined;
  readonly sortKey: EventOrdinalSortKey;
  readonly validOrdinal: bigint | undefined;
} {
  const validOrdinal = parseValidEventOrdinal(ordinal);
  if (validOrdinal !== undefined) {
    const nextMaxValidOrdinal =
      runningMaxValidOrdinal === undefined ||
      validOrdinal > runningMaxValidOrdinal
        ? validOrdinal
        : runningMaxValidOrdinal;
    return {
      nextMaxValidOrdinal,
      sortKey: {
        hasAnchor: true,
        inputIndex,
        primary: validOrdinal,
        subIndex: 0,
      },
      validOrdinal,
    };
  }
  if (runningMaxValidOrdinal !== undefined) {
    return {
      nextMaxValidOrdinal: runningMaxValidOrdinal,
      sortKey: {
        hasAnchor: true,
        inputIndex,
        primary: runningMaxValidOrdinal,
        subIndex: inputIndex + 1,
      },
      validOrdinal: undefined,
    };
  }
  return {
    nextMaxValidOrdinal: undefined,
    sortKey: {
      hasAnchor: false,
      inputIndex,
      primary: 0n,
      subIndex: inputIndex,
    },
    validOrdinal: undefined,
  };
}

export function compareEventOrdinalSortKeys(
  left: EventOrdinalSortKey,
  right: EventOrdinalSortKey,
): number {
  if (left.hasAnchor !== right.hasAnchor) {
    return left.hasAnchor ? 1 : -1;
  }
  if (left.primary !== right.primary) {
    return left.primary < right.primary ? -1 : 1;
  }
  if (left.subIndex !== right.subIndex) {
    return left.subIndex - right.subIndex;
  }
  return left.inputIndex - right.inputIndex;
}

/**
 * Returns a deterministically ordered copy of records by valid BigInt ordinal
 * while anchoring malformed/missing ordinals to their surrounding input
 * position so they never throw or jump ahead of earlier records.
 */
export function sortRecordsByEventOrdinal<
  T extends { readonly event_ordinal?: unknown },
>(records: readonly T[]): readonly T[] {
  let runningMaxValidOrdinal: bigint | undefined;
  const indexed = records.map((record, inputIndex) => {
    const built = buildEventOrdinalSortKey(
      record?.event_ordinal,
      inputIndex,
      runningMaxValidOrdinal,
    );
    runningMaxValidOrdinal = built.nextMaxValidOrdinal;
    return { record, sortKey: built.sortKey };
  });
  indexed.sort((left, right) =>
    compareEventOrdinalSortKeys(left.sortKey, right.sortKey),
  );
  return indexed.map((entry) => entry.record);
}

export function normalizeEventOrdinalLabel(
  ordinal: unknown,
  fallbackIndex: number,
): string {
  const parsed = parseValidEventOrdinal(ordinal);
  if (parsed !== undefined) return parsed.toString();
  return `fallback-${fallbackIndex}`;
}
