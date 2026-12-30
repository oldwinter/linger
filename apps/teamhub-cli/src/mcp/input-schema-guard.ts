import { JSONRPC_ERROR, McpProtocolError } from "./protocol.js";

type SchemaObj = Record<string, unknown>;

function isPlainRecord(value: unknown): value is SchemaObj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeSchemaArgKey(key: string): string {
  return key
    .replace(/^--/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replaceAll("-", "_")
    .toLowerCase();
}

function keyToFlag(key: string): string {
  return `--${key.replaceAll("_", "-")}`;
}

function matchesBranchSchema(
  branch: SchemaObj,
  normalizedArgs: Readonly<Record<string, unknown>>,
): boolean {
  if (Array.isArray(branch.required)) {
    for (const reqKey of branch.required) {
      if (
        typeof reqKey === "string" &&
        !Object.hasOwn(normalizedArgs, reqKey)
      ) {
        return false;
      }
    }
  }
  if (isPlainRecord(branch.not)) {
    if (matchesBranchSchema(branch.not, normalizedArgs)) {
      return false;
    }
  }
  if (isPlainRecord(branch.properties)) {
    for (const [propKey, propSchema] of Object.entries(branch.properties)) {
      if (!Object.hasOwn(normalizedArgs, propKey)) continue;
      if (
        isPlainRecord(propSchema) &&
        Object.hasOwn(propSchema, "const") &&
        normalizedArgs[propKey] !== propSchema.const
      ) {
        return false;
      }
    }
    if (branch.additionalProperties === false) {
      for (const argKey of Object.keys(normalizedArgs)) {
        if (!Object.hasOwn(branch.properties, argKey)) {
          return false;
        }
      }
    }
  }
  return true;
}

function collectBranchKeys(branch: SchemaObj, out: Set<string>): void {
  if (Array.isArray(branch.required)) {
    for (const k of branch.required) {
      if (typeof k === "string") out.add(k);
    }
  }
  if (isPlainRecord(branch.not)) {
    collectBranchKeys(branch.not, out);
  }
  if (isPlainRecord(branch.properties)) {
    for (const k of Object.keys(branch.properties)) {
      out.add(k);
    }
  }
}

function isRecognizedCliOptionKey(
  key: string,
  allowedOptions: Readonly<Record<string, unknown>>,
): boolean {
  if (Object.hasOwn(allowedOptions, keyToFlag(key))) return true;
  if (key.endsWith("s") && key.length > 1) {
    if (Object.hasOwn(allowedOptions, keyToFlag(key.slice(0, -1)))) return true;
  }
  return false;
}

/**
 * Validates raw MCP object arguments against strict `const` and `oneOf` / `not`
 * selector constraints in a command's `inputSchema` BEFORE boolean flags with
 * value `false` are dropped during CLI argv conversion.
 */
export function validateObjectArgsAgainstInputSchema(
  inputSchema: unknown,
  rawArgs: Readonly<Record<string, unknown>>,
  allowedOptions: Readonly<Record<string, unknown>>,
): void {
  if (!isPlainRecord(inputSchema)) return;

  const schemaProperties = isPlainRecord(inputSchema.properties)
    ? inputSchema.properties
    : undefined;

  let hasExplicitPositionals = false;
  const normalizedArgs: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(rawArgs)) {
    if (value === undefined) continue;
    if (
      rawKey === "_positionals" ||
      (rawKey === "positionals" &&
        !Object.hasOwn(allowedOptions, "--positionals"))
    ) {
      hasExplicitPositionals = true;
      continue;
    }
    let key = normalizeSchemaArgKey(rawKey);
    if (
      schemaProperties &&
      !Object.hasOwn(schemaProperties, key) &&
      Object.hasOwn(schemaProperties, `${key}s`)
    ) {
      key = `${key}s`;
    }
    if (Object.hasOwn(normalizedArgs, key)) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        `Duplicate or conflicting argument for "${key}".`,
      );
    }
    normalizedArgs[key] = value;
  }

  // 1. Enforce property-level `const` constraints (e.g. `all: { const: true }`).
  if (schemaProperties) {
    for (const [key, value] of Object.entries(normalizedArgs)) {
      const propSchema = schemaProperties[key];
      if (
        isPlainRecord(propSchema) &&
        Object.hasOwn(propSchema, "const") &&
        value !== propSchema.const
      ) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          `Argument "${key}" must equal ${JSON.stringify(propSchema.const)}.`,
        );
      }
    }
  }

  // Also enforce consistent `const` constraints declared on `oneOf` branches
  // (e.g. `{ list_inboxes: { const: true } }` when no top-level properties exist).
  if (Array.isArray(inputSchema.oneOf)) {
    const branches = inputSchema.oneOf.filter(isPlainRecord);
    for (const [key, value] of Object.entries(normalizedArgs)) {
      const constValues = new Set<unknown>();
      let allBranchesDeclaringKeyHaveConst = false;
      let sawKey = false;
      for (const branch of branches) {
        if (!isPlainRecord(branch.properties)) continue;
        const prop = branch.properties[key];
        if (!isPlainRecord(prop)) continue;
        sawKey = true;
        if (!Object.hasOwn(prop, "const")) {
          allBranchesDeclaringKeyHaveConst = false;
          break;
        }
        allBranchesDeclaringKeyHaveConst = true;
        constValues.add(prop.const);
      }
      if (
        sawKey &&
        allBranchesDeclaringKeyHaveConst &&
        constValues.size > 0 &&
        !constValues.has(value)
      ) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          `Argument "${key}" does not match allowed constant value.`,
        );
      }
    }

    // 2. Enforce `oneOf` selector mutual exclusion / requirement when all
    //    referenced keys correspond to CLI options and explicit positionals
    //    were not supplied.
    if (!hasExplicitPositionals && branches.length > 0) {
      const branchKeys = new Set<string>();
      for (const branch of branches) {
        collectBranchKeys(branch, branchKeys);
      }
      const allKeysRecognized =
        branchKeys.size > 0 &&
        [...branchKeys].every((k) =>
          isRecognizedCliOptionKey(k, allowedOptions),
        );
      if (allKeysRecognized) {
        let matched = 0;
        for (const branch of branches) {
          if (matchesBranchSchema(branch, normalizedArgs)) {
            matched += 1;
          }
        }
        if (matched !== 1) {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            matched === 0
              ? "Arguments do not satisfy required mutually exclusive input schema selector."
              : "Arguments conflict across mutually exclusive input schema selectors.",
          );
        }
      }
    }
  }
}
