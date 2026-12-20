const SKELETON_GROUPS = [
  {
    headerWidth: "w-32",
    rows: [
      { titleWidth: "w-44", summaryWidth: "w-64", timeWidth: "w-28" },
      { titleWidth: "w-52", summaryWidth: "w-72", timeWidth: "w-24" },
      { titleWidth: "w-40", summaryWidth: "w-56", timeWidth: "w-28" },
    ],
  },
  {
    headerWidth: "w-28",
    rows: [
      { titleWidth: "w-48", summaryWidth: "w-64", timeWidth: "w-24" },
      { titleWidth: "w-36", summaryWidth: "w-60", timeWidth: "w-28" },
    ],
  },
] as const;

export interface RoutinesCalmSkeletonProps {
  readonly label: string;
}

/**
 * Geometry-matched 3-column static loading placeholder for `RoutinesPage`.
 * Mirrors `RoutineGroupSection` + `RoutineListRow` proportions with zero
 * pulsing animations and zero layout shift when data arrives.
 */
export function RoutinesCalmSkeleton({ label }: RoutinesCalmSkeletonProps) {
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="flex flex-col gap-5"
      data-testid="routines-calm-skeleton"
      role="status"
    >
      {SKELETON_GROUPS.map((group, groupIndex) => (
        <div className="flex flex-col gap-2" key={groupIndex}>
          <div className="flex items-center justify-between gap-3 px-1">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden="true"
                className="size-8 shrink-0 rounded-[20%] bg-app-surface-soft"
              />
              <div className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className={`h-4 rounded bg-muted/65 ${group.headerWidth}`}
                />
                <span
                  aria-hidden="true"
                  className="h-4 w-12 rounded-full bg-app-surface-soft"
                />
              </div>
            </div>
            <span
              aria-hidden="true"
              className="hidden h-6 w-20 rounded-md bg-app-surface-soft sm:block"
            />
          </div>

          <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-card shadow-town-sm">
            {group.rows.map((row, rowIndex) => (
              <div
                className="flex min-w-0 flex-col gap-2.5 px-4 py-3 lg:flex-row lg:items-center lg:gap-4"
                key={rowIndex}
              >
                {/* Left: static status dot + title & schedule summary */}
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <span
                    aria-hidden="true"
                    className="mt-1.5 size-2 shrink-0 rounded-full bg-muted-foreground/30"
                  />
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={`h-4 max-w-full rounded bg-muted/65 ${row.titleWidth}`}
                      />
                      <span
                        aria-hidden="true"
                        className="h-4 w-12 rounded-full bg-app-surface-soft"
                      />
                    </div>
                    <span
                      aria-hidden="true"
                      className={`h-3 max-w-full rounded bg-app-surface-soft ${row.summaryWidth}`}
                    />
                  </div>
                </div>

                {/* Middle: right-aligned 2-line tabular timing placeholder */}
                <div className="flex shrink-0 items-center gap-3 pl-5 lg:flex-col lg:items-end lg:gap-1 lg:pl-0">
                  <span
                    aria-hidden="true"
                    className={`h-3.5 rounded bg-muted/65 ${row.timeWidth}`}
                  />
                  <span
                    aria-hidden="true"
                    className="h-3 w-20 rounded bg-app-surface-soft"
                  />
                </div>

                {/* Right: compact action slots + switch outline */}
                <div className="flex shrink-0 items-center justify-end gap-1.5 pl-5 lg:pl-0">
                  <span
                    aria-hidden="true"
                    className="size-7 rounded-md bg-app-surface-soft"
                  />
                  <span
                    aria-hidden="true"
                    className="size-7 rounded-md bg-app-surface-soft"
                  />
                  <span
                    aria-hidden="true"
                    className="size-7 rounded-md bg-app-surface-soft"
                  />
                  <span
                    aria-hidden="true"
                    className="ml-1 h-5 w-9 rounded-full bg-muted/60"
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Static calm placeholder for lazy secondary tabs on `RoutinesPage`
 * (Inbound Webhooks & Look Around) with zero shimmer or pulse noise.
 */
export function RoutinesTabCalmSkeleton({
  layout,
}: {
  readonly layout: "list" | "grid";
}) {
  if (layout === "grid") {
    return (
      <div
        aria-busy="true"
        className="grid grid-cols-1 gap-3 lg:grid-cols-2"
        role="status"
      >
        {[0, 1].map((index) => (
          <div
            className="flex h-40 flex-col justify-between rounded-xl border border-border bg-card p-4 shadow-town-sm"
            key={index}
          >
            <div className="flex items-center gap-3">
              <span
                aria-hidden="true"
                className="size-9 rounded-lg bg-app-surface-soft"
              />
              <div className="flex flex-1 flex-col gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-4 w-36 rounded bg-muted/65"
                />
                <span
                  aria-hidden="true"
                  className="h-3 w-48 max-w-full rounded bg-app-surface-soft"
                />
              </div>
            </div>
            <span
              aria-hidden="true"
              className="h-9 w-full rounded-lg bg-app-surface-soft"
            />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div aria-busy="true" className="flex flex-col gap-3" role="status">
      {[0, 1].map((index) => (
        <div
          className="flex h-24 items-center justify-between gap-4 rounded-xl border border-border bg-card px-4 py-3 shadow-town-sm"
          key={index}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <span aria-hidden="true" className="h-4 w-44 rounded bg-muted/65" />
            <span
              aria-hidden="true"
              className="h-3 w-72 max-w-full rounded bg-app-surface-soft"
            />
          </div>
          <span
            aria-hidden="true"
            className="h-7 w-24 shrink-0 rounded-md bg-app-surface-soft"
          />
        </div>
      ))}
    </div>
  );
}
