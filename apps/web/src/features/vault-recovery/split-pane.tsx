import type { ReactNode } from "react";

export function RecoverySplitPane({
  left,
  right,
}: {
  readonly left: ReactNode;
  readonly right: ReactNode;
}) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-12">
      <section className="flex min-w-0 flex-col rounded-xl border border-app-border bg-app-surface lg:col-span-4">
        {left}
      </section>
      <section className="flex min-w-0 flex-col rounded-xl border border-app-border bg-app-surface lg:col-span-8">
        {right}
      </section>
    </div>
  );
}

export function RecoveryEmptyPane({ message }: { readonly message: string }) {
  return (
    <div className="flex flex-1 items-center justify-center p-8 text-center text-xs text-app-muted">
      {message}
    </div>
  );
}
