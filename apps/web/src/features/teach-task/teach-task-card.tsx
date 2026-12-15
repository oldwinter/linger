import type { ReactNode } from "react";

export function TeachTaskSurfaceCard({
  children,
}: {
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
      {children}
    </div>
  );
}
