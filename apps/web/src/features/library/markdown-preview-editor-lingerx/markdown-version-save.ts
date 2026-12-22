import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import type { TeamHubDocumentVersion } from "@/features/teamhub/teamhub-types";

/**
 * Persists edited local Markdown content as a new immutable TeamHub Document
 * Version using optimistic concurrency (`expectedCurrentVersionId`) and an
 * idempotency key.
 */
export async function saveMarkdownDocumentVersion(input: {
  readonly client: TeamHubClient;
  readonly documentId: string;
  readonly expectedCurrentVersionId: string;
  readonly filename: string;
  readonly markdown: string;
  readonly representationFormat: string;
}): Promise<TeamHubDocumentVersion> {
  const file = new File([input.markdown], input.filename, {
    type: "text/markdown",
  });
  return input.client.uploadDocumentVersion(
    input.documentId,
    {
      expectedCurrentVersionId: input.expectedCurrentVersionId,
      file,
      representationFormat: input.representationFormat,
    },
    createTeamHubIdempotencyKey(),
  );
}
