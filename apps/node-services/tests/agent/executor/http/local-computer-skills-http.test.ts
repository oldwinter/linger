import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
} from "../../../../src/agent/executor/http/local-computer-http.js";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalRuntimeUnavailableError,
  LocalSkillOperationError,
  type LocalComputerManagement,
  type LocalSkillPackageArchive,
  type LocalSkillPackageCommand,
  type LocalSkillScanCommand,
  type LocalSkillScanResult,
} from "../../../../src/agent/runner-gateway/local-computer-management.js";

const scanPath =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/skill-scans";
const packagePath =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/skill-packages";

function createApp(handlersInput: {
  readonly scanLocalSkills?: (
    command: LocalSkillScanCommand,
  ) => Promise<LocalSkillScanResult>;
  readonly packageLocalSkill?: (
    command: LocalSkillPackageCommand,
  ) => Promise<LocalSkillPackageArchive>;
}) {
  const handlers = createLocalComputerRouteHandlers({
    localComputerManagement:
      handlersInput as unknown as LocalComputerManagement,
    pathId: (context, name) => context.req.param(name) ?? "",
    readJsonBody: (context) => context.req.json(),
  });
  const app = new Hono();
  app.post(
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/skill-scans",
    handlers.scanLocalComputerSkills,
  );
  app.post(
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/skill-packages",
    handlers.packageLocalComputerSkill,
  );
  app.onError((error, context) =>
    error instanceof LocalComputerHttpError
      ? context.json(
          { error: { code: error.errorCode, message: error.message } },
          error.status,
        )
      : context.json({ error: { code: "internal" } }, 500),
  );
  return app;
}

const validScanBody = {
  request_id: "req-scan-1",
  scan_id: "scan-1",
  runtime_type: "antigravity",
  expires_at: "2099-08-17T09:10:00.000Z",
};

const validPackageBody = {
  request_id: "req-pkg-1",
  runtime_type: "antigravity",
  skill_name: "verify",
  expires_at: "2099-08-17T09:10:00.000Z",
};

describe("Agent Management local-skills HTTP routes", () => {
  it("distinguishes LOCAL_RUNTIME_UNAVAILABLE from LOCAL_SKILL_CAPABILITY_UNAVAILABLE on scan and package", async () => {
    const cases: Array<{
      readonly name: string;
      readonly error: Error;
      readonly status: number;
      readonly code: string;
    }> = [
      {
        name: "runtime unavailable",
        error: new LocalRuntimeUnavailableError("antigravity"),
        status: 409,
        code: "LOCAL_RUNTIME_UNAVAILABLE",
      },
      {
        name: "outdated daemon capability",
        error: new LocalComputerCapabilityError(
          'Upgrade Local Computer to scan "antigravity" Skills',
        ),
        status: 409,
        code: "LOCAL_SKILL_CAPABILITY_UNAVAILABLE",
      },
      {
        name: "daemon runtime unavailable operation error",
        error: new LocalSkillOperationError(
          "LOCAL_RUNTIME_UNAVAILABLE",
          "Runtime is unavailable",
          true,
        ),
        status: 409,
        code: "LOCAL_RUNTIME_UNAVAILABLE",
      },
      {
        name: "daemon unreadable directory",
        error: new LocalSkillOperationError(
          "LOCAL_SKILL_DIRECTORY_UNREADABLE",
          "Local Skill directory could not be read",
          false,
        ),
        status: 409,
        code: "LOCAL_SKILL_DIRECTORY_UNREADABLE",
      },
      {
        name: "skill not found",
        error: new LocalSkillOperationError(
          "LOCAL_SKILL_NOT_FOUND",
          "Local Skill was not found",
          false,
        ),
        status: 404,
        code: "LOCAL_SKILL_NOT_FOUND",
      },
      {
        name: "limit exceeded",
        error: new LocalSkillOperationError(
          "LOCAL_SKILL_LIMIT_EXCEEDED",
          "Archive too large",
          false,
        ),
        status: 413,
        code: "LOCAL_SKILL_LIMIT_EXCEEDED",
      },
      {
        name: "invalid command",
        error: new LocalSkillOperationError(
          "LOCAL_SKILL_COMMAND_INVALID",
          "Local Skill Runtime type is invalid",
          false,
        ),
        status: 400,
        code: "LOCAL_SKILL_COMMAND_INVALID",
      },
      {
        name: "computer not found",
        error: new LocalComputerNotFoundError(),
        status: 404,
        code: "local_computer_not_found",
      },
      {
        name: "computer offline",
        error: new LocalComputerOfflineError(),
        status: 503,
        code: "local_computer_offline",
      },
    ];

    for (const tc of cases) {
      const app = createApp({
        scanLocalSkills: async () => {
          throw tc.error;
        },
        packageLocalSkill: async () => {
          throw tc.error;
        },
      });

      const scanRes = await app.request(scanPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validScanBody),
      });
      expect(scanRes.status, `scan: ${tc.name}`).toBe(tc.status);
      const scanJson = (await scanRes.json()) as { error: { code: string } };
      expect(scanJson.error.code, `scan: ${tc.name}`).toBe(tc.code);

      const pkgRes = await app.request(packagePath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validPackageBody),
      });
      expect(pkgRes.status, `package: ${tc.name}`).toBe(tc.status);
      const pkgJson = (await pkgRes.json()) as { error: { code: string } };
      expect(pkgJson.error.code, `package: ${tc.name}`).toBe(tc.code);
    }
  });

  it("rejects unknown runtime types with HTTP 400 before calling management", async () => {
    const scanLocalSkills = vi.fn();
    const packageLocalSkill = vi.fn();
    const app = createApp({ scanLocalSkills, packageLocalSkill });

    const badScan = await app.request(scanPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...validScanBody, runtime_type: "unknown-rt" }),
    });
    expect(badScan.status).toBe(400);

    const badPkg = await app.request(packagePath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...validPackageBody, runtime_type: "unknown-rt" }),
    });
    expect(badPkg.status).toBe(400);
    expect(scanLocalSkills).not.toHaveBeenCalled();
    expect(packageLocalSkill).not.toHaveBeenCalled();
  });
});
