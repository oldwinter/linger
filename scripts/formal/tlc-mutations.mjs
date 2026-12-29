// Inspired by githubnext/pdd-kit (MIT)
const MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function normalizeLineEndings(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

export function validateMutationsManifest(manifest, parsedConfig) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") {
    return ["mutations manifest must be a JSON object"];
  }
  if (manifest.schemaVersion !== 1) {
    errors.push(
      `unsupported mutations schemaVersion: ${manifest.schemaVersion}`,
    );
  }
  if (!Array.isArray(manifest.mutations) || manifest.mutations.length === 0) {
    errors.push("mutations manifest must contain a non-empty mutations array");
    return errors;
  }

  const enabledChecks = new Set();
  if (parsedConfig) {
    if (parsedConfig.checkDeadlock) enabledChecks.add("NoDeadlock");
    for (const inv of parsedConfig.invariants) enabledChecks.add(inv);
    for (const prop of parsedConfig.properties) enabledChecks.add(prop);
  }

  const seenIds = new Set();
  let defaultCount = 0;

  for (const [index, mutation] of manifest.mutations.entries()) {
    const label = mutation?.id
      ? `mutation "${mutation.id}"`
      : `mutations[${index}]`;
    if (!mutation || typeof mutation !== "object") {
      errors.push(`${label} must be an object`);
      continue;
    }
    if (typeof mutation.id !== "string" || !mutation.id.trim()) {
      errors.push(`${label} requires a non-empty string id`);
    } else if (!MUTATION_ID_PATTERN.test(mutation.id)) {
      errors.push(
        `${label} id must match /^[A-Za-z0-9_-]+$/ to prevent workdir collisions`,
      );
    } else if (seenIds.has(mutation.id)) {
      errors.push(`duplicate mutation id "${mutation.id}"`);
    } else {
      seenIds.add(mutation.id);
    }
    if (
      typeof mutation.description !== "string" ||
      !mutation.description.trim()
    ) {
      errors.push(`${label} requires a non-empty string description`);
    }
    if (
      typeof mutation.expectedViolation !== "string" ||
      !mutation.expectedViolation.trim()
    ) {
      errors.push(`${label} requires a non-empty string expectedViolation`);
    } else if (parsedConfig && !enabledChecks.has(mutation.expectedViolation)) {
      errors.push(
        `${label} targets "${mutation.expectedViolation}", which is not enabled in the model .cfg`,
      );
    }
    if (mutation.defaultCounterexample === true) {
      defaultCount += 1;
    }
    if (
      mutation.expectedTraceActions !== undefined &&
      (!Array.isArray(mutation.expectedTraceActions) ||
        mutation.expectedTraceActions.some(
          (action) => typeof action !== "string" || !action.trim(),
        ))
    ) {
      errors.push(
        `${label} expectedTraceActions must be an array of non-empty strings`,
      );
    }
    if (
      mutation.expectedTraceActionSequence !== undefined &&
      (!Array.isArray(mutation.expectedTraceActionSequence) ||
        mutation.expectedTraceActionSequence.length === 0 ||
        mutation.expectedTraceActionSequence.some(
          (action) => typeof action !== "string" || !action.trim(),
        ))
    ) {
      errors.push(
        `${label} expectedTraceActionSequence must be a non-empty array of non-empty strings`,
      );
    }
    if (
      !Array.isArray(mutation.replacements) ||
      mutation.replacements.length === 0
    ) {
      errors.push(`${label} requires a non-empty replacements array`);
      continue;
    }
    for (const [repIndex, rep] of mutation.replacements.entries()) {
      if (!rep || typeof rep !== "object") {
        errors.push(`${label}.replacements[${repIndex}] must be an object`);
        continue;
      }
      if (typeof rep.find !== "string" || rep.find.length === 0) {
        errors.push(
          `${label}.replacements[${repIndex}] requires a non-empty string find`,
        );
      }
      if (typeof rep.replace !== "string") {
        errors.push(
          `${label}.replacements[${repIndex}] requires a string replace`,
        );
      }
      if (
        typeof rep.find === "string" &&
        typeof rep.replace === "string" &&
        normalizeLineEndings(rep.find) === normalizeLineEndings(rep.replace)
      ) {
        errors.push(
          `${label}.replacements[${repIndex}] is a no-op (find === replace)`,
        );
      }
    }
  }

  if (defaultCount > 1) {
    errors.push(
      `mutations manifest has ${defaultCount} defaultCounterexample entries (expected at most 1)`,
    );
  }

  return errors;
}

export function applyMutationReplacements(specText, mutation) {
  let mutated = normalizeLineEndings(specText);
  for (const [index, rep] of mutation.replacements.entries()) {
    const find = normalizeLineEndings(rep.find);
    if (find.length === 0) {
      throw new Error(
        `Mutation "${mutation.id}" replacement[${index}] requires a non-empty find pattern`,
      );
    }
    const replace = normalizeLineEndings(rep.replace);
    const parts = mutated.split(find);
    const occurrences = parts.length - 1;
    if (occurrences !== 1) {
      throw new Error(
        `Mutation "${mutation.id}" replacement[${index}] matched ${occurrences} time(s) (expected exactly 1)`,
      );
    }
    mutated = `${parts[0]}${replace}${parts[1]}`;
  }
  return mutated;
}

/**
 * Checks whether expectedSequence appears as an ordered subsequence (preserving
 * chronological order and multiplicity of repeated actions) in traceActions.
 */
export function matchOrderedActionSubsequence(traceActions, expectedSequence) {
  let cursor = 0;
  for (const action of traceActions) {
    if (
      cursor < expectedSequence.length &&
      action === expectedSequence[cursor]
    ) {
      cursor += 1;
    }
  }
  if (cursor === expectedSequence.length) {
    return { ok: true, matchedCount: cursor, remaining: [] };
  }
  return {
    ok: false,
    matchedCount: cursor,
    remaining: expectedSequence.slice(cursor),
  };
}
