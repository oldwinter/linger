import { CursorCircleSelection01Icon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useExperimentalFeature } from "@/features/labs/experimental-features-context";
import { useT } from "@/i18n/use-translation";
import { HoldButton } from "./hold-button";
import type { useAgentLayout } from "./use-agent-layout";
import { launcherMessages as m } from "./launcher.messages";
type CompareDialog = typeof import("./compare").default;

function PreviewUnavailable({ onClose }: { onClose: () => void }) {
  const t = useT();
  return (
    <div role="alert" className="p-2 text-xs text-app-danger">
      {t(m.error)}
      <Button tone="ghost" size="compact" onClick={onClose}>
        {t(m.cancel)}
      </Button>
    </div>
  );
}

export function LayoutLauncher(
  props: ReturnType<typeof useAgentLayout>["controls"],
) {
  const enabled = useExperimentalFeature("living-ui");
  if (!enabled) return null;
  return <LayoutLauncherActive {...props} />;
}

function LayoutLauncherActive({
  rows,
  preference,
  original,
  setOriginal,
}: ReturnType<typeof useAgentLayout>["controls"]) {
  const t = useT();
  const [Compare, setCompare] =
    useState<React.LazyExoticComponent<CompareDialog>>();
  function open() {
    setCompare(
      lazy<CompareDialog>(() =>
        import("./compare").catch(() => ({ default: PreviewUnavailable })),
      ),
    );
  }
  const { choice, expired } = preference;
  const label = choice
    ? t(expired ? m.expired : choice.expiresAt ? m.trial : m.active, {
        variant: choice.variant,
      })
    : t(m.open);
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-1 px-1"
      data-agent-layout={expired || original ? undefined : choice?.variant}
    >
      <Button
        aria-haspopup="dialog"
        size="compact"
        tone="ghost"
        onClick={open}
        title={t(m.title)}
      >
        <Icon icon={CursorCircleSelection01Icon} size={15} />
        {label}
      </Button>
      {choice && !expired ? (
        <HoldButton held={original} onChange={setOriginal}>
          {t(m.original)}
        </HoldButton>
      ) : null}
      {Compare ? (
        <Suspense fallback={<Spinner size={16} />}>
          <Compare
            rows={rows}
            preference={preference}
            onClose={() => setCompare(undefined)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
