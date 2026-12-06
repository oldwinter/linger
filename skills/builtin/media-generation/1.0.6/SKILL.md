---
name: media-generation
description: Generate images and short videos locally on Apple Silicon (zero external cost via --provider local with mflux or exclusive Wan2.1-T2V-1.3B) or with the user's connected fal or Higgsfield account through teamhub image-gen and teamhub video-gen. Let the user choose the provider and model before the first generation, run or check the job, and deliver the saved file. Use when the user asks you to create, draw, render or animate an image or video, including before you delegate one to a Task. Not for plain crops, resizes or format conversions of an existing file, and not for audio or 3D.
---

# Image and video generation

Both `teamhub image-gen` and `teamhub video-gen` support **zero-cost local generation** (`--provider local`) on the user's Local Computer as well as **cloud generation** on the user's connected `fal` or `higgsfield` account. Do not substitute a Runtime's built-in image tool, and never fake a video by panning or zooming a still image locally. Plain crops, resizes and conversions of an existing file stay local work.

Both commands take the same flags; `--help` is offline and grants no permission. Add `--json` and read the fields named below.

## 1. Local vs cloud providers

### Local image generation (`teamhub image-gen --provider local`, zero external cost)

- Runs directly on the user's Local Computer through controlled one-shot `mflux` CLI runs (`mflux-generate-flux2`, `mflux-generate-flux2-edit`, `mflux-generate-z-image-turbo`) with 24 GB unified memory arbitration that releases Metal memory immediately when each run finishes.
- Costs `$0` (`unitPrice: 0`), requires **no** fal/Higgsfield account binding and **no** paid approval card, and requires **no** `--account` flag.
- Prerequisite: `mflux` must be installed on the user's Apple Silicon Mac (for example via `uv tool install mflux` or `pipx install mflux`), and the Local Computer Daemon must be running. If `mflux` is not installed, `--price` reports a warning and generation returns an actionable install hint without unloading any active LLM.
- Curated Apache-2.0 4-bit MLX presets:
  - `flux2-klein-4b` (default): fast 4-bit default (~15-16s for 1024x1024 on M6), supports both text-to-image and instruction-based editing with `--file image=<local-path>`. On 24 GB Macs running a large LLM, the memory arbiter may soft-yield the LLM during generation while preserving oMLX SSD KV prefix caches.
  - `z-image-turbo`: low-memory preset (~5.5 GiB peak, coexists alongside a 9B LLM on 24 GB Macs without unloading it) with strong Chinese and English text rendering.

### Local short-clip video generation (`teamhub video-gen --provider local`, zero external cost)

- Runs directly on the user's Local Computer through a one-shot MLX CLI (`mlx_video.wan_2.generate`) for **`wan2.1-t2v-1.3b`** (Apache-2.0, ~6.5 GiB staged peak, 832x480, 1-5s clips). 14B-class video models (such as `wan2.1-t2v-14b`, `wan2.2-14b`, `hunyuanvideo`, `skyreels-14b`) are explicitly rejected on 24 GB Macs to prevent Metal OOM.
- Costs `$0` (`unitPrice: 0`), requires **no** fal/Higgsfield account binding and **no** paid approval card, and requires **no** `--account` flag.
- Uses an **`ExclusiveLease`** on the 24 GB Memory Arbiter: temporarily unloads any active local LLM before rendering, runs asynchronously (poll with `--job` using the returned `nextCommand`), immediately terminates the video worker on exit to return 100% of Metal memory, and lets the LLM restore rapidly from oMLX SSD KV prefix caches.
- Prerequisite: `mlx-video` installed from GitHub (`uv tool install git+https://github.com/Blaizzy/mlx-video.git`, providing `mlx_video.wan_2.generate`) with `LINGER_LOCAL_MEDIA_WAN_MODEL_DIR` pointing to converted Wan2.1-T2V-1.3B MLX weights (or `LINGER_LOCAL_MEDIA_WAN_BIN` set to an existing executable). If not installed, generation returns an actionable install hint **without** unloading any active LLM.

### Cloud accounts (`--provider fal` or `--provider higgsfield`)

