import { lazy, Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { localModelsQueryOptions } from "../../local-models/local-models-queries";
import {
  formatGigabytes,
  modelEntries,
} from "@/features/local-models/local-models-rules";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { modeMessages as m } from "./mode.messages";

const ModelsPage = lazy(async () => ({
  default: (await import("@/features/local-models/local-models-page"))
    .ModelsPage,
}));

export function ModelSetup({
  tenantId,
  computerId,
  computer,
  embedded = false,
}: {
  tenantId: string;
  computerId: string;
  computer: string;
  embedded?: boolean;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const library = useQuery(
    localModelsQueryOptions(client, tenantId, computerId),
  );
  const candidate = library.data?.available
    ? modelEntries(library.data).find((entry) => entry.status === "available")
        ?.model
    : undefined;
  const [tab, setTab] = useState<"local" | "byok">();
  return (
    <section
      className={
        embedded
          ? "space-y-2 text-xs"
          : "mb-3 space-y-2 rounded-xl border border-border bg-card p-3 text-xs"
      }
    >
      <p className="font-medium">{t(m.noModel, { computer })}</p>
      <p className="text-app-muted">
        {candidate && candidate.download_bytes > 0 && candidate.memory_bytes > 0
          ? t(m.size, {
              model: candidate.name,
              download: formatGigabytes(candidate.download_bytes, t),
              memory: formatGigabytes(candidate.memory_bytes, t),
            })
          : t(m.unknownSize)}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button tone="primary" size="compact" onClick={() => setTab("local")}>
          {t(m.setup)}
        </Button>
        <Button tone="secondary" size="compact" onClick={() => setTab("byok")}>
          {t(m.connect)}
        </Button>
      </div>
      {tab && (
        <ModalDialog
          onClose={() => setTab(undefined)}
          size="lg"
          title={t(tab === "local" ? m.setup : m.connect)}
        >
          <div className="workspace-scrollbar max-h-[70dvh] overflow-y-auto px-5">
            <Suspense fallback={null}>
              <ModelsPage initialComputer={computerId} initialTab={tab} />
            </Suspense>
          </div>
        </ModalDialog>
      )}
    </section>
  );
}
