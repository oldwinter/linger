import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  OrganizerBatch,
  OrganizerItem,
  OrganizerPlan,
  OrganizerResult,
  OrganizerView,
} from "@linger/service-kit/file-organizer";
import { z } from "zod";
import { validateWorkspaceGrantPath } from "./workspace-grants.js";

const token = z.string().uuid();
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("cancelPick") }),
  z.strictObject({
    action: z.literal("pick"),
    tenantId: z.string().min(1).max(256),
    computerId: z.string().min(1).max(256),
  }),
  z.strictObject({
    action: z.enum(["preview", "save"]),
    token,
    rules: z
      .array(
        z.strictObject({
          group: z.enum(["Images", "Documents", "Media", "Archives", "Other"]),
          folder: z.string().max(120),
          prefix: z.string().max(80),
          enabled: z.boolean(),
          tidy: z.boolean(),
        }),
      )
      .length(5),
    exclude: z.array(z.string().max(255)).max(100),
  }),
  z.strictObject({ action: z.enum(["run", "stop", "close"]), token }),
  z.strictObject({
    action: z.enum(["resume", "undo"]),
    token,
    batchId: z.string().max(64),
  }),
  z.strictObject({
    action: z.literal("history"),
    token,
    page: z.number().int().min(0).max(100000),
  }),
]);

type Plan = OrganizerPlan & { rootId: string };
interface Reply {
  plan?: Plan;
  batches: OrganizerBatch[];
  more: boolean;
  code?: OrganizerResult["code"];
}

interface Host {
  config: () => {
    tenantId?: string;
    ownerActorId?: string;
    computerId?: string;
    serverUrl?: string;
    localServer?: boolean;
  };
  userData: string;
  home: string;
  pick: () => Promise<string | undefined>;
  signedInAs: (tenantId: string, actor: string) => Promise<boolean>;
  executable: () => Promise<string> | string;
  confirm: (
    root: string,
    items: OrganizerItem[],
    undo: boolean,
  ) => Promise<boolean>;
}

interface Grant {
  token: string;
  owner: string;
  root: string;
  rootId: string;
  plan?: Plan;
  batches: OrganizerBatch[];
  page: number;
}

function visible({
  source,
  folder,
  name,
  state,
  group,
  issue,
}: OrganizerItem): OrganizerItem {
  return { source, folder, name, state, group, issue };
}

function invokeHelper(
  file: string,
  input: unknown,
  signal: AbortSignal,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      ["file-organizer"],
      {
        windowsHide: true,
        timeout: 120000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      },
      (err, out) => {
        signal.removeEventListener("abort", cancel);
        if (err) {
          reject(new Error("Organizer helper failed", { cause: err }));
          return;
        }
        try {
          resolve(JSON.parse(out) as Reply);
        } catch (error) {
          reject(error);
        }
      },
    );
    function cancel() {
      child.kill();
    }
    signal.addEventListener("abort", cancel, { once: true });
    child.stdin?.on("error", cancel);
    child.stdin?.end(JSON.stringify(input));
    if (signal.aborted) cancel();
  });
}

export class FileOrganizerBridge {
  readonly #host: Host;
  #grant?: Grant;
  #running?: AbortController;
  #picking = false;
  constructor(host: Host) {
    this.#host = host;
  }

  close() {
    this.#running?.abort();
    this.#grant = undefined;
  }

