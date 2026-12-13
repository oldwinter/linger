import type { HTMLAttributes, ReactNode } from "react";

export function EnterpriseEmptyStateNote({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <p className="rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
      {children}
    </p>
  );
}

export function EnterpriseSecretCode({ children }: { children: ReactNode }) {
  return (
    <code className="min-w-0 flex-1 break-all rounded-lg bg-muted px-3 py-2 font-mono text-xs text-foreground select-all">
      {children}
    </code>
  );
}

export function EnterpriseCompactItemRow({
  children,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-card px-3 py-2 text-xs"
      {...props}
    >
      {children}
    </div>
  );
}
