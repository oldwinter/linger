import { z } from "zod";
import { teamHubIdSchema } from "../message-segments.js";

const agentNameSchema = z
  .string()
  .min(1)
  .max(120)
  .refine((value) => value.trim() !== "", "Name must not be blank.");
const agentDescriptionSchema = z.string().max(1_000);
const agentPromptSchema = z
  .string()
  .min(1)
  .max(50_000)
  .refine((value) => value.trim() !== "", "Prompt must not be blank.");

export const getAgentInputSchema = z
  .object({
    actor_id: teamHubIdSchema.describe(
      "Exact Agent Actor ID from teamhub agent list.",
    ),
  })
  .strict()
  .describe("One General Agent of the current Human sponsor to read.");

export const agentProfileSchema = z
  .object({
    actor_id: teamHubIdSchema.describe("Exact Agent Actor ID."),
    name: agentNameSchema.describe("Current Agent display name."),
    description: agentDescriptionSchema.describe(
      "Current Human-facing description of the Agent.",
    ),
    prompt: agentPromptSchema.describe(
      "Complete working instructions of the Agent.",
    ),
  })
  .strict()
  .describe("The current profile of one General Agent.");

const agentTemplateIdSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(
    /^[a-z0-9][a-z0-9-]{0,79}$/u,
    "Template ID must be lowercase kebab-case.",
  );

export const agentTemplateCategorySchema = z.enum([
  "coding",
  "releases",
  "support",
  "planning",
  "ops",
  "personal",
]);

export const listAgentTemplatesInputSchema = z
  .object({
    category: agentTemplateCategorySchema
      .optional()
      .describe("Optional template category filter."),
    q: z
      .string()
      .max(120)
      .optional()
      .describe("Optional case-insensitive search term."),
  })
  .strict()
  .describe("List built-in scenario Agent template packages.");

const agentTemplatePresetScheduleSchema = z
  .object({
    id: z.string().min(1).max(80).describe("Preset schedule identifier."),
    name: z.string().min(1).max(120).describe("Human-readable schedule name."),
    schedule: z
      .string()
      .min(1)
      .max(120)
      .describe("Human-readable cadence expression."),
    prompt: z
      .string()
      .min(1)
      .max(2000)
      .describe("Instruction executed when the schedule is enabled."),
    enabled: z
      .boolean()
      .describe(
        "Whether the schedule starts enabled (always false by default).",
      ),
  })
  .strict()
  .describe("Preset schedule recommendation included with a template.");

const agentTemplatePackageSchema = z
  .object({
    id: agentTemplateIdSchema.describe("Stable built-in template identifier."),
    name: agentNameSchema.describe("Default Agent display name."),
    category: agentTemplateCategorySchema.describe(
      "Functional category of the template.",
    ),
    description: agentDescriptionSchema.describe(
      "Human-facing summary of the template role.",
    ),
    avatar_key: z
      .string()
      .min(1)
      .max(64)
      .describe("Default built-in avatar key."),
    prompt: agentPromptSchema.describe(
      "Soul seed instructions applied when creating an Agent from this template.",
    ),
    recommended_skills: z
      .array(z.string().min(1).max(120).describe("Recommended skill name."))
      .max(50)
      .describe("Skills recommended for this template."),
    required_connectors: z
      .array(z.string().min(1).max(80).describe("Required connector key."))
      .max(50)
      .describe("External connectors needed by this template."),
    preset_schedules: z
      .array(agentTemplatePresetScheduleSchema)
      .max(20)
      .describe("Disabled-by-default schedule presets for this template."),
    report_first_rules: z
      .array(z.string().min(1).max(500).describe("Report-first safety rule."))
      .max(20)
      .describe("Report-first guardrails recommended for this template."),
    starter_default: z
      .boolean()
      .describe("Whether this template is auto-provisioned for new Humans."),
  })
  .strict()
  .describe("Built-in scenario Agent template package.");

