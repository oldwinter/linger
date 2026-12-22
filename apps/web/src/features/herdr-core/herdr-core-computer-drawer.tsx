import { useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isInsideXterm } from "@/lib/modal-presence";

import type { HerdrCoreClient } from "./api";
import { EXPANDED_TERMINAL_MODAL_CLASS } from "./fullscreen-portal-context";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";

export interface HerdrCoreComputerDialogProps {
  readonly computerId: string;
  readonly computerName: string;
  readonly isDesktopLocalComputer: boolean;
  readonly initialAddress?: string;
  readonly tenantId?: string;
  readonly client?: HerdrCoreClient;
  readonly teamHubApi?: TeamHubApi;
  readonly onClose: () => void;
}

/**
 * Lazy-loaded modal workbench launched from Settings › Computers and
 * Settings › System so opening those pages never loads herdr-core workbench
 * or xterm upfront. Supports expanding to a full-viewport workspace for
 * comfortable diff reviews.
 */
export function HerdrCoreComputerDialog({
  computerId,
  computerName,
  isDesktopLocalComputer,
  initialAddress,
  tenantId,
  client,
  teamHubApi,
  onClose,
}: HerdrCoreComputerDialogProps) {
  const t = useT();
  const [fullscreen, setFullscreen] = useState(false);

  return (
    <ModalDialog
      className={fullscreen ? EXPANDED_TERMINAL_MODAL_CLASS : undefined}
      description={computerName}
      footer={
        <Button data-voice-close onClick={onClose} tone="secondary">
          {t(m.closePanel)}
        </Button>
      }
      onCancel={() => {
        if (
          typeof document !== "undefined" &&
          isInsideXterm(document.activeElement)
        ) {
          return;
        }
        onClose();
      }}
      onClose={onClose}
      size={fullscreen ? undefined : "xl"}
      title={t(m.workbenchTitle)}
    >
      <div
        className={cn(
          "w-full px-5 pb-1",
          fullscreen
            ? "min-h-0 flex-1 h-full"
            : "min-h-[380px] h-[min(78vh,700px)]",
        )}
      >
        <HerdrCoreWorkbench
          className="overflow-hidden rounded-xl border border-border"
          client={client}
          computerId={computerId}
          embedded
          fullscreen={fullscreen}
          initialAddress={initialAddress}
          isDesktopLocalComputer={isDesktopLocalComputer}
          key={computerId}
          onToggleFullscreen={() => setFullscreen((prev) => !prev)}
          teamHubApi={teamHubApi}
          tenantId={tenantId}
        />
      </div>
    </ModalDialog>
  );
}