Run `teamhub apps list --json`. Connected App keys are `fal_ai` for fal and `higgsfield` for Higgsfield. To connect one, run `teamhub apps connect fal_ai` or `teamhub apps connect higgsfield`. It posts an authorization card in this chat; continue once the user completes it. When this deployment has no Composio API key yet, the first card asks for that key instead; once the user saves it, run `teamhub apps connect` again for the provider's own card. Connect only a provider the user named or chose in step 3.

## 2. Models and prices

```bash
teamhub image-gen --provider local --price --json
teamhub video-gen --provider local --price --json
teamhub image-gen --provider fal --price --json
teamhub video-gen --provider higgsfield --price --model kling3_0 --json
```

- Without `--model`, `--price` lists models of that output type; continue with `--cursor <nextCursor>` while `hasMore` is true. `--provider local` returns `unitPrice: 0` along with local preset parameters and availability warnings. fal rows carry `price` (unit price, unit, currency). Higgsfield returns `pricingStatus: unavailable`: its credit cost is not queryable here, so do not invent one.
- With `--model`, it also returns the model's parameters: local images accept `width`, `height`, `steps`, `guidance`, `seed`, `negative_prompt` (and `--file image=<path>` for `flux2-klein-4b`); local video (`wan2.1-t2v-1.3b`) accepts `width`, `height`, `fps`, `duration_seconds`, `steps`, `guidance`, `seed`, `negative_prompt`; fal `inputs` are input fields such as `image_url`, Higgsfield `medias` are reference roles such as `start_image`, plus durations and aspect ratios. Read them before setting anything.

## 3. Let the user choose the path

The provider and model are the user's choice. Use them without asking when the user named them in this request, chose them earlier in this conversation, or holds a lasting preference for them: check `<user-memory>` when it is in your instructions, and your Agent Memory (its summary, and its `MEMORY.md` when the summary mentions image or video generation). Follow a remembered preference only when its provider is ready (`local` installed or cloud provider connected) and its model fits the request, and say in your first message which provider and model you are using, so the user can change them. An explicit request in the current conversation wins over memory.

Otherwise, before the first generation in this conversation, ask with one `teamhub message ask-user` card holding one question:

