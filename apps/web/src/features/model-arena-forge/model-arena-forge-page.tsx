import {
  AiBrain01Icon,
  AiChipIcon,
  BalanceScaleIcon,
  JudgeIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { useT } from "@/i18n/use-translation";

import { createModelArenaForgeClient, type ModelArenaForgeClient } from "./api";
import { BlindBattlePanel } from "./blind-battle-panel";
import { CyberDebatePanel } from "./cyber-debate-panel";
import { LoraForgePanel } from "./lora-forge-panel";
import { modelArenaForgeStrings as m } from "./model-arena-forge.messages";
import { SelfRefineQueuePanel } from "./self-refine-queue-panel";

export type ModelArenaForgeTab =
  | "cyber_debate"
  | "blind_battle"
  | "self_refine"
  | "lora_forge";

export interface ModelArenaForgePageProps {
  /** Optional API client override for tests or embedded hosts. */
  readonly client?: ModelArenaForgeClient;
  /** Local model IDs available on the active Computer. */
  readonly availableModels?: readonly string[];
  /** Optional initial active tab. */
  readonly initialTab?: ModelArenaForgeTab;
}

const DEFAULT_LOCAL_MODELS: readonly string[] = [
  "qwen3-8b-local",
  "gemma3-12b-local",
  "llama3.3-8b-local",
];

/**
 * Lazy-loadable surface combining Feature #9 (Cyber Debate, Blind Battle,
 * Nightly Self-Refine) and Feature #10 (Personal LoRA Forge & Sandbox).
 */
export function ModelArenaForgePage({
  client,
  availableModels = DEFAULT_LOCAL_MODELS,
  initialTab = "cyber_debate",
}: ModelArenaForgePageProps = {}) {
  const t = useT();
  const [activeTab, setActiveTab] = useState<ModelArenaForgeTab>(initialTab);
  const resolvedClient = useMemo(
    () => client ?? createModelArenaForgeClient(),
    [client],
  );

  const tabs: readonly SegmentedTab<ModelArenaForgeTab>[] = [
    {
      id: "cyber_debate",
      label: (
        <>
          <Icon icon={JudgeIcon} size={14} />
          <span>{t(m.tabCyberDebate)}</span>
        </>
      ),
    },
    {
      id: "blind_battle",
      label: (
        <>
          <Icon icon={BalanceScaleIcon} size={14} />
          <span>{t(m.tabBlindBattle)}</span>
        </>
      ),
    },
    {
      id: "self_refine",
      label: (
        <>
          <Icon icon={SparklesIcon} size={14} />
          <span>{t(m.tabSelfRefine)}</span>
        </>
      ),
    },
    {
      id: "lora_forge",
      label: (
        <>
          <Icon icon={AiChipIcon} size={14} />
          <span>{t(m.tabLoraForge)}</span>
        </>
      ),
    },
  ];

  const defaultModelId = availableModels[0] ?? "qwen3-8b-local";

  return (
    <main className="mx-auto w-full max-w-5xl space-y-5 px-4 py-6">
      <header className="space-y-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold text-app-ink">
            <Icon icon={AiBrain01Icon} size={20} />
            <span>{t(m.pageTitle)}</span>
          </h1>
          <p className="mt-1 text-xs text-app-muted">{t(m.pageSubtitle)}</p>
        </div>

        <SegmentedTabs
          items={tabs}
          label={t(m.tabsLabel)}
          onChange={setActiveTab}
          value={activeTab}
        />
      </header>

      <div role="tabpanel">
        {activeTab === "cyber_debate" ? (
          <CyberDebatePanel
            availableModels={availableModels}
            client={resolvedClient}
          />
        ) : activeTab === "blind_battle" ? (
          <BlindBattlePanel
            availableModels={availableModels}
            client={resolvedClient}
          />
        ) : activeTab === "self_refine" ? (
          <SelfRefineQueuePanel
            client={resolvedClient}
            defaultModelId={defaultModelId}
          />
        ) : (
          <LoraForgePanel
            availableModels={availableModels}
            client={resolvedClient}
          />
        )}
      </div>
    </main>
  );
}

export default ModelArenaForgePage;
