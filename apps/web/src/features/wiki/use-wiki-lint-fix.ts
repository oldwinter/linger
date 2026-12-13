import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import type { ReadOnlyWikiLintWarning } from "@/components/read-only-markdown-presentation";
import { personalWikiDocumentsQueryKey as wikiDocumentsQueryKey } from "@/features/teamhub/document-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { wikiPageKey } from "./wiki-display-state";

const MAX_TARGET_SECTION_CHARS = 200;
const MAX_CORRECTION_CONTENT_CHARS = 2000;
const CANONICAL_WIKI_MD_KEY_PATTERN = /^[a-z0-9][a-z0-9._/-]*\.md$/u;

function canonicalRefreshPageKey(pagePath: string): string | undefined {
  const normalized = pagePath.trim().replace(/^\/+/u, "");
  if (!normalized) return undefined;
  const withExtension = normalized.toLowerCase().endsWith(".md")
    ? normalized.toLowerCase()
    : `${normalized.toLowerCase()}.md`;
  return CANONICAL_WIKI_MD_KEY_PATTERN.test(withExtension)
    ? withExtension
    : undefined;
}

/**
 * Returns a durable `onRequestLintFix` handler for Personal Wiki pages:
 * saves the lint correction directive as a TeamHub `correction` annotation
 * (which takes priority on refresh) and requests a targeted page refresh.
 */
export function useWikiLintFixRequest({
  client,
  pagePath,
  tenantId,
}: {
  readonly client: TeamHubClient | undefined;
  readonly pagePath: string | undefined;
  readonly tenantId: string | undefined;
}):
  | ((
      warning: ReadOnlyWikiLintWarning,
      correctionPrompt: string,
    ) => Promise<void>)
  | undefined {
  const queryClient = useQueryClient();
  const normalizedKey = pagePath ? wikiPageKey(pagePath) : "";
  const refreshPageKey = pagePath
    ? canonicalRefreshPageKey(pagePath)
    : undefined;
  const canRequest = Boolean(
    tenantId && normalizedKey && typeof client?.api?.POST === "function",
  );

  const handleRequestLintFix = useCallback(
    async (warning: ReadOnlyWikiLintWarning, correctionPrompt: string) => {
      if (!tenantId || !normalizedKey || !client?.api?.POST) {
        throw new Error("Personal Wiki correction API is unavailable");
      }
      const targetSection = warning.sourceRef
        .trim()
        .slice(0, MAX_TARGET_SECTION_CHARS);
      const content = correctionPrompt
        .trim()
        .slice(0, MAX_CORRECTION_CONTENT_CHARS);
      await teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/personal-wiki/annotations", {
          body: {
            content,
            kind: "correction",
            page_key: normalizedKey,
            ...(targetSection ? { target_section: targetSection } : {}),
          },
          params: { path: { tenantId } },
        }),
      );
      await queryClient.invalidateQueries({
        queryKey: ["teamhub", tenantId, "personal-wiki", "annotations"],
      });
      if (refreshPageKey) {
        try {
          await teamHubData(
            client.api.POST("/v0/tenants/{tenantId}/personal-wiki/refresh", {
              body: { page_keys: [refreshPageKey] },
              params: { path: { tenantId } },
            }),
          );
          await queryClient.invalidateQueries({
            queryKey: ["teamhub", tenantId, "personal-wiki"],
          });
          await queryClient.invalidateQueries({
            queryKey: wikiDocumentsQueryKey(tenantId),
          });
        } catch {
          // The durable correction annotation is already persisted and will be
          // honored on the next refresh even if an immediate refresh is skipped.
        }
      }
    },
    [client, normalizedKey, queryClient, refreshPageKey, tenantId],
  );

  return canRequest ? handleRequestLintFix : undefined;
}
