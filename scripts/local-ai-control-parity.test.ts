import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { parseAgentToDaemonEnvelope } from "@linger/wire-contracts/runner-gateway/validator";

describe("local_ai_control action registration parity (#1755)", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");

  function extractSwitchBody(source: string, signature: string): string {
    const start = source.indexOf(signature);
    if (start < 0) {
      throw new Error(`could not find ${signature}`);
    }
    const openBrace = source.indexOf("{", start);
    let depth = 0;
    for (let i = openBrace; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") {
        depth--;
        if (depth === 0) {
          return source.slice(openBrace, i + 1);
        }
      }
    }
    throw new Error(`unterminated function body for ${signature}`);
  }

  function extractCaseActions(
    body: string,
    constTable: ReadonlyMap<string, string>,
  ): string[] {
    const actions: string[] = [];
    for (const match of body.matchAll(/\bcase\s+([^:]+):/g)) {
      const clause = match[1]!;
      for (const token of clause.split(",")) {
        const trimmed = token.trim();
        const quoted = /^"([^"]+)"$/.exec(trimmed);
        if (quoted) {
          actions.push(quoted[1]!);
        } else if (constTable.has(trimmed)) {
          actions.push(constTable.get(trimmed)!);
        } else if (/^action[A-Z]/.test(trimmed)) {
          throw new Error(`unresolved Go action constant ${trimmed}`);
        }
      }
    }
    return actions;
  }

  it("registers every local-daemon ExecuteContext and TeamHub dispatched action in envelope.schema.json, OpenAPI, and VALID_LOCAL_AI_CONTROL_ACTIONS", () => {
    const daemonDir = path.join(
      repoRoot,
      "apps/computer/local-daemon/internal/daemon",
    );
    const localAiControlGo = readFileSync(
      path.join(daemonDir, "local_ai_control.go"),
      "utf8",
    );
    const localAiControlEnterpriseGo = readFileSync(
      path.join(daemonDir, "local_ai_control_enterprise.go"),
      "utf8",
    );
    const localAiControlP2Go = readFileSync(
      path.join(daemonDir, "local_ai_control_p2.go"),
      "utf8",
    );

    const constTable = new Map<string, string>();
    for (const entry of readdirSync(daemonDir)) {
      if (
        !entry.startsWith("local_ai_control") ||
        !entry.endsWith(".go") ||
        entry.endsWith("_test.go")
      ) {
        continue;
      }
      const source = readFileSync(path.join(daemonDir, entry), "utf8");
      for (const match of source.matchAll(
        /\b(action[A-Za-z0-9_]+)\s*=\s*"([^"]+)"/g,
      )) {
        constTable.set(match[1]!, match[2]!);
      }
    }

    const daemonActions = new Set<string>([
      ...extractCaseActions(
        extractSwitchBody(
          localAiControlGo,
          "func (c *LocalAiController) ExecuteContext(",
        ),
        constTable,
      ),
      ...extractCaseActions(
        extractSwitchBody(
          localAiControlEnterpriseGo,
          "func (c *LocalAiController) executeEnterpriseOrP2Action(",
        ),
        constTable,
      ),
      ...extractCaseActions(
        extractSwitchBody(
          localAiControlP2Go,
          "func (c *LocalAiController) executeP2Action(",
        ),
        constTable,
      ),
    ]);

    expect(daemonActions.size).toBeGreaterThanOrEqual(45);
    for (const required of [
      "autoreview_status",
      "autoreview_update_config",
      "autoreview_upsert_rule",
      "autoreview_delete_rule",
      "autoreview_reset_breaker",
      "autoreview_record_approval",
      "autoreview_revoke_autonomy",
      "autoreview_evaluate",
      "update_org_policy",
      "org_policy_status",
      "flush_enterprise_audit",
      "cua_blocked_apps_get",
      "cua_blocked_apps_set",
      "cua_blocked_apps_list_running",
    ]) {
      expect(daemonActions.has(required)).toBe(true);
    }

    const envelopeSchema = JSON.parse(
      readFileSync(
        path.join(repoRoot, "contracts/runner-gateway/envelope.schema.json"),
        "utf8",
      ),
    ) as {
      $defs: { LocalAiControlAction: { enum: string[] } };
    };
    const schemaActions = new Set<string>(
      envelopeSchema.$defs.LocalAiControlAction.enum,
    );

    const openApiDoc = parseYaml(
      readFileSync(
        path.join(repoRoot, "contracts/openapi/components/local-ai-lab.yaml"),
        "utf8",
      ),
    ) as {
      components: {
        schemas: {
          LocalAiControlRequest: {
            properties: { action: { enum: string[] } };
          };
        };
      };
    };
    const openApiActions = new Set<string>(
      openApiDoc.components.schemas.LocalAiControlRequest.properties.action
        .enum,
    );

    const nodeHttpSource = readFileSync(
      path.join(
        repoRoot,
        "apps/node-services/src/agent/executor/http/local-computer-http.ts",
      ),
      "utf8",
    );
    const registryMatch =
      /const LOCAL_AI_CONTROL_ACTION_REGISTRY\s*=\s*\{([\s\S]*?)\}\s*as const/.exec(
        nodeHttpSource,
      );
    expect(registryMatch).not.toBeNull();
    const httpActions = new Set<string>();
    for (const match of registryMatch![1]!.matchAll(
      /\b([a-z][a-z0-9_]*)\s*:\s*true\b/g,
    )) {
      httpActions.add(match[1]!);
    }

    const missingInSchema = [...daemonActions].filter(
      (action) => !schemaActions.has(action),
    );
    const missingInOpenApi = [...daemonActions].filter(
      (action) => !openApiActions.has(action),
    );
    const missingInHttp = [...daemonActions].filter(
      (action) => !httpActions.has(action),
    );
    expect(missingInSchema).toEqual([]);
    expect(missingInOpenApi).toEqual([]);
    expect(missingInHttp).toEqual([]);
    expect([...httpActions].sort()).toEqual([...schemaActions].sort());

    const teamHubAppDir = path.join(repoRoot, "apps/teamhub/internal/app");
    const teamHubActions = new Set<string>();
    for (const entry of readdirSync(teamHubAppDir)) {
      if (!entry.endsWith(".go") || entry.endsWith("_test.go")) continue;
      const content = readFileSync(path.join(teamHubAppDir, entry), "utf8");
      for (const match of content.matchAll(
        /dispatch(?:DaemonLocalAiControl|LocalGatewayControl)\([^,]+,[^,]+,\s*"([^"]+)"/g,
      )) {
        teamHubActions.add(match[1]!);
      }
    }
    const missingTeamHubInSchema = [...teamHubActions].filter(
      (action) => !schemaActions.has(action),
    );
    const missingTeamHubInHttp = [...teamHubActions].filter(
      (action) => !httpActions.has(action),
    );
    expect(missingTeamHubInSchema).toEqual([]);
    expect(missingTeamHubInHttp).toEqual([]);

    for (const action of daemonActions) {
      const parsed = parseAgentToDaemonEnvelope({
        type: "execute",
        kind: "local_ai_control",
        protocol_version: "2",
        command_id: `cmd-${action}`,
        runner_id: "runner-local",
        tenant_id: "tenant-acme",
        owner_actor_id: "actor-1",
        connection_epoch: 1,
        expires_at: "2026-12-12T12:00:00.000Z",
        action,
      });
      expect(parsed.type).toBe("execute");
    }
  });
});
