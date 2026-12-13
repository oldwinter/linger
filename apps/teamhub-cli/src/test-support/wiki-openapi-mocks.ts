export async function mockWikiAgentEndpoint(
  endpoint: string,
  request: Request,
  digest: (bytes: Uint8Array | string) => string,
): Promise<Response | undefined> {
  if (endpoint === "/api/agent/v1/wiki/pages/export") {
    const md = "# Local AI\n\nNotes on [Architecture](./architecture.md).\n";
    return Response.json({
      wiki_revision_id: "document_wiki_revision_one",
      published_at: "2026-12-06T12:00:00Z",
      pages: [
        {
          document_id: "document_wiki_1",
          page_key: "topics/local-ai.md",
          title: "Local AI",
          collection: "topics",
          version_id: "version_wiki_1",
          sha256: digest(md),
          size_bytes: Buffer.byteLength(md, "utf8"),
          updated_at: "2026-12-06T12:00:00Z",
          markdown: md,
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/wiki/pages/pull-corrections") {
    const payload = (await request.clone().json()) as {
      dry_run?: boolean;
      edits: Array<{ page_key: string }>;
    };
    return Response.json({
      dry_run: payload.dry_run === true,
      results: payload.edits.map((edit) => ({
        page_key: edit.page_key,
        status: payload.dry_run ? "dry_run" : "applied",
        message: "Validated local Wiki vault edit.",
        ...(payload.dry_run
          ? {}
          : { correction_document_id: "document_corr_1" }),
      })),
    });
  }
  if (endpoint === "/api/agent/v1/wiki/garden/export") {
    return Response.json({
      blocked: false,
      pages: [
        {
          document_id: "document_wiki_1",
          page_key: "topics/local-ai.md",
          slug: "local-ai",
          title: "Local AI",
          collection: "topics",
          updated_at: "2026-12-06T12:00:00Z",
          original_markdown: "# Local AI\n\nPrivate note alice@corp.io.\n",
          sanitized_markdown:
            '---\ntitle: "Local AI"\nslug: "local-ai"\npublished_from: lingerx-wiki\nsanitized: true\n---\n\n# Local AI\n\nPrivate note [redacted-email].\n',
          redactions: [
            {
              kind: "personal_emails",
              count: 1,
              description: "Redacted personal email addresses",
            },
          ],
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/wiki/proposals") {
    const payload = (await request.clone().json()) as {
      page_key: string;
      kind: string;
      title: string;
      target_section?: string;
      content: string;
      source_refs?: string[];
    };
    return Response.json(
      {
        proposal: {
          id: "wprop_contract_1",
          page_key: payload.page_key,
          kind: payload.kind,
          title: payload.title,
          target_section: payload.target_section ?? "",
          content: payload.content,
          source_refs: payload.source_refs ?? [],
          status: "pending",
          proposer_actor_id: "actor_agent",
          created_at: "2026-12-13T01:00:00Z",
        },
      },
      { status: 201 },
    );
  }
  return undefined;
}