  #owner() {
    const { tenantId, ownerActorId, computerId, serverUrl, localServer } =
      this.#host.config();
    if (!tenantId || !ownerActorId || !computerId || !serverUrl) return;
    return createHash("sha256")
      .update(
        JSON.stringify([
          localServer ? "installed" : new URL(serverUrl).origin,
          tenantId,
          ownerActorId,
          computerId,
        ]),
      )
      .digest("hex");
  }

  async invoke(raw: unknown): Promise<OrganizerResult> {
    const parsed = command.safeParse(raw);
    if (!parsed.success) return { code: "invalid" };
    const request = parsed.data;
    if (request.action === "cancelPick") {
      if (this.#picking) this.close();
      return {};
    }
    const previous = this.#grant;
    if (
      request.action !== "pick" &&
      (!previous || request.token !== previous.token)
    )
      return { code: "denied" };
    if (request.action === "close") {
      this.close();
      return {};
    }
    if (request.action === "stop") {
      this.close();
      return {};
    }
    if (this.#running) return { code: "busy" };
    const controller = new AbortController();
    this.#running = controller;
    const { signal } = controller;
    try {
      const owner = this.#owner();
      const { tenantId, ownerActorId, computerId } = this.#host.config();
      if (!owner || !tenantId || !ownerActorId) return { code: "denied" };
      let grant = previous;
      if (request.action === "pick") {
        if (request.tenantId !== tenantId || request.computerId !== computerId)
          return { code: "denied" };
        this.#picking = true;
        const picked = await this.#host.pick();
        signal.throwIfAborted();
        if (!picked) return { code: "cancelled" };
        if (!(await lstat(picked)).isDirectory()) return { code: "denied" };
        const root = await realpath(picked);
        const options = {
          protectedPaths: [this.#host.userData, this.#host.home],
        };
        try {
          validateWorkspaceGrantPath(picked, options);
          validateWorkspaceGrantPath(root, options);
        } catch {
          return { code: "denied" };
        }
        grant = {
          owner,
          root,
          rootId: "",
          token: randomUUID(),
          batches: [],
          page: 0,
        };
      }
      if (!grant || grant.owner !== owner) return { code: "denied" };
      const undo = request.action === "undo";
      const mutating =
        undo || request.action === "resume" || request.action === "run";
      const expected =
        "batchId" in request
          ? grant.batches.find((b) => b.id === request.batchId)
          : undefined;
      if (mutating) {
        const items =
          request.action === "run" ? grant.plan?.items : expected?.items;
        const active = items?.filter((it) =>
          undo ? it.state === "moved" : it.state === "pending",
        );
        if (
          !active?.length ||
          (request.action === "run" && active.some((it) => it.issue))
        )
          return { code: "invalid" };
        if (!(await this.#host.confirm(grant.root, active, undo)))
          return { code: "cancelled" };
      }
      if (
        !(await this.#host.signedInAs(tenantId, ownerActorId)) ||
        this.#owner() !== owner
      )
        return { code: "denied" };
      const file = await this.#host.executable();
      signal.throwIfAborted();
      if (!path.isAbsolute(file) || this.#owner() !== owner)
        return { code: "denied" };
      const page =
        request.action === "history"
          ? request.page
          : request.action === "resume" || undo
            ? grant.page
            : 0;
      const input = {
        root: grant.root,
        rootId: grant.rootId,
        storage: path.join(this.#host.userData, "file-organizer", owner),
        action: request.action,
        page,
        ...("rules" in request
          ? { rules: request.rules, exclude: request.exclude }
          : {}),
        expected,
        ...(request.action === "run" ? { plan: grant.plan } : {}),
      };
      if (mutating) grant.plan = undefined;
      const reply = await invokeHelper(file, input, signal);
      signal.throwIfAborted();
      if (this.#owner() !== owner) return { code: "denied" };
      if (!reply.plan && request.action === "pick")
        return { code: reply.code ?? "failed" };
      if (reply.plan) {
        grant.rootId = reply.plan.rootId;
        grant.plan = reply.plan;
      }
      if (request.action !== "history") grant.token = randomUUID();
      grant.batches = reply.batches;
      grant.page = page;
      this.#grant = grant;
      const p = grant.plan;
      const view: OrganizerView = {
        token: grant.token,
        folder: path.basename(grant.root),
        page,
        more: reply.more,
        plan: p
          ? { rules: p.rules, skipped: p.skipped, items: p.items.map(visible) }
          : undefined,
        batches: reply.batches.map(
          ({ id, created, undoing, stale, items }) => ({
            id,
            created,
            undoing,
            stale,
            items: items.map(visible),
          }),
        ),
      };
      return { view, code: reply.code };
    } catch {
      return { code: signal.aborted ? "stopped" : "failed" };
    } finally {
      this.#picking = false;
      this.#running = undefined;
    }
  }
}
