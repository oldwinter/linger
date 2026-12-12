import { Skeleton } from "@/components/ui/skeleton";
import { settingsCardClassName } from "@/features/settings/settings-ui";
import { cn } from "@/lib/cn";

export function ModelsLoadingSkeleton({ label }: { readonly label: string }) {
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="mt-6 space-y-8"
      role="status"
    >
      <span className="sr-only">{label}</span>
      <div className={cn(settingsCardClassName, "overflow-hidden")}>
        {[0, 1, 2].map((index) => (
          <div className="flex items-center gap-3 px-4 py-3" key={index}>
            <Skeleton className="size-8 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-3 w-24" />
            </div>
            <Skeleton className="h-7 w-20 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  );
}
