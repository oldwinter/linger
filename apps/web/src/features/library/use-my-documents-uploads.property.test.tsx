import { act, cleanup, renderHook } from "@testing-library/react";
import fc from "fast-check";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocument } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { libraryMessages as m } from "./library.messages";
import {
  resetTenantUploadsForTest,
  tenantUploads,
  type TenantUploadError,
  type UploadFailure,
  useTenantUploads,
} from "./library-upload-queue";
import { useMyDocumentsUploads } from "./use-my-documents-uploads";

// Covers commits:
// - 3321f332c (library-upload-failure-queue-removal)
// - 176b140b8 (library-upload-multi-parent-retry-conservation)

function isFailureEnvelope(
  error: TenantUploadError | null,
): error is { readonly failures: readonly UploadFailure[] } {
  return Boolean(error && typeof error === "object" && "failures" in error);
}

describe("tenantUploads failure queue removal [3321f332c]", () => {
  afterEach(() => {
    cleanup();
    resetTenantUploadsForTest();
  });

  it("isolates tenants, removes only matching failure ids, clears empty failure lists to null, and is a no-op on non-failure errors", () => {
    const tenants = ["tenant-alpha", "tenant-beta", "tenant-gamma"] as const;
    const tenantIdArb = fc.constantFrom(...tenants);
    const failureIdArb = fc.constantFrom(
      "f-1",
      "f-2",
      "f-3",
      "f-4",
      "f-missing",
    );
    const failureArb = fc.record({
      filename: fc.stringMatching(/^[a-z0-9]{1,8}\.md$/),
      id: failureIdArb,
      message: fc.constantFrom(
        "Network failed",
        "Too large",
        m.uploadFolderMissing,
      ),
    });

    const errorValueArb: fc.Arbitrary<TenantUploadError | null> = fc.oneof(
      fc.constant(null),
      fc.constant("Plain error text"),
      fc.constant(m.uploadBusy),
      fc
        .uniqueArray(failureArb, {
          maxLength: 5,
          minLength: 1,
          selector: (item) => item.id,
        })
        .map((failures) => ({ failures })),
    );

    const opArb = fc.oneof(
      fc.record({
        error: errorValueArb,
        kind: fc.constant("setError" as const),
        tenantId: tenantIdArb,
      }),
      fc.record({
        failureId: failureIdArb,
        kind: fc.constant("removeFailure" as const),
        tenantId: tenantIdArb,
      }),
    );

    const { result } = renderHook(() => ({
      "tenant-alpha": useTenantUploads("tenant-alpha"),
      "tenant-beta": useTenantUploads("tenant-beta"),
      "tenant-gamma": useTenantUploads("tenant-gamma"),
    }));

    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 30, minLength: 1 }), (ops) => {
        act(() => {
          resetTenantUploadsForTest();
        });
        const model = new Map<string, TenantUploadError | null>();
        for (const tid of tenants) {
          model.set(tid, null);
        }

        for (const op of ops) {
          act(() => {
            if (op.kind === "setError") {
              tenantUploads.setError(op.tenantId, op.error);
            } else {
              tenantUploads.removeFailure(op.tenantId, op.failureId);
            }
          });

          if (op.kind === "setError") {
            model.set(op.tenantId, op.error);
          } else {
            const current = model.get(op.tenantId) ?? null;
            if (isFailureEnvelope(current)) {
              const remaining = current.failures.filter(
                (item) => item.id !== op.failureId,
              );
              model.set(
                op.tenantId,
                remaining.length > 0 ? { failures: remaining } : null,
              );
            }
          }

          // Verify every tenant matches model, with zero cross-tenant mutation
          for (const tid of tenants) {
            const actual = result.current[tid].error;
            const expected = model.get(tid) ?? null;
            expect(actual).toEqual(expected);
            if (isFailureEnvelope(actual)) {
              expect(actual.failures.length).toBeGreaterThan(0);
            }
          }
        }
      }),
      { numRuns: 50 },
    );
  });
});

