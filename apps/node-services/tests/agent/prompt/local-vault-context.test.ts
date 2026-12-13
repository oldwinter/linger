import { describe, expect, it } from "vitest";
import { renderHelperContextBlock } from "../../../src/agent/prompt/agent-instructions.js";
import { createAgentIdentityHttpResolver } from "../../../src/agent/executor/http/agent-identity-http-resolver.js";

describe("local_vault helper knowledge source integration", () => {
  it("renders read_only and append_inbox vault guidance with traceable citation format", () => {
    const readOnlyBlock = renderHelperContextBlock({
      helperPurpose: "on_demand_qa",
      knowledgeSources: [
        {
          id: "aks_1",
          sourceKind: "local_vault",
          title: "Research Vault",
          localComputerId: "comp_1",
          localVaultId: "lvlt_abcdefgh1234",
          localVaultMeta: {
            isObsidianVault: true,
            vaultName: "Research",
            accessMode: "read_only",
            noteCount: 250,
          },
        },
      ],
    });
    expect(readOnlyBlock).toContain("vault_search");
    expect(readOnlyBlock).toContain("vault_read");
    expect(readOnlyBlock).toContain("vault_backlinks");
    expect(readOnlyBlock).toContain("vault_outline");
    expect(readOnlyBlock).not.toContain("vault_append_inbox");
    expect(readOnlyBlock).toContain("lvlt_abcdefgh1234");
    expect(readOnlyBlock).toContain(
      "[vault:<vault_id>|<rel_path>#<heading>|L<start>-L<end>]",
    );

    const writableBlock = renderHelperContextBlock({
      knowledgeSources: [
        {
          id: "aks_2",
          sourceKind: "local_vault",
          title: "Notes",
          localComputerId: "comp_1",
          localVaultId: "lvlt_abcdefgh1234",
          localVaultMeta: {
            isObsidianVault: true,
            vaultName: "Notes",
            accessMode: "append_inbox",
            writableSubpath: "Inbox/LingerX",
          },
        },
      ],
    });
    expect(writableBlock).toContain("vault_append_inbox");
    expect(writableBlock).toContain("Inbox/LingerX");
  });

  it("parses local_vault knowledge_sources in AgentIdentity HTTP resolver", async () => {
    const resolver = createAgentIdentityHttpResolver({
      baseUrl: "http://127.0.0.1:4100",
      serviceToken: "secret-token",
      fetch: async () =>
        new Response(
          JSON.stringify({
            agent_id: "agt_1",
            agent_type: "general",
            actor: {
              id: "act_agent",
              kind: "agent",
              display_name: "Obsidian Helper",
            },
            sponsor: { id: "act_human", display_name: "Alice" },
            helper_purpose: "on_demand_qa",
            knowledge_sources: [
              {
                id: "aks_vault_1",
                source_kind: "local_vault",
                title: "Engineering Vault",
                local_computer_id: "comp_local",
                local_vault_id: "lvlt_12345678abcd",
                local_vault_meta: {
                  is_obsidian_vault: true,
                  vault_name: "Engineering",
                  access_mode: "read_only",
                  note_count: 142,
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const identity = await resolver.resolveIdentity("agt_1");
    expect(identity.knowledgeSources).toHaveLength(1);
    expect(identity.knowledgeSources?.[0]).toEqual({
      id: "aks_vault_1",
      sourceKind: "local_vault",
      title: "Engineering Vault",
      localComputerId: "comp_local",
      localVaultId: "lvlt_12345678abcd",
      localVaultMeta: {
        isObsidianVault: true,
        vaultName: "Engineering",
        accessMode: "read_only",
        noteCount: 142,
      },
    });
  });
});
