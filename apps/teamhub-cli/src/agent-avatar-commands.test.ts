import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "teamhub-avatar-cli-"));
  tempDirs.push(dir);
  return dir;
}

function makeDeps(
  cwd: string,
  fetchMock: typeof fetch,
): {
  stdout: string[];
  stderr: string[];
  deps: Parameters<typeof runCli>[1];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    deps: {
      cwd,
      env: {
        TEAMHUB_URL: "https://teamhub.example.test",
        TEAMHUB_TOKEN: "th_agent_test_token",
      },
      fetch: fetchMock,
      stdout: (chunk: string) => {
        stdout.push(chunk);
      },
      stderr: (chunk: string) => {
        stderr.push(chunk);
      },
    },
  };
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("teamhub agent avatar CLI", () => {
  it("lists all Sponsor-owned agent avatars including Another Me and General agents", async () => {
    const cwd = await makeTempDir();
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(requestUrl(url)).toBe(
        "https://teamhub.example.test/api/agent/v1/agents/avatars/query",
      );
      expect(init?.method).toBe("POST");
      return new Response(
        JSON.stringify({
          agents: [
            {
              actor_id: "actor_anotherme_1",
              name: "Linger",
              agent_type: "anotherme",
              avatar_key: "figure:panther:3B6969",
              kind: "figure",
              figure: "panther",
              color: "#3B6969",
              has_avatar_image: false,
            },
            {
              actor_id: "actor_scout_1",
              name: "Scout",
              agent_type: "general",
              avatar_key: "image:216A7A",
              kind: "image",
              figure: "fox",
              color: "#216A7A",
              has_avatar_image: true,
              avatar_image_url:
                "/v0/tenants/t1/agents/actor_scout_1/avatar-image?v=1",
            },
          ],
          available_figures: [
            { name: "panther", default_color: "#3B6969" },
            { name: "fox", default_color: "#356B70" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { stdout, stderr, deps } = makeDeps(cwd, fetchMock);
    const code = await runCli(["agent", "avatar", "list"], deps);
    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    const out = stdout.join("");
    expect(out).toContain("actor_anotherme_1");
    expect(out).toContain("[anotherme]");
    expect(out).toContain("actor_scout_1");
    expect(out).toContain("color=#216A7A");
    expect(out).toContain("fallback=fox");
  });

  it("uploads a local PNG image with --auto-color and sends a valid data URL + invocation_id", async () => {
    const cwd = await makeTempDir();
    const imgPath = path.join(cwd, "custom-avatar.png");
    await writeFile(imgPath, PNG_1X1);

    let sentBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(requestUrl(url)).toBe(
        "https://teamhub.example.test/api/agent/v1/agents/avatar",
      );
      expect(init?.method).toBe("POST");
      sentBody = parseJsonBody(init);
      return new Response(
        JSON.stringify({
          status: "applied",
          agent: {
            actor_id: "actor_anotherme_1",
            name: "Linger",
            agent_type: "anotherme",
            avatar_key: "image:3D618B",
            kind: "image",
            figure: "panther",
            color: "#3D618B",
            has_avatar_image: true,
            avatar_image_url:
              "/v0/tenants/t1/agents/actor_anotherme_1/avatar-image?v=abc",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { stdout, stderr, deps } = makeDeps(cwd, fetchMock);
    const code = await runCli(
      [
        "agent",
        "avatar",
        "set",
        "--agent-id",
        "actor_anotherme_1",
        "--file",
        "./custom-avatar.png",
        "--auto-color",
        "--operation-id",
        "op-avatar-1",
        "--json",
      ],
      deps,
    );

    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(sentBody?.actor_id).toBe("actor_anotherme_1");
    expect(sentBody?.auto_color).toBe(true);
    expect(String(sentBody?.invocation_id)).toMatch(
      /^agent-invocation-sha256:[a-f0-9]{64}$/u,
    );
    expect(String(sentBody?.avatar_image)).toMatch(/^data:image\/png;base64,/u);
    const parsed = JSON.parse(stdout.join("")) as {
      status: string;
      agent: { avatar_key: string; color: string };
    };
    expect(parsed.status).toBe("applied");
    expect(parsed.agent.avatar_key).toBe("image:3D618B");
  });

  it("supports resetting an agent avatar back to its deterministic default", async () => {
    const cwd = await makeTempDir();
    let sentBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      sentBody = parseJsonBody(init);
      return new Response(
        JSON.stringify({
          status: "applied",
          agent: {
            actor_id: "actor_scout_1",
            name: "Scout",
            agent_type: "general",
            avatar_key: "figure:fox:356B70",
            kind: "figure",
            figure: "fox",
            color: "#356B70",
            has_avatar_image: false,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { stdout, deps } = makeDeps(cwd, fetchMock);
    const code = await runCli(
      ["agent", "avatar", "reset", "--agent-id", "actor_scout_1"],
      deps,
    );
    expect(code).toBe(0);
    expect(sentBody?.reset).toBe(true);
    expect(sentBody?.actor_id).toBe("actor_scout_1");
    expect(stdout.join("")).toContain("figure:fox:356B70");
  });

  it("rejects non-image files and invalid color flags before calling TeamHub", async () => {
    const cwd = await makeTempDir();
    const badPath = path.join(cwd, "not-an-image.txt");
    await writeFile(badPath, "hello world");
    const fetchMock = vi.fn<typeof fetch>();

    const badColor = makeDeps(cwd, fetchMock);
    expect(
      await runCli(
        ["agent", "avatar", "set", "--color", "not-hex"],
        badColor.deps,
      ),
    ).toBe(2);

    const badFile = makeDeps(cwd, fetchMock);
    expect(
      await runCli(
        ["agent", "avatar", "set", "--file", "./not-an-image.txt"],
        badFile.deps,
      ),
    ).toBe(2);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "refuses symlinked files, symlinked directories, and protected files in agent avatar set --file (#1765)",
    async () => {
      const cwd = await makeTempDir();
      const outside = await makeTempDir();
      const outsidePng = path.join(outside, "secret.png");
      await writeFile(outsidePng, PNG_1X1);
      await symlink(outsidePng, path.join(cwd, "avatar-link.png"));
      await symlink(outside, path.join(cwd, "outside-dir"));
      await writeFile(path.join(cwd, ".env"), PNG_1X1);

      const fetchMock = vi.fn<typeof fetch>();
      for (const candidate of [
        "./avatar-link.png",
        "./outside-dir/secret.png",
        "./.env",
      ]) {
        const run = makeDeps(cwd, fetchMock);
        const code = await runCli(
          ["agent", "avatar", "set", "--file", candidate],
          run.deps,
        );
        expect(code, candidate).toBe(2);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});
