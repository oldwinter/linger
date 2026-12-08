import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option, values } from "./command-input.js";
import { conflictingFlags } from "./input-issues.js";
import { falGeneration } from "./connector-fal.js";
import { higgsfieldGeneration } from "./connector-higgsfield.js";
import {
  LOCAL_DEFAULT_IMAGE_MODEL,
  LOCAL_DEFAULT_VIDEO_MODEL,
  localGeneration,
} from "./connector-local.js";
import { assertNewOutput, validateLocalFiles } from "./connector-files.js";
import {
  choice,
  pageInput,
  pageSchema,
  schema,
  stringSchema,
  text,
  usage,
} from "./connector-input.js";
import {
  fieldValues,
  generationPrices,
  parameterFileValues,
  prose,
  reservedParameterNames,
  type GenerationProvider,
} from "./connector-media.js";
import {
  connectorDefinition,
  optionalFields,
  toggle,
  value,
  type Json,
} from "./connector-runtime.js";
import { array, object } from "./connector-schemas.js";

const providers: Record<string, GenerationProvider> = {
  fal: falGeneration,
  higgsfield: higgsfieldGeneration,
  local: localGeneration,
};
const anyObject = { type: "object", additionalProperties: true };

export const generationCommandDefinitions: CommandDefinition[] = [
  "image",
  "video",
].map((type) => {
  const allowedProviders = ["fal", "higgsfield", "local"] as const;
  const definition = connectorDefinition({
    command: [`${type}-gen`],
    app: (input) => input.provider as string,
    description: `Start ${type === "image" ? "an image" : "a video"} generation job, look up model prices, or check a job and save its result.`,
    readOnly: false,
    options: {
      "--provider": value("fal, higgsfield, or local; required."),
      "--model": value(
        type === "image"
          ? "Provider model ID; required for fal/higgsfield generation and job lookup (local defaults to flux2-klein-4b)."
          : "Provider model ID; required for fal/higgsfield generation and job lookup (local defaults to wan2.1-t2v-1.3b).",
      ),
      "--prompt": value("What to generate; required for generation."),
      "--prompt-file": value(
        "Read the UTF-8 generation prompt from a file or - for stdin; exclusive with --prompt.",
      ),
      "--price": toggle(
        "Read model prices without starting a job; --model selects one model and its parameters.",
      ),
      "--job": value(
        "Check an existing job once without submitting again; repeatable for Higgsfield.",
        true,
      ),
      "--set": value(
        "Model parameter as field=value; repeatable. JSON values keep their types.",
        true,
      ),
      "--params-file": value(
        "Read a JSON object of model parameters from a file or - for stdin; preserves nested JSON types.",
      ),
      "--file": value(
        type === "image"
          ? "Reference input as field=local-path; repeatable. Use a fal input field, a Higgsfield media role, or image=<path> for local editing."
          : "Reference input as field=local-path; repeatable. Use a fal input field or a Higgsfield media role.",
        true,
      ),
      "--output": value(
        "Where finished results are saved: one to a new file, several to a new directory. Saved by the --job check that finds the job finished; never overwrites.",
      ),
      "--limit": value("Price-list page size, 1-100, default 20."),
      "--cursor": value(
        "Continue the previous price-list page with the same provider and account.",
      ),
    },
    usage: [
      `teamhub ${type}-gen --provider <provider> --model <model-id> (--prompt <text> | --prompt-file <path|->) [flags]`,
      `teamhub ${type}-gen --provider <provider> --price [--model <model-id>] [flags]`,
      `teamhub ${type}-gen --provider <provider> --model <model-id> --job <job-id> [flags]`,
    ],
    examples:
      type === "image"
        ? [
            'teamhub image-gen --provider local --model flux2-klein-4b --prompt "a red fox in snow" --output ./fox.png',
            "teamhub image-gen --provider local --price",
            'teamhub image-gen --provider fal --model fal-ai/flux/dev --prompt "a red fox in snow" --output ./fox.png',
            "teamhub image-gen --provider higgsfield --price",
            "teamhub image-gen --provider higgsfield --price --model gpt_image_2_6",
          ]
        : [
            'teamhub video-gen --provider local --model wan2.1-t2v-1.3b --prompt "snow falling over cedar trees" --output ./cedars.mp4',
            "teamhub video-gen --provider local --price",
            'teamhub video-gen --provider higgsfield --model seedance_2_5 --prompt "camera slowly orbits the product" --file start_image=./bottle.png --set duration=5 --output ./orbit.mp4',
            "teamhub video-gen --provider fal --price",
          ],
    notes:
      type === "image"
        ? [
            "Generation with fal or Higgsfield spends the selected connected account's balance. --provider local runs zero-cost on-demand mflux generation on the user's Local Computer (unitPrice: 0, no fal/Higgsfield account or paid approval card required; defaults to flux2-klein-4b when --model is omitted).",
            "Cloud providers return as soon as they accept the job; run the returned nextCommand later to save to --output. --provider local completes synchronously and writes --output right away when finished.",
            "--price --model also shows model-specific parameters and reference inputs. Pass those parameters with --set or --params-file, the prompt with --prompt or --prompt-file, and local reference files with --file.",
            "A single result is saved as delivered under the requested name. A warning reports a mismatched file extension; no conversion is performed.",
          ]
        : [
            "Generation with fal or Higgsfield spends the selected connected account's balance. --provider local runs zero-cost Wan2.1-T2V-1.3B MLX short-clip video generation on the user's Local Computer under an ExclusiveLease (unitPrice: 0, no fal/Higgsfield account or paid approval card required; defaults to wan2.1-t2v-1.3b, rejects 14B OOM models).",
            "Generation returns as soon as the provider accepts the job; it does not wait for the result. Run the returned nextCommand later to check the job once; it saves to --output when the job has finished. Never repeat a paid submission after an unknown outcome.",
            "--price --model also shows model-specific parameters and reference inputs. Pass those parameters with --set or --params-file, the prompt with --prompt or --prompt-file, and local reference files with --file.",
            "A single result is saved as delivered under the requested name. A warning reports a mismatched file extension; no conversion is performed.",
          ],
    inputSchema: schema(
      {
        provider: { enum: [...allowedProviders] },
        type: { enum: ["image", "video"] },
        mode: { enum: ["generate", "price", "job"] },
        model: stringSchema,
        parameters: anyObject,
        files: array(object({ field: stringSchema, path: stringSchema })),
        jobIds: array(stringSchema),
        output: stringSchema,
        ...pageSchema,
      },
      ["provider", "type", "mode"],
    ),
    outputSchema: {
      anyOf: [
        generationPrices,
        falGeneration.outputSchema,
        higgsfieldGeneration.outputSchema,
        localGeneration.outputSchema,
      ],
    },
    sourceFiles: (input) =>
      ((input.files ?? []) as Json[]).map((file) => file.path as string),
    normalize: async (args, reader) => {
      assertPositionals(args, 0);
      const provider =
        choice(option(args, "--provider"), allowedProviders, "--provider") ??
        usage("Provide --provider fal, higgsfield, or local.");
      if (provider === "local" && args.options["--account"])
        usage("--account is not used with --provider local.");
      const jobIds = values(args, "--job");
      if (args.options["--price"] && jobIds.length)
        throw conflictingFlags(["--price", "--job"]);
      const mode = args.options["--price"]
        ? "price"
        : jobIds.length
          ? "job"
          : "generate";
      let model = option(args, "--model");
      if (model !== undefined) {
        const valid =
          provider === "fal"
            ? /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)+$/u
            : /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
        if (model.length > 256 || !valid.test(model))
          usage("--model must be a provider model ID from --price.");
      }
      if (mode !== "generate") {
        for (const flag of [
          "--prompt",
          "--prompt-file",
          "--set",
          "--params-file",
          "--file",
        ])
          if (args.options[flag])
            usage(`${flag} is only available for generation.`);
      }
      if (mode !== "price" || model !== undefined) {
        for (const flag of ["--limit", "--cursor"])
          if (args.options[flag])
            usage(`${flag} is only available with --price without --model.`);
      }
      if (mode === "price") {
        if (args.options["--output"])
          usage("--output is not available with --price.");
        return {
          input: optionalFields({
            provider,
            type,
            mode,
            model,
            ...(model === undefined ? pageInput(args) : {}),
          }),
        };
      }
      if (model === undefined && provider === "local" && mode === "generate")
        model =
          type === "video"
            ? LOCAL_DEFAULT_VIDEO_MODEL
            : LOCAL_DEFAULT_IMAGE_MODEL;
      if (model === undefined)
        usage("Provide --model; list models and prices with --price.");
      const input: Json = { provider, type, mode, model };
      if (mode === "job") {
        const valid =
          provider === "fal"
            ? /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u
            : provider === "local"
              ? /^[A-Za-z0-9][A-Za-z0-9._:-]{3,127}$/u
              : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
        if (
          jobIds.length > (provider === "higgsfield" ? 12 : 1) ||
          jobIds.some((id) => !valid.test(id))
        )
          usage(
            "Provide valid job IDs from this provider; fal and local take one, Higgsfield up to 12.",
          );
        input.jobIds = [...new Set(jobIds)];
      } else {
        const inlinePrompt = option(args, "--prompt");
        const promptFile = option(args, "--prompt-file");
        if (inlinePrompt !== undefined && promptFile !== undefined)
          throw conflictingFlags(["--prompt", "--prompt-file"]);
        const prompt =
          promptFile !== undefined
            ? prose(
                await reader.text(promptFile, "--prompt-file"),
                "--prompt-file",
              )
            : prose(inlinePrompt, "--prompt");
        const fileParams = await parameterFileValues(args, reader);
        const setParams = fieldValues(args);
        for (const name of reservedParameterNames)
          if (
            values(args, "--set").some(
              (item) => item.slice(0, item.indexOf("=")) === name,
            )
          )
            usage(`Use the dedicated flags instead of --set ${name}.`);
        const parameters: Json = { prompt, ...fileParams };
        for (const [key, value] of Object.entries(setParams)) {
          if (Object.hasOwn(fileParams, key))
            usage(`${key} is set by more than one flag.`);
          parameters[key] = value;
        }
        input.parameters = parameters;
        const files = values(args, "--file").map((item) => {
          const at = item.indexOf("=");
          const field = at > 0 ? item.slice(0, at) : "";
          if (
            !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(field) ||
            ["__proto__", "constructor", "prototype"].includes(field) ||
            at === item.length - 1
          )
            usage("--file takes field=local-path with a plain field name.");
          if (
            Object.hasOwn(parameters, field) ||
            (provider === "higgsfield" && Object.hasOwn(parameters, "medias"))
          )
            usage(`${field} is set by more than one flag.`);
          return { field, path: item.slice(at + 1) };
        });
        const maxFiles =
          provider === "local" ? 1 : provider === "higgsfield" ? 12 : 20;
        if (files.length > maxFiles)
          usage(
            "Too many reference files: local accepts 1, Higgsfield up to 12, fal up to 20.",
          );
        const paths = await validateLocalFiles(
          files.map((file) => file.path),
          reader.cwd,
        );
        if (files.length)
          input.files = files.map((file, index) => ({
            ...file,
            path: paths[index]!,
          }));
      }
      const output = option(args, "--output");
      if (output !== undefined)
        input.output = await assertNewOutput(
          text(output, "--output", 4096),
          reader.cwd,
        );
      return { input };
    },
    bindings: (input) => providers[input.provider as string]!.bindings(input),
    bindingSchema: (slug, schema) =>
      falGeneration.bindingSchema?.(slug, schema) ?? schema,
    execute: (input, runtime) =>
      providers[input.provider as string]!.execute(input, runtime),
  });

  const basePrepare = definition.prepare!;
  return {
    ...definition,
    discoveryTags:
      type === "image"
        ? [
            "image",
            "draw",
            "render",
            "picture",
            "illustration",
            "photo",
            "mflux",
            "flux",
            "flux2-klein-4b",
            "z-image-turbo",
            "local",
            "offline",
            "models",
            "fal",
            "higgsfield",
          ]
        : [
            "video",
            "animate",
            "clip",
            "movie",
            "wan",
            "wan2.1",
            "wan2.1-t2v-1.3b",
            "local",
            "offline",
            "models",
            "fal",
            "higgsfield",
          ],
    discoveryAliases:
      type === "image"
        ? [
            "local image generation",
            "generate image locally",
            "mflux image",
            "free local image",
            "text to image",
            "image editing",
          ]
        : [
            "local video generation",
            "generate video locally",
            "wan2.1 video",
            "free local video",
            "text to video",
          ],
    prepare: async (input, context) => {
      if (input.provider === "local") {
        const sourceFiles = ((input.files ?? []) as Json[]).map(
          (file) => file.path as string,
        );
        const files = sourceFiles.length
          ? await (
              await import("./connector-files.js")
            ).snapshotConnectorFiles(sourceFiles)
          : [];
        return {
          ...input,
          _account: {
            connection_id: "local",
            app_key: "local",
            display_name: "Local Computer",
            identity_label: "local",
          },
          _bindings: [],
          ...(files.length ? { _files: files } : {}),
        };
      }
      return basePrepare(input, context);
    },
  };
});
