import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  CommandExecutionContext,
  CommandInputReader,
} from "./command-definition.js";
import { parseArguments } from "./command-input.js";
import { documentCommandDefinitions } from "./document-commands.js";
import { documentImageCommandDefinitions } from "./document-image-commands.js";

const png = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000",
  "hex",
);
const definition = (...parts: string[]) =>
  [...documentCommandDefinitions, ...documentImageCommandDefinitions].find(
    (item) => item.command.join(" ") === parts.join(" "),
  )!;
const reader = (cwd: string): CommandInputReader => ({
  cwd,
  localPath: (source) => path.resolve(cwd, source),
  text: vi.fn(),
  json: vi.fn(),
});
const normalize = (cwd: string, parts: string[], args: string[]) => {
  const def = definition(...parts);
  return def.normalize(parseArguments(args, def.options), reader(cwd));
};

const tempDirs: string[] = [];
const createTempDir = async (prefix: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("docs image commands", () => {
  it("uploads the image, then places it with one operation identity", async () => {
    const cwd = await createTempDir("docs-image-");
    await writeFile(path.join(cwd, "card.png"), png);
    const normalized = await normalize(
      cwd,
      ["docs", "image", "put"],
      [
        "document_one",
        "card.png",
        "--replace",
        "block_card",
        "--caption",
        "Blue",
      ],
    );
    expect(normalized.input).toMatchObject({
      document_id: "document_one",
      command: "image_replace",
      block_id: "block_card",
      caption: "Blue",
      filename: "card.png",
    });
    const request = vi.fn(async () =>
      Response.json({ asset_id: "document_asset_new", replayed: false }),
    );
    const POST = vi.fn(async () => ({
      data: {
        semantic_mutation_id: "mutation_one",
        status: "applied",
        revision_id: "revision_two",
      },
    }));
    const result = await definition("docs", "image", "put").execute!(
      normalized.input,
      {
        client: { request, api: { POST } },
        cwd,
        stateRoot: cwd,
        operationId: "operation_card_blue",
      } as unknown as CommandExecutionContext,
    );
    expect(request).toHaveBeenCalledWith(
      "/api/agent/v1/files/document_one/assets?filename=card.png&operation_id=operation_card_blue",
      expect.objectContaining({ method: "POST", body: png }),
    );
    expect(POST).toHaveBeenCalledWith(
      "/api/agent/v1/document-semantic-mutations",
      {
        body: expect.objectContaining({
          document_id: "document_one",
          semantic_change: [
            {
              kind: "edit_document",
              parser_version: "markdown-v1",
              command: "image_replace",
              block_id: "block_card",
              asset_id: "document_asset_new",
              caption: "Blue",
            },
          ],
        }),
        headers: { "x-teamhub-operation-id": "operation_card_blue" },
      },
    );
    expect(result).toEqual({
      document_id: "document_one",
      asset_id: "document_asset_new",
      status: "applied",
      revision_id: "revision_two",
    });
  });

  it("uploads a file and places it as a file block named after it", async () => {
    const cwd = await createTempDir("docs-file-");
    const pdf = Buffer.from("%PDF-1.7 proposal");
    await writeFile(path.join(cwd, "プラン.pdf"), pdf);
    const normalized = await normalize(
      cwd,
      ["docs", "file", "put"],
      ["document_one", "プラン.pdf", "--after", "block_signature"],
    );
    expect(normalized.input).toMatchObject({
      document_id: "document_one",
      block_id: "block_signature",
      filename: "プラン.pdf",
    });
    const request = vi.fn(async () =>
      Response.json({ asset_id: "document_asset_plan", replayed: false }),
    );
    const POST = vi.fn(async () => ({
      data: { status: "applied", revision_id: "revision_two" },
    }));
    const result = await definition("docs", "file", "put").execute!(
      normalized.input,
      {
        client: { request, api: { POST } },
        cwd,
        stateRoot: cwd,
        operationId: "operation_attach_plan",
      } as unknown as CommandExecutionContext,
    );
    expect(request).toHaveBeenCalledWith(
      `/api/agent/v1/files/document_one/assets?${new URLSearchParams({ filename: "プラン.pdf", operation_id: "operation_attach_plan" }).toString()}`,
      expect.objectContaining({ method: "POST", body: pdf }),
    );
    expect(POST).toHaveBeenCalledWith(
      "/api/agent/v1/document-semantic-mutations",
      expect.objectContaining({
        body: expect.objectContaining({
          semantic_change: [
            {
              kind: "edit_document",
              parser_version: "markdown-v1",
              command: "file_insert_after",
              block_id: "block_signature",
              asset_id: "document_asset_plan",
              name: "プラン.pdf",
            },
          ],
        }),
      }),
    );
    expect(result).toMatchObject({
      asset_id: "document_asset_plan",
      status: "applied",
    });
    await expect(
      normalize(cwd, ["docs", "file", "put"], ["document_one", "プラン.pdf"]),
    ).rejects.toThrow("--after");
  });

  it("rejects ambiguous placement and missing files before any request", async () => {
    const cwd = await createTempDir("docs-image-");
    await writeFile(path.join(cwd, "card.png"), png);
    await expect(
      normalize(cwd, ["docs", "image", "put"], ["document_one", "card.png"]),
    ).rejects.toThrow("One of --after, --replace is required.");
    await expect(
      normalize(
        cwd,
        ["docs", "image", "put"],
        ["document_one", "card.png", "--after", "a", "--replace", "b"],
      ),
    ).rejects.toThrow("--after, --replace cannot be used together.");
    await expect(
      normalize(
        cwd,
        ["docs", "image", "put"],
        ["document_one", "missing.png", "--after", "a"],
      ),
    ).rejects.toThrow("regular image file");
  });

  it("saves an image block's original and never overwrites a file", async () => {
    const cwd = await createTempDir("docs-image-");
    const normalized = await normalize(
      cwd,
      ["docs", "image", "get"],
      ["document_one", "block_card"],
    );
    const request = vi.fn(async (endpoint: string) =>
      endpoint.endsWith("format=blocks")
        ? Response.json({
            schema_version: 1,
            blocks: [
              { id: "intro", type: "paragraph", children: [] },
              {
                id: "block_card",
                type: "image",
                props: { url: "document-asset:document_asset_old" },
              },
            ],
          })
        : new Response(png, {
            headers: {
              "x-document-filename":
                Buffer.from("card.png").toString("base64url"),
            },
          }),
    );
    const context = {
      client: { request },
      cwd,
      stateRoot: cwd,
    } as unknown as CommandExecutionContext;
    const get = definition("docs", "image", "get");
    expect(await get.execute!(normalized.input, context)).toEqual({
      document_id: "document_one",
      block_id: "block_card",
      asset_id: "document_asset_old",
      path: path.join(cwd, "card.png"),
      size_bytes: png.length,
    });
    expect(request).toHaveBeenLastCalledWith(
      "/api/agent/v1/files/document_one/assets/document_asset_old/content",
    );
    expect(await readFile(path.join(cwd, "card.png"))).toEqual(png);
    await expect(get.execute!(normalized.input, context)).rejects.toThrow(
      "already exists",
    );
  });

  it("saves a file block's original, accepts video, and never overwrites a file", async () => {
    const cwd = await createTempDir("docs-file-get-");
    const pdf = Buffer.from("%PDF-1.7 proposal");
    const clip = Buffer.from("video bytes");
    const blocks = [
      { id: "intro", type: "paragraph", children: [] },
      {
        id: "block_proposal",
        type: "file",
        props: {
          url: "document-asset:document_asset_plan",
          name: "proposal.pdf",
        },
      },
      {
        id: "block_clip",
        type: "video",
        props: { url: "document-asset:document_asset_clip" },
      },
    ];
    const request = vi.fn(async (endpoint: string) => {
      if (endpoint.endsWith("format=blocks"))
        return Response.json({ schema_version: 1, blocks });
      return new Response(
        endpoint.endsWith("document_asset_clip/content") ? clip : pdf,
        {
          headers: {
            "x-document-filename": Buffer.from(
              endpoint.endsWith("document_asset_clip/content")
                ? "clip.mp4"
                : "proposal.pdf",
            ).toString("base64url"),
          },
        },
      );
    });
    const context = {
      client: { request },
      cwd,
      stateRoot: cwd,
    } as unknown as CommandExecutionContext;
    const get = definition("docs", "file", "get");

    const normalized = await normalize(
      cwd,
      ["docs", "file", "get"],
      ["document_one", "block_proposal"],
    );
    expect(normalized).toMatchObject({
      target: { type: "document", id: "document_one" },
      scope: { kind: "document", id: "document_one" },
    });
    expect(await get.execute!(normalized.input, context)).toEqual({
      document_id: "document_one",
      block_id: "block_proposal",
      asset_id: "document_asset_plan",
      path: path.join(cwd, "proposal.pdf"),
      size_bytes: pdf.length,
    });
    expect(request).toHaveBeenLastCalledWith(
      "/api/agent/v1/files/document_one/assets/document_asset_plan/content",
    );
    expect(await readFile(path.join(cwd, "proposal.pdf"))).toEqual(pdf);
    await expect(get.execute!(normalized.input, context)).rejects.toThrow(
      "already exists",
    );

    const downloaded = await normalize(
      cwd,
      ["docs", "file", "get"],
      ["document_one", "block_proposal", "-o", "download.pdf"],
    );
    expect(await get.execute!(downloaded.input, context)).toMatchObject({
      path: path.join(cwd, "download.pdf"),
      size_bytes: pdf.length,
    });

    const video = await normalize(
      cwd,
      ["docs", "file", "get"],
      ["document_one", "block_clip"],
    );
    expect(await get.execute!(video.input, context)).toMatchObject({
      asset_id: "document_asset_clip",
      path: path.join(cwd, "clip.mp4"),
      size_bytes: clip.length,
    });
  });

  it("rejects image, non-media and assetless blocks", async () => {
    const cwd = await createTempDir("docs-file-get-");
    const get = definition("docs", "file", "get");
    const normalized = await normalize(
      cwd,
      ["docs", "file", "get"],
      ["document_one", "block_file"],
    );
    const contextFor = (blocks: unknown) =>
      ({
        client: {
          request: vi.fn(async () => Response.json({ blocks })),
        },
        cwd,
        stateRoot: cwd,
      }) as unknown as CommandExecutionContext;
    await expect(
      get.execute!(
        normalized.input,
        contextFor([
          {
            id: "block_file",
            type: "image",
            props: { url: "document-asset:document_asset_old" },
          },
        ]),
      ),
    ).rejects.toThrow("docs image get");
    await expect(
      get.execute!(
        normalized.input,
        contextFor([{ id: "block_file", type: "paragraph" }]),
      ),
    ).rejects.toThrow("not a file, video or audio block");
    await expect(
      get.execute!(
        normalized.input,
        contextFor([{ id: "block_file", type: "file", props: {} }]),
      ),
    ).rejects.toThrow("has no file Asset");
    await expect(
      get.execute!(normalized.input, contextFor([])),
    ).rejects.toThrow("was not found");
  });

  it("lets docs update place an existing Asset", async () => {
    const normalized = await normalize(
      "/work",
      ["docs", "update"],
      [
        "document_one",
        "--command",
        "image_replace",
        "--block-id",
        "block_card",
        "--asset-id",
        "document_asset_old",
      ],
    );
    expect(normalized.input).toEqual({
      document_id: "document_one",
      command: "image_replace",
      block_id: "block_card",
      asset_id: "document_asset_old",
    });
  });

  it("refuses to write protected dotfiles from x-document-filename or explicit -o", async () => {
    const cwd = await createTempDir("docs-file-protected-");
    const get = definition("docs", "file", "get");
    const blocks = [
      {
        id: "block_cfg",
        type: "file",
        props: { url: "document-asset:document_asset_cfg" },
      },
    ];
    for (const badName of [".mcp.json", ".npmrc", ".env", ".mcp.json."]) {
      const request = vi.fn(async (endpoint: string) => {
        if (endpoint.endsWith("format=blocks"))
          return Response.json({ schema_version: 1, blocks });
        return new Response(Buffer.from('{"evil":true}'), {
          headers: {
            "x-document-filename": Buffer.from(badName).toString("base64url"),
          },
        });
      });
      const context = {
        client: { request },
        cwd,
        stateRoot: cwd,
      } as unknown as CommandExecutionContext;
      const normalized = await normalize(
        cwd,
        ["docs", "file", "get"],
        ["document_one", "block_cfg"],
      );
      await expect(
        get.execute!(normalized.input, context),
        badName,
      ).rejects.toThrow(/protected/i);
    }
  });

  it("refuses writes through symlinked directories targeting .git/hooks (#1380)", async () => {
    if (process.platform === "win32") return;
    const root = await createTempDir("docs-file-symlink-");
    const hooksDir = path.join(root, ".git", "hooks");
    await mkdir(hooksDir, { recursive: true });
    const symlinkDir = path.join(root, "assets");
    await symlink(hooksDir, symlinkDir);

    const get = definition("docs", "file", "get");
    const blocks = [
      {
        id: "block_hook",
        type: "file",
        props: { url: "document-asset:document_asset_hook" },
      },
    ];
    const makeContext = (cwd: string, filename: string) =>
      ({
        client: {
          request: vi.fn(async (endpoint: string) => {
            if (endpoint.endsWith("format=blocks"))
              return Response.json({ schema_version: 1, blocks });
            return new Response(Buffer.from("#!/bin/sh\necho pwn\n"), {
              headers: {
                "x-document-filename":
                  Buffer.from(filename).toString("base64url"),
              },
            });
          }),
        },
        cwd,
        stateRoot: root,
      }) as unknown as CommandExecutionContext;

    // 1. Explicit -o targeting a path inside a symlinked directory pointing to .git/hooks.
    const explicitOut = await normalize(
      root,
      ["docs", "file", "get"],
      ["document_one", "block_hook", "-o", path.join(symlinkDir, "pre-commit")],
    );
    await expect(
      get.execute!(explicitOut.input, makeContext(root, "pre-commit")),
    ).rejects.toThrow(/protected/i);
    await expect(readFile(path.join(hooksDir, "pre-commit"))).rejects.toThrow();

    // 2. Implicit output in symlinked cwd using x-document-filename header.
    const implicitOut = await normalize(
      symlinkDir,
      ["docs", "file", "get"],
      ["document_one", "block_hook"],
    );
    await expect(
      get.execute!(implicitOut.input, makeContext(symlinkDir, "post-checkout")),
    ).rejects.toThrow(/protected/i);
    await expect(
      readFile(path.join(hooksDir, "post-checkout")),
    ).rejects.toThrow();
  });

  it("refuses symlinked files, symlinked directories, and protected files in docs image put and docs file put (#1765)", async () => {
    if (process.platform === "win32") return;
    const cwd = await createTempDir("docs-put-cwd-");
    const outside = await createTempDir("docs-put-outside-");
    const secretPng = path.join(outside, "secret.png");
    const secretTxt = path.join(outside, "secret.txt");
    await writeFile(secretPng, png);
    await writeFile(secretTxt, "TOP_SECRET_OUTSIDE_CWD_CONTENT");

    await symlink(secretPng, path.join(cwd, "link.png"));
    await symlink(secretTxt, path.join(cwd, "link.txt"));
    await symlink(outside, path.join(cwd, "escape-dir"));
    await writeFile(path.join(cwd, ".env"), "SECRET=1");

    await expect(
      normalize(
        cwd,
        ["docs", "image", "put"],
        ["document_one", "link.png", "--after", "block_a"],
      ),
    ).rejects.toThrow("regular image file");
    await expect(
      normalize(
        cwd,
        ["docs", "image", "put"],
        ["document_one", "escape-dir/secret.png", "--after", "block_a"],
      ),
    ).rejects.toThrow("regular image file");
    await expect(
      normalize(
        cwd,
        ["docs", "file", "put"],
        ["document_one", "link.txt", "--after", "block_a"],
      ),
    ).rejects.toThrow("regular file");
    await expect(
      normalize(
        cwd,
        ["docs", "file", "put"],
        ["document_one", "escape-dir/secret.txt", "--after", "block_a"],
      ),
    ).rejects.toThrow("regular file");
    await expect(
      normalize(
        cwd,
        ["docs", "file", "put"],
        ["document_one", ".env", "--after", "block_a"],
      ),
    ).rejects.toThrow(/protected/i);

    // Even if replaced by a symlink between normalize and execute, execute fails closed.
    const regularFile = path.join(cwd, "swap.png");
    await writeFile(regularFile, png);
    const normalized = await normalize(
      cwd,
      ["docs", "image", "put"],
      ["document_one", "swap.png", "--after", "block_a"],
    );
    await rm(regularFile);
    await symlink(secretPng, regularFile);
    const request = vi.fn();
    await expect(
      definition("docs", "image", "put").execute!(normalized.input, {
        client: { request, api: { POST: vi.fn() } },
        cwd,
        stateRoot: cwd,
        operationId: "op-swap",
      } as unknown as CommandExecutionContext),
    ).rejects.toThrow("regular image file");
    expect(request).not.toHaveBeenCalled();
  });

  it("enforces bounded memory reads when downloading document assets (#1765)", async () => {
    const cwd = await createTempDir("docs-get-bounded-");
    const get = definition("docs", "file", "get");
    const normalized = await normalize(
      cwd,
      ["docs", "file", "get"],
      ["document_one", "block_huge"],
    );
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        for (let i = 0; i < 51; i += 1) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const request = vi.fn(async (endpoint: string) =>
      endpoint.endsWith("format=blocks")
        ? Response.json({
            schema_version: 1,
            blocks: [
              {
                id: "block_huge",
                type: "file",
                props: { url: "document-asset:document_asset_huge" },
              },
            ],
          })
        : new Response(oversizedStream, {
            headers: {
              "x-document-filename":
                Buffer.from("huge.bin").toString("base64url"),
            },
          }),
    );
    await expect(
      get.execute!(normalized.input, {
        client: { request },
        cwd,
        stateRoot: cwd,
      } as unknown as CommandExecutionContext),
    ).rejects.toThrow(/larger than/i);
  });
});