describe("useMyDocumentsUploads multi-parent retry conservation [176b140b8]", () => {
  afterEach(() => {
    cleanup();
    resetTenantUploadsForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("groups retries by original parentId, preserves all non-retryable and still-failing entries, and removes succeeded items", async () => {
    const parentIdArb = fc.constantFrom(
      undefined,
      "folder-a",
      "folder-b",
      "folder-c",
    );
    const itemSpecArb = fc.record({
      filename: fc.stringMatching(/^[a-z0-9]{1,6}\.md$/),
      parentId: parentIdArb,
      retryable: fc.boolean(),
      succeedsOnRetry: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(itemSpecArb, {
          maxLength: 7,
          minLength: 1,
          selector: (item) => `${item.parentId ?? "root"}:${item.filename}`,
        }),
        async (specs) => {
          cleanup();
          resetTenantUploadsForTest();
          vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
            queueMicrotask(() => cb(0));
            return 1;
          });

          const tenantId = `tenant-retry-${Math.random().toString(36).slice(2, 8)}`;
          const runtime = createTestTeamHubRuntime();

          const specByKey = new Map(
            specs.map((spec) => [
              `${spec.parentId ?? "root"}:${spec.filename}`,
              spec,
            ]),
          );
          const submittedParents = new Map<string, string | undefined>();
          let docCounter = 0;

          vi.spyOn(
            runtime.client,
            "uploadPersonalWikiDocument",
          ).mockImplementation(async (_tid, input) => {
            const key = `${input.parentId ?? "root"}:${input.file.name}`;
            submittedParents.set(key, input.parentId);
            const spec = specByKey.get(key);
            if (!spec?.succeedsOnRetry) {
              throw new Error(`upload failed for ${input.file.name}`);
            }
            docCounter += 1;
            return {
              id: `doc-${docCounter}`,
              tenant_id: tenantId,
              title: input.file.name,
            } as unknown as TeamHubDocument;
          });

          const initialFailures: UploadFailure[] = specs.map((spec, index) => ({
            filename: spec.filename,
            id: `fail-${index}`,
            message: "Initial failure",
            parentId: spec.parentId,
            ...(spec.retryable
              ? {
                  source: {
                    file: new File(["hello"], spec.filename, {
                      type: "text/markdown",
                    }),
                    folderPath: [],
                  },
                }
              : {}),
          }));

          tenantUploads.setActive(tenantId, false);
          tenantUploads.setError(tenantId, { failures: initialFailures });

          const wrapper = ({ children }: { children: ReactNode }) => (
            <MemoryRouter>
              <TeamHubRuntimeProvider runtime={runtime}>
                {children}
              </TeamHubRuntimeProvider>
            </MemoryRouter>
          );

          const { result } = renderHook(
            () => ({
              queue: useTenantUploads(tenantId),
              uploads: useMyDocumentsUploads({
                creating: null,
                expandFolder: vi.fn(),
                items: [],
                onChanged: vi.fn(async () => undefined),
                setCreating: vi.fn(),
                setError: vi.fn(),
                tenantId,
              }),
            }),
            { wrapper },
          );

          await act(async () => {
            await result.current.uploads.retryAllFailedUploads();
          });

          const retryableSpecs = specs.filter((s) => s.retryable);
          const nonRetryableSpecs = specs.filter((s) => !s.retryable);

          // Every retryable item was submitted to its EXACT original parentId
          expect(submittedParents.size).toBe(retryableSpecs.length);
          for (const spec of retryableSpecs) {
            const key = `${spec.parentId ?? "root"}:${spec.filename}`;
            expect(submittedParents.has(key)).toBe(true);
            expect(submittedParents.get(key)).toBe(spec.parentId);
          }

          // Final failure list must contain exactly:
          // all non-retryable items + all retryable items that failed again
          const expectedRemainingKeys = [
            ...nonRetryableSpecs,
            ...retryableSpecs.filter((s) => !s.succeedsOnRetry),
          ]
            .map((s) => `${s.parentId ?? "root"}:${s.filename}`)
            .sort();

          const actualRemainingKeys = result.current.uploads.failedUploads
            .map((f) => `${f.parentId ?? "root"}:${f.filename}`)
            .sort();

          expect(actualRemainingKeys).toEqual(expectedRemainingKeys);

          // Succeeded items must be gone; if none remain, queue error is null
          if (expectedRemainingKeys.length === 0) {
            expect(result.current.queue.error).toBeNull();
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});
