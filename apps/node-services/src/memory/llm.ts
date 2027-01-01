import type { PromptArtifacts, SplitMemoryPrompt } from "./prompt.js";
import {
  readJsonFile,
  readSafeTextFile,
  writeAtomicTextFile,
} from "./fs-utils.js";
import type {
  ModelCall,
  ModelCallEffort,
  ModelCallRequest,
  ModelOwner,
  ModelChain,
  ModelChainSpec,
} from "../runtime-model-call.js";
import {
  sanitizeStructuredOutput,
  type SanitizeFieldContext,
} from "../structured-output-sanitize.js";
import { memoryLogger } from "./run-telemetry.js";

let memoryModelCall: () => ModelCall | undefined = () => undefined;

/** Memory calls the agent role's model call, which starts after Memory in the
 * same process; the source is read on every call. */
export function setMemoryModelCall(source: () => ModelCall | undefined): void {
  memoryModelCall = source;
}

interface MemoryModelDependencies {
  modelCall?: ModelCall;
}

function shouldSanitizeMemoryField(
  schemaName: string,
  { fieldPath, parent }: SanitizeFieldContext,
): boolean {
  if (schemaName === "tracking_extract") {
    return /^create\[\d+\]\.(?:content|due_text)$/u.test(fieldPath);
  }
  if (schemaName === "tracking_reconcile") {
    return /^update\[\d+\]\.(?:content|due_text)$/u.test(fieldPath);
  }
  if (schemaName === "user_memory_update") {
    return (
      fieldPath === "change_note" ||
      (/^edits\[\d+\]\.text$/u.test(fieldPath) &&
        (parent?.op === "add" || parent?.op === "replace"))
    );
  }
  if (schemaName === "proactive_guideline_update") {
    return (
      fieldPath === "change_note" ||
      /^specific\[\d+\]$/u.test(fieldPath) ||
      /^clues\[\d+\]\.(?:matter|time)$/u.test(fieldPath)
    );
  }
  if (schemaName === "memory_update") {
    return (
      /^files\[\d+\]\.content$/u.test(fieldPath) ||
      fieldPath === "title" ||
      fieldPath === "description" ||
      /^daily_work\[\d+\]\.(?:topic|text)$/u.test(fieldPath) ||
      /^(?:resolved_items|unresolved_items|changes_compared_to_yesterday|pattern)\[\d+\]$/u.test(
        fieldPath,
      ) ||
      /^tomorrow_focus\[\d+\]\.text$/u.test(fieldPath)
    );
  }
  return false;
}

function sanitizeMemoryOutput(
  schemaName: string,
  output: Record<string, unknown>,
): Record<string, unknown> {
  if (schemaName === "tracking_retract") {
    return output;
  }
  const sanitized = sanitizeStructuredOutput(output, {
    shouldSanitize: (context) => shouldSanitizeMemoryField(schemaName, context),
  });
  if (sanitized.strippedCount > 0) {
    memoryLogger().log("warn", "memory.tool_call_leak_sanitized", {
      schemaName,
      strippedCount: sanitized.strippedCount,
      removedBytes: sanitized.removedBytes,
      affectedFields: sanitized.affectedFields,
      matchedTags: sanitized.matchedTags,
      matchedTagCounts: sanitized.matchedTagCounts,
    });
  }
  return sanitized.value;
}

/**
 * Writes a Memory update the file validator accepts to the artifacts' output
 * path. A rejected answer is corrected within the Memory kind's attempts,
 * with the validator's message as the reason.
 */
