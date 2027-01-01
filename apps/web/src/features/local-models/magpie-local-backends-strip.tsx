import { appNames } from "@/features/local-computer/computer-readiness";
import { formatTokenCapacity } from "@/features/system-monitor/system-monitor-format";
import { useT } from "@/i18n/use-translation";

import {
  normalizeGatewayModels,
  type LocalGatewayModel,
} from "./local-gateway-queries";
import { magpieGatewayMessages as m } from "./magpie-gateway.messages";

export function runtimeLabel(runtime: string): string {
  if (typeof runtime !== "string") return "";
  return Object.hasOwn(appNames, runtime)
    ? appNames[runtime as keyof typeof appNames]
    : runtime;
}

function isLocalBackendGatewayModel(model: LocalGatewayModel): boolean {
  const owner =
    typeof model.owned_by === "string"
      ? model.owned_by.trim().toLowerCase()
      : "";
  const idLower =
    typeof model.id === "string" ? model.id.trim().toLowerCase() : "";
  return (
    owner === "ollama" ||
    owner === "lmstudio" ||
    owner === "lm-studio" ||
    owner === "omlx" ||
    owner === "llamacpp" ||
    owner === "llama.cpp" ||
    idLower.startsWith("ollama/") ||
    idLower.startsWith("lmstudio/") ||
    idLower.startsWith("omlx/")
  );
}

export function MagpieLocalBackendsStrip({
  models,
}: {
  readonly models?: readonly LocalGatewayModel[];
}) {
  const t = useT();
  const localBackendModels = normalizeGatewayModels(models).filter(
    isLocalBackendGatewayModel,
  );
  if (localBackendModels.length === 0) return null;

  return (
    <div data-magpie-local-backends="">
      <h3 className="mb-2 text-[11px] font-medium text-muted-foreground">
        {t(m.localBackendsHeading)}
      </h3>
      <div className="divide-y divide-border/45 overflow-hidden rounded-xl border border-border/55 bg-card/60">
        {localBackendModels.slice(0, 8).map((model) => {
          const ownedBy =
            typeof model.owned_by === "string" ? model.owned_by.trim() : "";
          const backendTag = ownedBy || model.id.split("/")[0] || "local";
          const displayName =
            typeof model.display_name === "string" &&
            model.display_name.trim().length > 0
              ? model.display_name.trim()
              : model.id;
          return (
            <div
              className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs tabular-nums"
              key={model.id}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-mono text-foreground">
                  {displayName}
                </span>
                <span className="town-badge town-badge-neutral shrink-0">
                  {backendTag}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-muted-foreground">
                {model.context_window && model.context_window > 0 ? (
                  <span>
                    {t(m.localBackendModelContext, {
                      ctx: formatTokenCapacity(model.context_window),
                    })}
                  </span>
                ) : null}
                {model.reasoning ? (
                  <span className="town-badge town-badge-neutral">
                    {t(m.localBackendReasoning)}
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