export const listAgentTemplatesOutputSchema = z
  .object({
    items: z
      .array(agentTemplatePackageSchema)
      .max(100)
      .describe("Matching built-in scenario Agent template packages."),
  })
  .strict()
  .describe("Built-in scenario Agent templates.");

const agentLocalRuntimeTypeSchema = z.enum([
  "codex",
  "claude",
  "pi",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
]);
const agentModelSchema = z
  .string()
  .min(1)
  .max(120)
  .refine((value) => value.trim() !== "", "Model must not be blank.");
const agentReasoningEffortSchema = z
  .string()
  .min(1)
  .max(20)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/u,
    "Reasoning effort must use letters, digits, hyphens, or underscores.",
  );

export const createAgentInputSchema = z
  .object({
    name: agentNameSchema.describe("Stable role-oriented display name."),
    prompt: agentPromptSchema.describe(
      "Complete standalone working instructions for the new Agent.",
    ),
    description: agentDescriptionSchema
      .optional()
      .describe("Optional Human-facing description of the Agent."),
    template_id: agentTemplateIdSchema
      .optional()
      .describe(
        "Optional built-in Agent template ID from teamhub agent templates.",
      ),
    runtime_type: agentLocalRuntimeTypeSchema
      .optional()
      .describe(
        "Optional explicit local runtime harness override; omit to inherit from the initiating Agent or Linger.",
      ),
    model: agentModelSchema
      .optional()
      .describe(
        "Optional explicit model ID override; omit to inherit from the initiating Agent or Linger.",
      ),
    reasoning_effort: agentReasoningEffortSchema
      .optional()
      .describe(
        "Optional explicit thinking effort override; omit to inherit from the initiating Agent or Linger.",
      ),
  })
  .strict()
  .describe(
    "A new General Agent for the current Human sponsor; omitted runtime settings inherit from the initiating Agent, else Linger, else Computer default.",
  );

