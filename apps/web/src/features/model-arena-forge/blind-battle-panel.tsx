import {
  ArrowDown01Icon,
  BalanceScaleIcon,
  ChampionIcon,
  PlayIcon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage as formatErrorMessage } from "@linger/service-kit";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { ModelArenaForgeClient } from "./api";
import { formatArenaForgeError } from "./formatters";
import { modelArenaForgeStrings as m } from "./model-arena-forge.messages";
import {
  useScoreboardQuery,
  useStartBattleMutation,
  useVoteBattleMutation,
} from "./queries";
import type { BattleCategory, BattleVote, BlindBattleState } from "./types";

export interface BlindBattlePanelProps {
  readonly client: ModelArenaForgeClient;
  readonly availableModels: readonly string[];
}

const BATTLE_CATEGORIES: readonly BattleCategory[] = [
  "coding",
  "writing",
  "reasoning",
  "general",
];

function formatDelta(delta: number | undefined): string {
  if (delta === undefined || delta === 0) return "0";
  return delta > 0 ? `+${String(delta)}` : String(delta);
}

export function BlindBattlePanel({
  client,
  availableModels,
}: BlindBattlePanelProps) {
  const t = useT();
  const promptId = useId();
  const categoryId = useId();
  const model1Id = useId();
  const model2Id = useId();

  const models = availableModels;

  const [prompt, setPrompt] = useState("");
  const [category, setCategory] = useState<BattleCategory>("coding");
  const [firstModel, setFirstModel] = useState(models[0] ?? "");
  const [secondModel, setSecondModel] = useState(models[1] ?? "");
  const [boardCategory, setBoardCategory] = useState<
    BattleCategory | "overall"
  >("overall");
  const [activeBattle, setActiveBattle] = useState<BlindBattleState | null>(
    null,
  );
  const [pendingVote, setPendingVote] = useState<BattleVote | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const effectiveFirstModel = models.includes(firstModel)
    ? firstModel
    : (models[0] ?? "");
  const effectiveSecondModel = models.includes(secondModel)
    ? secondModel
    : (models.find((modelId) => modelId !== effectiveFirstModel) ?? "");

  const startBattleMutation = useStartBattleMutation(client);
  const voteBattleMutation = useVoteBattleMutation(client);
  const scoreboardQuery = useScoreboardQuery(client, boardCategory);
  const scoreboardRatings = Array.isArray(scoreboardQuery.data?.ratings)
    ? scoreboardQuery.data.ratings
    : [];
  const scoreboardHeadToHead = Array.isArray(scoreboardQuery.data?.headToHead)
    ? scoreboardQuery.data.headToHead
    : [];

  function categoryLabel(cat: BattleCategory | "overall"): string {
    switch (cat) {
      case "overall":
        return t(m.battleCategoryOverall);
      case "coding":
        return t(m.battleCategoryCoding);
      case "writing":
        return t(m.battleCategoryWriting);
      case "reasoning":
        return t(m.battleCategoryReasoning);
      case "general":
        return t(m.battleCategoryGeneral);
      default:
        return String(cat ?? "");
    }
  }

  async function handleStartBattle() {
    if (
      prompt.trim().length === 0 ||
      models.length < 2 ||
      !effectiveFirstModel ||
      !effectiveSecondModel ||
      effectiveFirstModel === effectiveSecondModel
    ) {
      return;
    }
    setErrorMessage(null);
    try {
      const pending = await startBattleMutation.mutateAsync({
        prompt: prompt.trim(),
        category,
        modelIds: [effectiveFirstModel, effectiveSecondModel],
      });
      setActiveBattle(pending);
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.battleStartErrorFallback), t),
      );
    }
  }

  async function handleVote(vote: BattleVote) {
    if (!activeBattle || activeBattle.status !== "awaiting_vote") return;
    setErrorMessage(null);
    setPendingVote(vote);
    try {
      const revealed = await voteBattleMutation.mutateAsync({
        battleId: activeBattle.battleId,
        vote,
      });
      setActiveBattle(revealed);
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.battleVoteErrorFallback), t),
      );
    } finally {
      setPendingVote(null);
    }
  }

  const canStart =
    prompt.trim().length > 0 &&
    models.length >= 2 &&
    Boolean(effectiveFirstModel) &&
    Boolean(effectiveSecondModel) &&
    effectiveFirstModel !== effectiveSecondModel &&
    !startBattleMutation.isPending;

  return (
    <div className="space-y-5" data-arena-panel="blind-battle">
      <section className="rounded-xl border border-border bg-app-surface p-4 shadow-outline">
        <h2 className="flex items-center gap-2 text-base font-semibold text-app-ink">
          <Icon icon={BalanceScaleIcon} size={16} />
          <span>{t(m.battleHeading)}</span>
        </h2>
        <p className="mt-1 text-xs text-app-muted">{t(m.battleSubtitle)}</p>

        <div className="mt-4 space-y-3">
          <div>
            <label
              className="mb-1.5 block text-xs font-medium text-app-ink"
              htmlFor={promptId}
            >
              {t(m.battlePromptLabel)}
            </label>
            <textarea
              className="min-h-20 w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id={promptId}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t(m.battlePromptPlaceholder)}
              value={prompt}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="min-w-0">
              <label
                className="mb-1 block text-xs font-medium text-app-muted"
                htmlFor={categoryId}
              >
                {t(m.battleCategoryLabel)}
              </label>
              <div className="relative flex w-full min-w-0 items-center">
                <select
                  className="w-full max-w-full min-w-0 appearance-none rounded-md border border-border bg-card py-1.5 pl-2.5 pr-7 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={categoryId}
                  onChange={(event) =>
                    setCategory(event.target.value as BattleCategory)
                  }
                  value={category}
                >
                  {BATTLE_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {categoryLabel(cat)}
                    </option>
                  ))}
                </select>
                <Icon
                  className="pointer-events-none absolute right-2 shrink-0 text-muted-foreground"
                  icon={ArrowDown01Icon}
                  size={12}
                />
              </div>
            </div>

            <div className="min-w-0">
              <label
                className="mb-1 block text-xs font-medium text-app-muted"
                htmlFor={model1Id}
              >
                {t(m.battleModelFirstLabel)}
              </label>
              <div className="relative flex w-full min-w-0 items-center">
                <select
                  className="w-full max-w-full min-w-0 appearance-none rounded-md border border-border bg-card py-1.5 pl-2.5 pr-7 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  disabled={models.length === 0}
                  id={model1Id}
                  onChange={(event) => setFirstModel(event.target.value)}
                  value={effectiveFirstModel}
                >
                  {models.length === 0 ? (
                    <option value="">{t(m.noLocalModelsOption)}</option>
                  ) : (
                    models.map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))
                  )}
                </select>
                <Icon
                  className="pointer-events-none absolute right-2 shrink-0 text-muted-foreground"
                  icon={ArrowDown01Icon}
                  size={12}
                />
              </div>
            </div>

            <div className="min-w-0">
              <label
                className="mb-1 block text-xs font-medium text-app-muted"
                htmlFor={model2Id}
              >
                {t(m.battleModelSecondLabel)}
              </label>
              <div className="relative flex w-full min-w-0 items-center">
                <select
                  className="w-full max-w-full min-w-0 appearance-none rounded-md border border-border bg-card py-1.5 pl-2.5 pr-7 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  disabled={models.length === 0}
                  id={model2Id}
                  onChange={(event) => setSecondModel(event.target.value)}
                  value={effectiveSecondModel}
                >
                  {models.length === 0 ? (
                    <option value="">{t(m.noLocalModelsOption)}</option>
                  ) : (
                    models.map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))
                  )}
                </select>
                <Icon
                  className="pointer-events-none absolute right-2 shrink-0 text-muted-foreground"
                  icon={ArrowDown01Icon}
                  size={12}
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {models.length < 2 ? (
              <span className="text-xs text-app-warning">
                {t(m.battleMinModelsHint)}
              </span>
            ) : effectiveFirstModel === effectiveSecondModel ? (
              <span className="text-xs text-app-warning">
                {t(m.battleSameModelsHint)}
              </span>
            ) : null}
            <Button
              disabled={!canStart}
              loading={startBattleMutation.isPending}
              onClick={() => void handleStartBattle()}
              tone="primary"
            >
              {startBattleMutation.isPending ? null : (
                <Icon icon={PlayIcon} size={14} />
              )}
              <span>
                {startBattleMutation.isPending
                  ? t(m.battleLaunching)
                  : t(m.battleStart)}
              </span>
            </Button>
          </div>
        </div>
      </section>

      {errorMessage ? (
        <FormFeedback tone="danger">{errorMessage}</FormFeedback>
      ) : null}

      {activeBattle ? (
        <section
          className="rounded-xl border border-border bg-app-surface p-4 shadow-outline"
          data-battle-status={activeBattle.status}
        >
          <div className="grid gap-3 md:grid-cols-2">
            {(["slotA", "slotB"] as const).map((slotKey) => {
              const slot = activeBattle[slotKey];
              const isRevealed = activeBattle.status === "revealed";
              const revealedModelId = isRevealed
                ? activeBattle[slotKey].modelId
                : null;
              const isWinner =
                isRevealed &&
                ((slotKey === "slotA" && activeBattle.vote === "a_better") ||
                  (slotKey === "slotB" && activeBattle.vote === "b_better"));
              const delta =
                isRevealed && revealedModelId
                  ? activeBattle.eloDeltas[revealedModelId]
                  : undefined;

              return (
                <article
                  className={cn(
                    "min-w-0 rounded-xl border bg-card p-4 transition-all duration-200 motion-reduce:transition-none",
                    isWinner
                      ? "border-app-accent-border ring-1 ring-app-accent-border"
                      : "border-border",
                  )}
                  data-battle-slot={slotKey}
                  key={slotKey}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Icon
                        className="shrink-0"
                        icon={isRevealed ? ViewIcon : ViewOffIcon}
                        size={14}
                      />
                      <span className="text-sm font-semibold text-app-ink">
                        {slotKey === "slotA"
                          ? t(m.battleSlotA)
                          : t(m.battleSlotB)}
                      </span>
                      {isRevealed && revealedModelId ? (
                        <StatusPill tone={isWinner ? "success" : "info"}>
                          {revealedModelId} ({formatDelta(delta)})
                        </StatusPill>
                      ) : (
                        <StatusPill tone="neutral">
                          {t(m.battleHiddenBadge)}
                        </StatusPill>
                      )}
                      {isWinner ? (
                        <StatusPill tone="success">
                          {t(m.battleWinnerBadge)}
                        </StatusPill>
                      ) : null}
                    </div>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {t(m.battleLatencyLabel, { ms: slot.latencyMs })}
                    </span>
                  </div>
                  <p className="mt-3 whitespace-pre-wrap break-words text-sm leading-6 text-foreground">
                    {slot.content}
                  </p>
                </article>
              );
            })}
          </div>

          {activeBattle.status === "awaiting_vote" ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <span className="text-xs font-medium text-app-muted">
                {t(m.battleVotePrompt)}
              </span>
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={voteBattleMutation.isPending}
                  loading={pendingVote === "a_better"}
                  onClick={() => void handleVote("a_better")}
                  tone="primary"
                >
                  {t(m.battleVoteA)}
                </Button>
                <Button
                  disabled={voteBattleMutation.isPending}
                  loading={pendingVote === "b_better"}
                  onClick={() => void handleVote("b_better")}
                  tone="primary"
                >
                  {t(m.battleVoteB)}
                </Button>
                <Button
                  disabled={voteBattleMutation.isPending}
                  loading={pendingVote === "tie"}
                  onClick={() => void handleVote("tie")}
                  tone="secondary"
                >
                  {t(m.battleVoteTie)}
                </Button>
                <Button
                  disabled={voteBattleMutation.isPending}
                  loading={pendingVote === "both_bad"}
                  onClick={() => void handleVote("both_bad")}
                  tone="danger"
                >
                  {t(m.battleVoteBothBad)}
                </Button>
              </div>
            </div>
          ) : activeBattle.winnerModelId ? (
            <div className="mt-4">
              <FormFeedback tone="success">
                {t(m.battleExportedHint)}
              </FormFeedback>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="rounded-xl border border-border bg-app-surface p-4 shadow-outline">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-app-ink">
            <Icon icon={ChampionIcon} size={16} />
            <span>{t(m.battleLeaderboardHeading)}</span>
          </h3>
          <div className="flex flex-wrap gap-1">
            {(["overall", ...BATTLE_CATEGORIES] as const).map((cat) => (
              <Button
                aria-pressed={boardCategory === cat}
                key={cat}
                onClick={() => setBoardCategory(cat)}
                size="compact"
                tone={boardCategory === cat ? "subtle" : "ghost"}
              >
                {categoryLabel(cat)}
              </Button>
            ))}
          </div>
        </div>

        {scoreboardQuery.isLoading ? (
          <div className="mt-4 flex items-center justify-center py-4">
            <Spinner size={18} />
          </div>
        ) : scoreboardQuery.isError ? (
          <div className="mt-3 space-y-2" data-scoreboard-error="true">
            <FormFeedback tone="danger">
              {formatErrorMessage(scoreboardQuery.error) ||
                t(m.battleScoreboardLoadError)}
            </FormFeedback>
            <Button
              onClick={() => void scoreboardQuery.refetch()}
              size="compact"
              tone="secondary"
            >
              {t(m.retryAction)}
            </Button>
          </div>
        ) : scoreboardRatings.length > 0 ? (
          <div className="mt-3">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[380px] text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-app-muted">
                    <th className="whitespace-nowrap py-2 pr-3 font-medium">
                      {t(m.battleColRank)}
                    </th>
                    <th className="whitespace-nowrap py-2 pr-3 font-medium">
                      {t(m.battleColModel)}
                    </th>
                    <th className="whitespace-nowrap py-2 pr-3 text-right font-medium">
                      {t(m.battleColElo)}
                    </th>
                    <th className="whitespace-nowrap py-2 pr-3 text-right font-medium">
                      {t(m.battleColWinRate)}
                    </th>
                    <th className="whitespace-nowrap py-2 text-right font-medium">
                      {t(m.battleColRecord)}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {scoreboardRatings.map((row, index) => (
                    <tr
                      className="border-b border-border/60 last:border-b-0"
                      key={row.modelId}
                    >
                      <td className="whitespace-nowrap py-2 pr-3 font-semibold tabular-nums text-app-ink">
                        #{String(index + 1)}
                      </td>
                      <td
                        className="max-w-[9.5rem] truncate py-2 pr-3 font-medium text-foreground sm:max-w-[16rem]"
                        title={row.modelId}
                      >
                        {row.modelId}
                      </td>
                      <td className="whitespace-nowrap py-2 pr-3 text-right font-semibold tabular-nums text-app-ink">
                        {row.rating}
                      </td>
                      <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums text-foreground">
                        {Math.round(row.winRate * 100)}%
                      </td>
                      <td className="whitespace-nowrap py-2 text-right tabular-nums text-muted-foreground">
                        {row.wins} / {row.losses} / {row.ties} / {row.bothBad}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {scoreboardHeadToHead.length > 0 ? (
              <div className="mt-4 border-t border-border pt-3">
                <h4 className="text-xs font-medium text-app-muted">
                  {t(m.battleHeadToHeadHeading)}
                </h4>
                <div className="mt-2 flex flex-wrap gap-2">
                  {scoreboardHeadToHead.map((pair) => (
                    <div
                      className="max-w-full break-words rounded-lg border border-border bg-card px-3 py-1.5 text-xs"
                      key={`${pair.modelA}:${pair.modelB}`}
                    >
                      <span className="font-medium text-foreground">
                        {pair.modelA}
                      </span>{" "}
                      <span className="tabular-nums text-app-muted">
                        {pair.modelAWins}–{pair.modelBWins}
                      </span>{" "}
                      <span className="font-medium text-foreground">
                        {pair.modelB}
                      </span>{" "}
                      <span className="text-muted-foreground">
                        ({t(m.battleTotalCount, { count: pair.totalBattles })})
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <p className="mt-3 text-xs text-muted-foreground">
            {t(m.battleLeaderboardEmpty)}
          </p>
        )}
      </section>
    </div>
  );
}
