import { lazy, Suspense, type ComponentProps } from "react";

import { Skeleton } from "@/components/ui/skeleton";

import type { StudioApprovalDrawer as StudioApprovalDrawerType } from "./studio-approval-drawer";

const LazyDrawer = lazy(() =>
  import("./studio-approval-drawer").then((mod) => ({
    default: mod.StudioApprovalDrawer,
  })),
);

export type LazyStudioApprovalDrawerProps = ComponentProps<
  typeof StudioApprovalDrawerType
>;

export function LazyStudioApprovalDrawer(props: LazyStudioApprovalDrawerProps) {
  return (
    <Suspense
      fallback={
        <div
          aria-busy="true"
          className="flex flex-col gap-2.5 rounded-2xl border border-border bg-app-surface p-4 shadow-lg"
          data-testid="live-studio-approval-drawer-loading"
          role="status"
        >
          <Skeleton className="h-5 w-1/2 rounded-lg" />
          <Skeleton className="h-16 rounded-xl" />
          <Skeleton className="h-9 rounded-lg" />
        </div>
      }
    >
      <LazyDrawer {...props} />
    </Suspense>
  );
}
