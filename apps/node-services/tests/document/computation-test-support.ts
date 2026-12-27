import {
  applyRoomDocumentSemanticMutation,
  attachRoomDocumentCommentAnchor,
  duplicateRoomDocumentState,
  exportRoomDocumentRevision,
  materializeRoomDocument,
  restoreRoomDocumentRevision,
} from "@linger/document-model";
import { afterAll } from "vitest";

import {
  createDocumentComputationPool,
  DocumentComputationError,
  type DocumentComputation,
  type DocumentModelErrorCode,
} from "../../src/document/computation-pool.js";
import type { DocumentComputations } from "../../src/document/computation-worker.js";
import { installDocumentRuntimeDOM } from "../../src/document/server-dom.js";

const inlineComputations: DocumentComputations = {
  materializeRoomDocument,
  restoreRoomDocumentRevision,
  duplicateRoomDocumentState,
  attachRoomDocumentCommentAnchor,
  applyRoomDocumentSemanticMutation,
  exportRoomDocumentRevision,
};

const modelErrorCodes = new Set<string>([
  "payload_too_large",
  "unsupported_document",
  "validation_failed",
]);

export function useDocumentComputation(): DocumentComputation {
  const computation = createDocumentComputationPool({ size: 1 });
  afterAll(async () => {
    await computation.close();
  });
  return computation;
}

/**
 * In-process DocumentComputation for HTTP contract tests that already install
 * the document DOM and do not exercise worker-thread isolation or responsiveness.
 */
export function useInlineDocumentComputation(): DocumentComputation {
  return {
    async run(name, input) {
      installDocumentRuntimeDOM();
      try {
        const compute = inlineComputations[name] as (arg: unknown) => unknown;
        return (await compute(input)) as never;
      } catch (error) {
        const message =
          error instanceof Error && error.message
            ? error.message
            : "computation failed";
        if (
          error instanceof Error &&
          "code" in error &&
          modelErrorCodes.has(String(error.code))
        ) {
          throw new DocumentComputationError(
            String(error.code) as DocumentModelErrorCode,
            message,
          );
        }
        throw new Error(`Document computation failed: ${message}`, {
          cause: error,
        });
      }
    },
    async close() {},
  };
}