export const updateAgentInputSchema = z
  .object({
    actor_id: teamHubIdSchema
      .optional()
      .describe("Agent Actor ID to change; omit it to change yourself."),
    name: agentNameSchema.optional().describe("New display name."),
    description: agentDescriptionSchema
      .optional()
      .describe("New Human-facing description."),
    prompt: agentPromptSchema
      .optional()
      .describe("New complete working instructions."),
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined ||
      value.description !== undefined ||
      value.prompt !== undefined,
    "Provide a name, description or prompt.",
  )
  .describe(
    "Changes to one General Agent of the current Human sponsor; omitted fields are kept.",
  );

export const agentCreatedRuntimeSummarySchema = z
  .object({
    runtime_type: agentLocalRuntimeTypeSchema.describe(
      "Effective local runtime harness bound to the created Agent.",
    ),
    model: agentModelSchema.describe(
      "Effective model ID bound to the created Agent.",
    ),
    reasoning_effort: agentReasoningEffortSchema
      .optional()
      .describe(
        "Effective thinking effort bound to the created Agent, when supported.",
      ),
  })
  .strict()
  .describe("Effective runtime configuration bound to a newly created Agent.");

export const agentChangeOutputSchema = z
  .object({
    status: z
      .enum(["applied", "confirmation_pending"])
      .describe(
        "applied: TeamHub made the change now. confirmation_pending: it waits for the sponsor's card.",
      ),
    actor_id: teamHubIdSchema
      .optional()
      .describe("The created or changed Agent, when applied."),
    room_id: teamHubIdSchema
      .optional()
      .describe(
        "When applied, the Room a created Agent joined; when pending, the Room holding the card.",
      ),
    message_id: teamHubIdSchema
      .optional()
      .describe("The confirmation card message, when pending."),
    interaction_id: teamHubIdSchema
      .optional()
      .describe("The confirmation interaction, when pending."),
    runtime: agentCreatedRuntimeSummarySchema
      .optional()
      .describe(
        "Effective runtime, model, and reasoning effort bound to a newly created Agent.",
      ),
  })
  .strict()
  .describe("Result of creating or changing a General Agent.");

export const getAgentSchema = {
  input: getAgentInputSchema,
  output: agentProfileSchema,
};
export const listAgentTemplatesSchema = {
  input: listAgentTemplatesInputSchema,
  output: listAgentTemplatesOutputSchema,
};
export const createAgentSchema = {
  input: createAgentInputSchema,
  output: agentChangeOutputSchema,
};
export const updateAgentSchema = {
  input: updateAgentInputSchema,
  output: agentChangeOutputSchema,
};

export const dispatchAgentInputSchema = z
  .object({
    agent_id: teamHubIdSchema.describe(
      "Active General Agent Actor ID owned by your Sponsor.",
    ),
    content: z
      .string()
      .refine((value) => value.trim().length > 0, "Content must not be blank.")
      .refine(
        (value) => [...value].length <= 20_000,
        "Content must contain at most 20000 Unicode characters.",
      )
      .meta({
        description:
          "Task brief or direct instruction for the target specialist Agent.",
        minLength: 1,
        maxLength: 20_000,
      }),
    mode: z
      .enum(["direct", "task"])
      .optional()
      .describe(
        "direct (default) posts a Coordinator-attributed wakeup message in the specialist Agent's Direct Room; task delegates a background Task under the specialist Agent's identity.",
      ),
    name: z
      .string()
      .refine((value) => value.trim().length > 0, "Name must not be blank.")
      .refine(
        (value) => [...value].length <= 120,
        "Name must contain at most 120 Unicode characters.",
      )
      .meta({
        description:
          "Optional Task title when mode is task (auto-derived from content when omitted).",
        minLength: 1,
        maxLength: 120,
      })
      .optional(),
    crew_scenario_id: teamHubIdSchema
      .optional()
      .describe(
        "Optional active crew scenario ID to attach confirmed scenario role guidance and record a task observation.",
      ),
  })
  .strict()
  .describe(
    "Dispatch a Sponsor-owned specialist General Agent in its Direct Room or as a delegated background Task.",
  );

export const dispatchAgentOutputSchema = z
  .object({
    accepted: z
      .literal(true)
      .describe("Whether TeamHub accepted the dispatch."),
    mode: z
      .enum(["direct", "task"])
      .describe("Dispatch mode that was executed."),
    agent_id: teamHubIdSchema.describe("Dispatched specialist Agent Actor ID."),
    room_id: teamHubIdSchema
      .optional()
      .describe("Target specialist Direct Room ID when mode is direct."),
    message_id: teamHubIdSchema
      .optional()
      .describe("Posted dispatch message ID when mode is direct."),
    task_id: teamHubIdSchema
      .optional()
      .describe("Created delegated Task ID when mode is task."),
    status: z
      .literal("running")
      .optional()
      .describe("Delegated Task status when mode is task."),
    duplicate_request: z
      .boolean()
      .optional()
      .describe("True only when TeamHub recovered a prior committed call."),
  })
  .strict()
  .describe("Outcome of dispatching a specialist Agent.");

export const dispatchAgentSchema = {
  input: dispatchAgentInputSchema,
  output: dispatchAgentOutputSchema,
};

export const addRoomMemberSchema = {
  input: z
    .object({
      actor_id: teamHubIdSchema.describe(
        "Exact Agent Actor ID from teamhub agent list.",
      ),
    })
    .strict()
    .describe(
      "One existing Agent to add to the current Room; TeamHub admits it with the Human sponsor's authority.",
    ),
  output: z
    .object({
      room_id: teamHubIdSchema.describe("The Room the Agent is a member of."),
      actor_id: teamHubIdSchema.describe("The added Agent."),
      added: z.boolean().describe("False when the Agent already was a member."),
    })
    .strict()
    .describe("The Agent is a member of the Room."),
};
