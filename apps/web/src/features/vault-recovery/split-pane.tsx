import type { ReactNode } from "react";

export function RecoverySplitPane({
  left,
  right,
}: {
  readonly left: ReactNode;
  readonly right: ReactNode;
}) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,21rem)_minmax(0,1fr)]">
      <section className="flex min-w-0 flex-col rounded-xl border border-app-border bg-app-surface">
        {left}
      </section>
      <section className="flex min-w-0 flex-col rounded-xl border border-app-border bg-app-surface">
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