export async function runValidatedMemoryModelUpdate(
  owner: ModelOwner,
  artifacts: PromptArtifacts,
  validate: (outputPath: string) => Promise<void>,
  {
    timeoutMs,
    prompt,
    ...dependencies
  }: MemoryModelDependencies &
    Pick<ModelCallRequest, "timeoutMs"> & {
      prompt?: SplitMemoryPrompt;
    } = {},
): Promise<string> {
  const write = (output: Record<string, unknown>) =>
    writeAtomicTextFile(
      artifacts.outputPath,
      `${JSON.stringify(sanitizeMemoryOutput("memory_update", output), null, 2)}\n`,
    );
  const output = await requestMemoryModel(
    {
      owner,
      ...(prompt
        ? { instructions: prompt.instructions, input: prompt.input }
        : { input: await readSafeTextFile(artifacts.promptPath) }),
      timeoutMs,
      schemaName: "memory_update",
      outputSchema: await readJsonFile<Record<string, unknown>>(
        artifacts.schemaPath,
      ),
      validate: async (candidate) => {
        await write(candidate);
        try {
          await validate(artifacts.outputPath);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
    },
    dependencies,
  );
  // A request that joined a running call never wrote this file.
  await write(output);
  return artifacts.outputPath;
}

/**
 * One system + user prompt with a strict JSON schema on the owner's Agent
 * Runtime, with the Memory kind's budget and attempts.
 */
export async function requestMemoryStructuredOutput(
  request: {
    owner: ModelOwner;
    system: string;
    user: string;
    schemaName: string;
    schema: Record<string, unknown>;
    reasoningEffort?: ModelCallEffort;
    normalize?: ModelCallRequest["normalize"];
    validate?: ModelCallRequest["validate"];
  },
  dependencies: MemoryModelDependencies = {},
): Promise<Record<string, unknown>> {
  const normalize: NonNullable<ModelCallRequest["normalize"]> = (raw) => {
    const cleaned = sanitizeMemoryOutput(request.schemaName, raw);
    return request.normalize ? request.normalize(cleaned) : cleaned;
  };
  const output = await requestMemoryModel(
    {
      owner: request.owner,
      effort: request.reasoningEffort ?? "low",
      instructions: request.system,
      input: request.user,
      schemaName: request.schemaName,
      outputSchema: request.schema,
      normalize,
      ...(request.validate ? { validate: request.validate } : {}),
    },
    dependencies,
  );
  return sanitizeMemoryOutput(request.schemaName, output);
}

/** Runs a Memory flow that splits or corrects itself; see runMemoryModelChain. */
export type MemoryModelChainRunner = <T>(
  spec: ModelChainSpec,
  body: (chain: ModelChain) => Promise<T>,
) => Promise<T>;

/**
 * Runs Memory's ordered steps on one endpoint. Each attempt queues separately;
 * the flow can split or give up after a call exhausts its attempts.
 */
export function runMemoryModelChain<T>(
  spec: ModelChainSpec,
  body: (chain: ModelChain) => Promise<T>,
  dependencies: MemoryModelDependencies = {},
): Promise<T> {
  return requireModelCall(dependencies).chain(spec, body);
}

/** The context window of the model the owner's calls run on; undefined when
 * it is unknown or no model call is available. Rejects with computer_offline
 * while the owner's Computer is offline. */
export async function memoryContextWindow(
  owner: { readonly tenantId: string; readonly ownerActorId: string },
  dependencies: MemoryModelDependencies = {},
): Promise<number | undefined> {
  const modelCall = dependencies.modelCall ?? memoryModelCall();
  return modelCall?.contextWindow?.({ owner });
}

function requireModelCall(dependencies: MemoryModelDependencies): ModelCall {
  const modelCall = dependencies.modelCall ?? memoryModelCall();
  if (!modelCall)
    throw new Error(
      "Memory model calls need the agent role and a Local Computer in this process",
    );
  return modelCall;
}

function requestMemoryModel(
  request: Omit<ModelCallRequest, "kind" | "key">,
  dependencies: MemoryModelDependencies,
): Promise<Record<string, unknown>> {
  return requireModelCall(dependencies)
    .call({ ...request, kind: "memory", key: `memory:${request.schemaName}` })
    .then(({ output }) => output);
}