- Check `--provider local --price --json` and read the whole model list of each connected cloud provider first: do not cut the `--price` output short with `head` or similar, and follow `nextCursor` while `hasMore` is true.
- Offer two to four recommended paths that fit the request across ready providers (including zero-cost `local` presets when available on the user's Mac), each naming the provider, the model and its cost (`$0 local` for `local`, unit price for `fal`, or billed in credits for `higgsfield`). A fal model whose price comes back as `unit: "units"` has no readable unit price: it can still be recommended, marked as billed by fal at a price not shown here. Ask even when only one provider is ready, so the user picks its model. When no provider is ready, explain how to install the local engine (`mflux` / `mlx-video`) or ask which cloud provider to connect.
- The user must see every choice, not only your picks. In the question text, after the recommendations, name the other models that fit this output type, grouped by provider, and say the user can name any of them, or ask you to compare more, in their own answer.
- Then end your turn. Do not guess the answer and do not start a trial generation. Once the user answers, use that path for every later generation in this conversation unless they ask for another. Do not claim the choice has been saved.
- Settle the path before you delegate generation to a Task, and write the chosen provider, model and key parameters into the Task.

In a Task you cannot ask the user yourself. Follow the path the Task names, or one the user stated or holds as a lasting preference as above. If none is settled, do not choose one and do not generate: end your turn with a final reply that asks the user to choose and lists the paths and prices you found. The conversation that delegated the Task asks the user and sends their choice back to this Task, and you go on from there with what you already found; do not ask for a new Task.

Before a paid cloud video or a paid batch of several cloud images, tell the user the model and, for fal, its unit price, unless they just chose it from a card that showed the price.

## 4. Start the job

```bash
# Local zero-cost image generation (fast default or low-memory text-strong preset)
teamhub image-gen --provider local --model flux2-klein-4b --prompt "a red fox in snow" --output ./playground/<scope-id>/fox.png --json
teamhub image-gen --provider local --model flux2-klein-4b --prompt "turn the background into golden hour" --file image=./playground/<scope-id>/fox.png --output ./playground/<scope-id>/fox-sunset.png --json
teamhub image-gen --provider local --model z-image-turbo --prompt "minimalist poster with crisp lettering" --output ./playground/<scope-id>/poster.png --json

# Local zero-cost short-clip video generation (async ExclusiveLease -> poll with returned nextCommand)
teamhub video-gen --provider local --model wan2.1-t2v-1.3b --prompt "snow falling softly over cedar trees" --set duration_seconds=3 --output ./playground/<scope-id>/cedars.mp4 --json

# Cloud fal / Higgsfield generation
teamhub image-gen --provider <provider> --model <model> --prompt "a red fox in snow" --set image_size=landscape_16_9 --output ./playground/<scope-id>/fox.png --json
teamhub video-gen --provider <provider> --model <model> --prompt "camera slowly orbits the bottle" --file start_image=./playground/<scope-id>/bottle.png --set duration=5 --output ./playground/<scope-id>/orbit.mp4 --json
```

- `--set field=value` passes one model parameter; JSON values keep their types. Use only parameters the model returned in step 2. `--file field=local-path` uploads a local reference under `image` (local `flux2-klein-4b`), a fal input field, or a Higgsfield media role; repeat it for cloud array fields. Pass an existing HTTPS reference with `--set` for cloud providers.
- `--output` names a new file (or a new directory for several results). For `image-gen --provider local`, generation completes synchronously and writes the finished image directly to `--output`. For `video-gen --provider local` and cloud providers, nothing is written yet; the path is reused when the job is checked.
- Async jobs return as soon as the job is accepted with `requestId` (or Higgsfield `jobs[].jobId`) and `nextCommand`. Keep `nextCommand` exactly as returned; it selects the same provider, model and output.
- Higgsfield may return `unlimitedChoice` with `jobs: []`: nothing started. Ask the user whether to spend unlimited generations or credits, then rerun with `--set use_unlim=true` or `--set use_unlim=false`. `rejected` means Higgsfield refused the job (for example, not enough credits); tell the user its reason.

## 5. Check without blocking (cloud jobs, local videos, or deferred local saves)

When `image-gen --provider local` was called with `--output` and returned `status: "completed"`, the file is already saved in `files` and you can skip straight to step 6.

For local video jobs (`video-gen --provider local`), cloud jobs, or a local image job run without `--output`, tell the user in one short message that the media is being generated. Then run `nextCommand` to check the job once:

- An image usually takes 10-60 seconds: check about 20 seconds after starting. A video usually takes several minutes: check about a minute after starting, then every minute or two.
- Between checks, finish other pending work; use a short `sleep` only when nothing else is left. Run each check yourself; do not wrap the CLI in a polling script.
- Providers report `status` as `queued`, `running`, `completed` or `failed`. A job that is `queued` or `running` returns `nextCommand` again; use the newest one.
- When every job has ended, the check saves the results to `--output` and returns `files` with paths; missing folders in that path are created. A `failed` job has no file and its `error` says why, such as a safety or copyright block: tell the user and ask before paying for another attempt.
- If a video is still running after about 15 minutes (an image after about 5), tell the user it is still in progress and keep the job ID, so you can check again when they ask.

## 6. Deliver

Attach the saved file to a message:

```bash
teamhub message send --content "Here is the fox illustration." --attach ./playground/<scope-id>/fox.png --json
```

In a Task you do not send messages: leave the file under `./playground/<task-id>/` and name it in your final reply. If a saved file has a `warning` about its extension, rename it to the extension the warning names before attaching it.

## Failures

- `outcome_unknown` after a paid cloud submission means a paid job may have started. Never rerun the generation. Read `issues` for the provider's reason and continue with the `nextCommand` in `partial_receipts`.
- A `--job` check never submits or charges, so a failed check can be run again once its cause is fixed, for example with a new `--output` path.
- `file_transfer_failed` keeps the files already saved. Run the job check again with a new `--output` path; it does not submit or charge again.
- If `--provider local` fails because `mflux` or the MLX video worker is not installed, share the returned installation hint (`uv tool install mflux` / `uv tool install git+https://github.com/Blaizzy/mlx-video.git`) or offer to switch to a connected cloud provider instead of silently retrying.
- A provider error about too many concurrent jobs (Higgsfield's starter plan allows two) means start the next job after an earlier one ends.
- A denied permission review means the user declined this spend. Do not retry through the other provider or a built-in tool to get around it.
