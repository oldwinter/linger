import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { tenantAgentsQueryKey } from "./room-queries";
import { RoomSecondaryNavigation } from "./room-secondary-navigation";

describe("AgentCreateMenu -> Import Package (.linger-agent.zip) end-to-end flow", () => {
  it("opens import directly from AgentCreateMenu, displays 422 secret-blocked findings, previews clean dry-run, confirms import, and closes dialog", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const onCloseMobile = vi.fn();

    interface RecordedImportRequest {
      dryRun: boolean;
      fileName: string;
      name: string | null;
      computerId: string | null;
      workspaceGrantId: string | null;
      runtimeType: string | null;
      model: string | null;
      importMemory: string | null;
      importMcpServers: string | null;
    }

    let currentFormFields: Record<string, string> = {};
    const formSetSpy = vi
      .spyOn(FormData.prototype, "set")
      .mockImplementation(function (
        this: FormData,
        key: string,
        value: string | Blob,
        fileName?: string,
      ) {
        currentFormFields[key] =
          typeof value === "string"
            ? value
            : (fileName ?? (value instanceof File ? value.name : "blob"));
        return undefined;
      });

    const requests: RecordedImportRequest[] = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      ({ query }) => {
        const dryRun = query.get("dry_run") === "true";
        const fields = currentFormFields;
        currentFormFields = {};
        const fileName = fields.package ?? "";
        requests.push({
          dryRun,
          fileName,
          name: fields.name ?? null,
          computerId: fields.computer_id ?? null,
          workspaceGrantId: fields.workspace_grant_id ?? null,
          runtimeType: fields.runtime_type ?? null,
          model: fields.model ?? null,
          importMemory: fields.import_memory ?? null,
          importMcpServers: fields.import_mcp_servers ?? null,
        });

        if (fileName.includes("leaked")) {
          return new Response(
            JSON.stringify({
              blocked: true,
              code: "SECRET_SCAN_BLOCKED",
              message: "Import blocked: secrets detected in archive.",
              findings: [
                {
                  file: "SOUL.md",
                  line: 7,
                  column: 14,
                  rule: "openai_api_key",
                  severity: "critical",
                  masked_location: "SOUL.md:7:14 [redacted 42 chars]",
                },
                {
                  file: "skills/deploy.md",
                  line: 12,
                  column: 4,
                  rule: "github_pat",
                  severity: "high",
                  masked_location: "skills/deploy.md:12:4 [redacted 36 chars]",
                },
              ],
              stripped: [],
            }),
            {
              status: 422,
              headers: { "content-type": "application/json" },
            },
          );
        }

        const effectiveName = fields.name || "Release Auditor";

        if (dryRun) {
          return {
            dry_run: true,
            blocked: false,
            manifest: {
              schema_version: "1.0",
              package_kind: "linger-agent",
              name: effectiveName,
              description:
                "Audits release pipelines and verifies CI artifacts.",
              has_memory: true,
              memory_files: ["memory.md"],
              skills: ["release-audit"],
              schedules_count: 1,
              mcp_servers_count: 1,
            },
            plan: {
              comes: [
                {
                  kind: "agent",
                  name: effectiveName,
                  detail: "Audits release pipelines and verifies CI artifacts.",
                },
              ],
              stripped: [
                {
                  kind: "mcp_stdio",
                  name: "local-bash",
                  reason: "Stripped local stdio command MCP for portability.",
                },
              ],
              warnings: ["1 schedule(s) will be imported disabled by default."],
              required_connectors: ["github", "slack"],
            },
            findings: [],
          };
        }

        return new Response(
          JSON.stringify({
            dry_run: false,
            blocked: false,
            manifest: {
              schema_version: "1.0",
              package_kind: "linger-agent",
              name: effectiveName,
              description:
                "Audits release pipelines and verifies CI artifacts.",
              has_memory: false,
              memory_files: [],
              skills: ["release-audit"],
              schedules_count: 1,
              mcp_servers_count: 1,
            },
            plan: {
              comes: [],
              stripped: [],
              warnings: [],
              required_connectors: ["github", "slack"],
            },
            findings: [],
            imported_agent: {
              actor_id: "actor-imported-auditor",
              name: effectiveName,
              description:
                "Audits release pipelines and verifies CI artifacts.",
              memory_imported: false,
              skills_imported: 1,
              schedules_imported: 1,
              mcp_servers_imported: 1,
            },
          }),
          {
            status: 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/rooms`]}>
            <RoomSecondaryNavigation
              onCloseMobile={onCloseMobile}
              onCreateRoom={vi.fn()}
              rooms={runtime.seed.rooms}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Open top-level AgentCreateMenu and pick Import Package (.linger-agent.zip).
    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: "Import Package (.linger-agent.zip)",
      }),
    );
    expect(onCloseMobile).toHaveBeenCalledOnce();

    // 2. Lazy QuickCreateLocalAgentDialog opens directly into the Import Package panel,
    // and resolves the ready Local Computer runtime target automatically.
    await screen.findByTestId("agent-package-import-panel");
    expect(
      await screen.findByText(
        "Confirmed import uses your selected Computer, Runtime, and Model.",
      ),
    ).toBeVisible();

    const fileInput = screen.getByLabelText("Choose .linger-agent.zip file");

    // 3. Upload a secret-leaking archive -> dry-run returns 422 blocked with findings.
    const leakedArchive = new File(
      [Uint8Array.from([0x50, 0x4b, 0x05, 0x06])],
      "leaked-agent.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(fileInput, { target: { files: [leakedArchive] } });
    fireEvent.click(screen.getByRole("button", { name: "Validate & Preview" }));

    const blockedAlert = await screen.findByTestId(
      "agent-package-blocked-alert",
    );
    expect(blockedAlert).toHaveTextContent("Import blocked by secret scanner");
    expect(blockedAlert).toHaveTextContent(
      "SOUL.md · line 7, col 14 · openai_api_key",
    );
    expect(blockedAlert).toHaveTextContent("critical");
    expect(blockedAlert).toHaveTextContent(
      "skills/deploy.md · line 12, col 4 · github_pat",
    );
    expect(screen.queryByTestId("agent-package-import-plan")).toBeNull();

    // 4. Replace with a clean archive -> previous blocked alert clears immediately.
    const cleanArchive = new File(
      [Uint8Array.from([0x50, 0x4b, 0x05, 0x06])],
      "release-auditor.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(fileInput, { target: { files: [cleanArchive] } });
    expect(screen.queryByTestId("agent-package-blocked-alert")).toBeNull();

    // Customize name override and toggle memory off before dry-run preview.
    fireEvent.change(screen.getByLabelText("Agent name override (optional)"), {
      target: { value: "Audit Bot" },
    });
    fireEvent.click(
      screen.getByLabelText("Import curated working memory (MEMORY.md)"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Validate & Preview" }));
    const plan = await screen.findByTestId("agent-package-import-plan");
    expect(plan).toHaveTextContent("Audit Bot");
    expect(plan).toHaveTextContent(
      "Stripped local stdio command MCP for portability.",
    );
    expect(plan).toHaveTextContent("github");
    expect(plan).toHaveTextContent("slack");
    expect(plan).toHaveTextContent(
      "1 schedule(s) will be imported disabled by default.",
    );

    // 5. Confirm Import -> posts dry_run=false with resolved runtime override, invalidates tenant agents, and closes modal.
    fireEvent.click(screen.getByRole("button", { name: "Confirm Import" }));
    await waitFor(() =>
      expect(screen.queryByTestId("agent-package-import-panel")).toBeNull(),
    );

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: tenantAgentsQueryKey(tenantId),
    });
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({
      dryRun: true,
      fileName: "leaked-agent.linger-agent.zip",
    });
    expect(requests[1]).toMatchObject({
      dryRun: true,
      fileName: "release-auditor.linger-agent.zip",
      name: "Audit Bot",
      computerId: "computer-jenny-mac",
      workspaceGrantId: "grant-linger-workspace",
      importMemory: "false",
      importMcpServers: "true",
    });
    expect(requests[2]).toMatchObject({
      dryRun: false,
      fileName: "release-auditor.linger-agent.zip",
      name: "Audit Bot",
      computerId: "computer-jenny-mac",
      workspaceGrantId: "grant-linger-workspace",
      importMemory: "false",
      importMcpServers: "true",
    });
    expect(requests[2]!.runtimeType).toBeTruthy();
    expect(requests[2]!.model).toBeTruthy();

    formSetSpy.mockRestore();
    queryClient.clear();
  });

  it("disables Confirm Import when no ready local computer is available while still allowing dry-run preview and Back navigation", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/rooms`]}>
            <RoomSecondaryNavigation
              onCloseMobile={vi.fn()}
              onCreateRoom={vi.fn()}
              rooms={runtime.seed.rooms}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: "Import Package (.linger-agent.zip)",
      }),
    );

    await screen.findByTestId("agent-package-import-panel");
    expect(
      screen.getByText(
        "Select a Computer, Runtime, and Model in the dialog to confirm import (preview works anytime).",
      ),
    ).toBeVisible();

    const cleanArchive = new File(
      [Uint8Array.from([0x50, 0x4b, 0x05, 0x06])],
      "clean.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByLabelText("Choose .linger-agent.zip file"), {
      target: { files: [cleanArchive] },
    });

    expect(
      screen.getByRole("button", { name: "Validate & Preview" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Confirm Import" }),
    ).toBeDisabled();

    // Clicking Back exits import mode back into the dialog without closing the modal.
    fireEvent.click(screen.getByRole("button", { name: "Back to templates" }));
    await waitFor(() =>
      expect(screen.queryByTestId("agent-package-import-panel")).toBeNull(),
    );
    expect(
      screen.getByRole("dialog", { name: "Create local agent" }),
    ).toBeVisible();

    queryClient.clear();
  });
});
