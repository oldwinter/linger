/**
 * Self-contained Agent Feature declaration for LingerX Rearview.
 *
 * IMPORTANT (Cycle Boundary Invariant):
 * This module intentionally has ZERO imports from parent directories (`../*`)
 * so that `builtin.ts` and `catalog.generated.ts` depend on it as a pure leaf
 * node without growing the legacy circular-import cluster guarded by
 * `scripts/architecture-cycles.test.ts`.
 *
 * Hard invariants:
 * - Closed vocabulary & fail-closed recording.
 * - Honest monotonic receipts (`✓ -> ? -> !`).
 * - Never auto-injects ledger data into model context (`prepareInput` always returns `null`).
 * - Zero upload / network channel.
 */
import { RearviewLedger, type RearviewPrivateMeta } from "./ledger.js";
import {
  MARK_ERROR,
  MARK_OK,
  MARK_UNKNOWN,
  type RearviewRootWaypoint,
} from "./waypoints.js";

export const REARVIEW_FEATURE_ID = "rearview-lingerx";

export interface RearviewFeatureDeps {
  readonly ledger: RearviewLedger;
}

interface MinimalContextRef {
  readonly kind: string;
  readonly agentId: string;
  readonly roomId?: string;
  readonly taskId?: string;
  readonly documentId?: string;
}

interface MinimalFeatureView {
  readonly ref: Readonly<MinimalContextRef>;
  readonly actorId: string;
  readonly roomKind?: string;
}

interface MinimalMessage {
  readonly documentReferences?: readonly unknown[];
  readonly segments?: readonly { readonly type?: string }[];
}

type MinimalRunEvent =
  | { readonly type: "run.started" }
  | {
      readonly type: "tool.called";
      readonly callId: string;
      readonly toolName: string;
    }
  | {
      readonly type: "tool.returned";
      readonly callId: string;
      readonly toolName: string;
      readonly isError: boolean;
    }
  | { readonly type: "model.responded" }
  | { readonly type: string };

interface MinimalRunTerminalEvent {
  readonly runId: string;
  readonly terminal:
    | { readonly type: "succeeded" }
    | {
        readonly type: "failed";
        readonly failure?: { readonly code?: string };
      }
    | { readonly type: "canceled" };
}

function deriveContextKey(ref: Readonly<MinimalContextRef>): string {
  if (ref.kind === "meta") {
    return `meta:${ref.agentId}:${ref.roomId ?? ""}`;
  }
  if (ref.kind === "alter_ego") {
    return `alter_ego:${ref.agentId}:${ref.taskId ?? ""}`;
  }
  return `${ref.kind}:${ref.agentId}:${ref.documentId ?? ""}`;
}

function resolveRootWaypoint(view: MinimalFeatureView): RearviewRootWaypoint {
  if (view.ref.kind === "alter_ego") return "agent";
  if (view.roomKind === "support") return "support";
  return "turn";
}

function privateMetaFromView(
  view: MinimalFeatureView,
  runId?: string,
): RearviewPrivateMeta {
  return {
    ...(view.ref.kind === "meta" && view.ref.roomId
      ? { roomId: view.ref.roomId }
      : {}),
    ...(runId ? { runId } : {}),
    ...(view.actorId ? { agentActorId: view.actorId } : {}),
  };
}

function hasExplicitReference(message: MinimalMessage): boolean {
  if (
    Array.isArray(message.documentReferences) &&
    message.documentReferences.length > 0
  ) {
    return true;
  }
  if (Array.isArray(message.segments)) {
    return message.segments.some(
      (segment) =>
        segment.type === "document" ||
        segment.type === "file" ||
        segment.type === "reference",
    );
  }
  return false;
}

/**
 * Creates the Rearview Context-scope feature declaration structurally
 * compatible with `FeatureDeclaration` in `../contracts.ts`.
 */
export function createRearviewFeature(deps: RearviewFeatureDeps) {
  const { ledger } = deps;

  return {
    id: REARVIEW_FEATURE_ID,
    context: {
      ports: {
        onContextBound: {},
        prepareInput: {},
        onRunEvent: {},
        onRunTerminal: {},
      },
      create: (boundContext: MinimalFeatureView) => {
        const contextKey = deriveContextKey(boundContext.ref);
        let pendingReference = false;

        const ensureOpenChain = (
          view: MinimalFeatureView,
          runId?: string,
        ): void => {
          if (!ledger.hasOpenChain(contextKey)) {
            ledger.begin(
              contextKey,
              resolveRootWaypoint(view),
              privateMetaFromView(view, runId),
            );
          } else if (runId) {
            ledger.mergePrivateMeta(contextKey, { runId });
          }
          if (pendingReference) {
            ledger.visit(contextKey, "reference", MARK_OK);
            pendingReference = false;
          }
        };

        return {
          onContextBound: () => ({
            stop: async () => {
              ledger.settleOpenAsUnknown(contextKey);
              await ledger.flush();
            },
            flush: async () => {
              await ledger.flush();
            },
          }),
          prepareInput: (
            _view: MinimalFeatureView,
            message: MinimalMessage,
          ) => {
            if (hasExplicitReference(message)) {
              if (ledger.hasOpenChain(contextKey)) {
                ledger.visit(contextKey, "reference", MARK_OK);
              } else {
                pendingReference = true;
              }
            }
            // No Routes / No Auto-Injection: Rearview NEVER injects into model prompts.
            return null;
          },
          onRunEvent: (view: MinimalFeatureView, event: MinimalRunEvent) => {
            switch (event.type) {
              case "run.started": {
                ledger.begin(
                  contextKey,
                  resolveRootWaypoint(view),
                  privateMetaFromView(view),
                );
                if (pendingReference) {
                  ledger.visit(contextKey, "reference", MARK_OK);
                  pendingReference = false;
                }
                break;
              }
              case "tool.called": {
                ensureOpenChain(view);
                const toolEvent = event as Extract<
                  MinimalRunEvent,
                  { readonly type: "tool.called" }
                >;
                ledger.toolCalled(
                  contextKey,
                  toolEvent.callId,
                  toolEvent.toolName,
                );
                break;
              }
              case "tool.returned": {
                ensureOpenChain(view);
                const returnEvent = event as Extract<
                  MinimalRunEvent,
                  { readonly type: "tool.returned" }
                >;
                ledger.toolReturned(
                  contextKey,
                  returnEvent.callId,
                  returnEvent.toolName,
                  Boolean(returnEvent.isError),
                );
                break;
              }
              case "model.responded": {
                ensureOpenChain(view);
                ledger.modelResponded(contextKey);
                break;
              }
              default:
                break;
            }
            return null;
          },
          onRunTerminal: (
            context: MinimalFeatureView,
            event: MinimalRunTerminalEvent,
          ) => {
            ensureOpenChain(context, event.runId);
            const { terminal } = event;
            if (terminal.type === "succeeded") {
              const finalMark = ledger.hasObservedProvider(contextKey)
                ? MARK_OK
                : MARK_UNKNOWN;
              ledger.end(contextKey, finalMark);
              return;
            }
            if (terminal.type === "failed") {
              if (terminal.failure?.code === "execution_outcome_unknown") {
                ledger.visit(contextKey, "provider", MARK_UNKNOWN);
                ledger.end(contextKey, MARK_UNKNOWN);
                return;
              }
              ledger.visit(contextKey, "provider", MARK_ERROR);
              ledger.end(contextKey, MARK_ERROR);
              return;
            }
            // Canceled turns neither fabricate success nor fabricate failure.
            ledger.end(contextKey, MARK_UNKNOWN);
          },
        };
      },
    },
  };
}
