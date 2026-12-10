import {
  ArrowDown01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  JudgeIcon,
  Message01Icon,
  PlayIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { ModelArenaForgeClient } from "./api";
import { formatArenaForgeError } from "./formatters";
import { modelArenaForgeStrings as m } from "./model-arena-forge.messages";
import { useRunCyberDebateMutation } from "./queries";
import type {
  BuiltInPersonaPresetId,
  CyberDebateResultView,
  DebatePersonaConfig,
} from "./types";

interface DefaultPersonaSeed {
  readonly id: BuiltInPersonaPresetId;
  readonly name: string;
  readonly roleLabel: string;
  readonly systemPrompt: string;
}

const DEFAULT_PERSONA_SEEDS: readonly DefaultPersonaSeed[] = [
  {
    id: "sharp_pm",
    name: "Sharp PM",
    roleLabel: "Product Manager",
    systemPrompt:
      "Challenge vague goals, press for measurable user value, and cut scope creep.",
  },
  {
    id: "paranoid_security",
    name: "Paranoid Security",
    roleLabel: "Security Engineer",
    systemPrompt:
      "Scrutinize threat models, data privacy, credential isolation, and abuse cases.",
  },
  {
    id: "pragmatic_architect",
    name: "Pragmatic Architect",
    roleLabel: "Systems Architect",
    systemPrompt:
      "Favor simple interfaces, clear boundaries, deterministic recovery, and low latency.",
  },
  {
    id: "cost_controller",
    name: "Cost Controller",
    roleLabel: "Resource Analyst",
    systemPrompt:
      "Audit memory footprint, battery/thermal overhead, and engineering ROI.",
  },
];

export interface CyberDebatePanelProps {
  readonly client: ModelArenaForgeClient;
  readonly availableModels: readonly string[];
}

function createInitialPersonas(
  models: readonly string[],
): readonly DebatePersonaConfig[] {
  const fallbackModel = models[0] ?? "";
  return DEFAULT_PERSONA_SEEDS.map((seed, index) => ({
    id: seed.id,
    presetId: seed.id,
    name: seed.name,
    roleLabel: seed.roleLabel,
    systemPrompt: seed.systemPrompt,
    modelId:
      models.length > 0 ? (models[index % models.length] ?? fallbackModel) : "",
    isBuiltIn: true,
  }));
}

export function CyberDebatePanel({
  client,
  availableModels,
}: CyberDebatePanelProps) {
  const t = useT();
  const topicId = useId();
  const contextId = useId();
  const moderatorId = useId();
  const customNameId = useId();
  const customRoleId = useId();
  const customPromptId = useId();

  const models = availableModels;

  const [topic, setTopic] = useState("");
  const [context, setContext] = useState("");
  const [rounds, setRounds] = useState(2);
  const [moderatorModelId, setModeratorModelId] = useState(models[0] ?? "");
  const [personas, setPersonas] = useState<readonly DebatePersonaConfig[]>(() =>
    createInitialPersonas(models),
  );
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([
    "sharp_pm",
    "paranoid_security",
    "pragmatic_architect",
  ]);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customName, setCustomName] = useState("");
  const [customRole, setCustomRole] = useState("");
  const [customPrompt, setCustomPrompt] = useState("");
  const [result, setResult] = useState<CyberDebateResultView | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const debateMutation = useRunCyberDebateMutation(client);

  const effectiveModeratorModelId = models.includes(moderatorModelId)
    ? moderatorModelId
    : (models[0] ?? "");

  const resolvedPersonas = personas.map((persona, index) => ({
    ...persona,
    modelId: models.includes(persona.modelId)
      ? persona.modelId
      : models.length > 0
        ? (models[index % models.length] ?? "")
        : "",
  }));

  const activePersonas = resolvedPersonas.filter((persona) =>
    selectedIds.includes(persona.id),
  );

  function togglePersona(personaId: string) {
    setSelectedIds((prev) =>
      prev.includes(personaId)
        ? prev.filter((id) => id !== personaId)
        : [...prev, personaId],
    );
  }

  function updatePersonaModel(personaId: string, modelId: string) {
    setPersonas((prev) =>
      prev.map((persona) =>
        persona.id === personaId ? { ...persona, modelId } : persona,
      ),
    );
  }

  function handleAddCustomPersona() {
    const trimmedName = customName.trim();
    const trimmedRole = customRole.trim();
    const trimmedPrompt = customPrompt.trim();
    if (!trimmedName || !trimmedRole || !trimmedPrompt) return;

    const id = `custom_${trimmedName.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "_")}_${String(personas.length + 1)}`;
    const nextPersona: DebatePersonaConfig = {
      id,
      name: trimmedName,
      roleLabel: trimmedRole,
      systemPrompt: trimmedPrompt,
      modelId: models[0] ?? "",
      isBuiltIn: false,
    };
    setPersonas((prev) => [...prev, nextPersona]);
    setSelectedIds((prev) => [...prev, id]);
    setCustomName("");
    setCustomRole("");
    setCustomPrompt("");
    setShowCustomForm(false);
  }

  async function handleStartDebate() {
    if (
      topic.trim().length === 0 ||
      activePersonas.length < 2 ||
      !effectiveModeratorModelId ||
      activePersonas.some((persona) => !persona.modelId)
    ) {
      return;
    }
    setErrorMessage(null);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const debateResult = await debateMutation.mutateAsync({
        input: {
          topic: topic.trim(),
          ...(context.trim() ? { context: context.trim() } : {}),
          personas: activePersonas,
          rounds,
          moderatorModelId: effectiveModeratorModelId,
        },
        signal: controller.signal,
      });
      setResult(debateResult);
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.debateErrorFallback), t),
      );
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }

  function handleCancelDebate() {
    abortRef.current?.abort(new Error(t(m.debateCancelled)));
  }

  function displayPersonaName(persona: DebatePersonaConfig): string {
    switch (persona.presetId) {
      case "sharp_pm":
        return t(m.personaSharpPmName);
      case "paranoid_security":
        return t(m.personaParanoidSecurityName);
      case "pragmatic_architect":
        return t(m.personaPragmaticArchitectName);
      case "cost_controller":
        return t(m.personaCostControllerName);
      default:
        return persona.name;
    }
  }

  function resolvePersonaDisplayName(personaId: string): string {
    switch (personaId) {
      case "sharp_pm":
        return t(m.personaSharpPmName);
      case "paranoid_security":
        return t(m.personaParanoidSecurityName);
      case "pragmatic_architect":
        return t(m.personaPragmaticArchitectName);
      case "cost_controller":
        return t(m.personaCostControllerName);
      default: {
        const configured = resolvedPersonas.find(
          (persona) => persona.id === personaId,
        );
        if (configured) {
          return displayPersonaName(configured);
        }
        for (const round of result?.rounds ?? []) {
          const turn = round.turns.find(
            (entry) => entry.personaId === personaId,
          );
          if (turn?.personaName) {
            return turn.personaName;
          }
        }
        return personaId;
      }
    }
  }

  function displayPersonaRole(persona: DebatePersonaConfig): string {
    switch (persona.presetId) {
      case "sharp_pm":
        return t(m.personaSharpPmRole);
      case "paranoid_security":
        return t(m.personaParanoidSecurityRole);
      case "pragmatic_architect":
        return t(m.personaPragmaticArchitectRole);
      case "cost_controller":
        return t(m.personaCostControllerRole);
      default:
        return persona.roleLabel;
    }
  }

  const canStart =
    topic.trim().length > 0 &&
    activePersonas.length >= 2 &&
    models.length > 0 &&
    Boolean(effectiveModeratorModelId) &&
    activePersonas.every((persona) => Boolean(persona.modelId)) &&
    !debateMutation.isPending;

  return (
    <div className="space-y-5" data-arena-panel="cyber-debate">
      <section className="rounded-xl border border-border bg-app-surface p-4 shadow-outline">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-app-ink">
              <Icon icon={JudgeIcon} size={16} />
              <span>{t(m.debateHeading)}</span>
            </h2>
            <p className="mt-1 text-xs text-app-muted">{t(m.debateSubtitle)}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-app-muted">
              {t(m.debateRoundsLabel)}
            </span>
            <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-card p-0.5">
              <Button
                aria-label={t(m.debateDecreaseRounds)}
                disabled={rounds <= 1 || debateMutation.isPending}
                onClick={() => setRounds((value) => Math.max(1, value - 1))}
                size="compact"
                tone="ghost"
              >
                -
              </Button>
              <span
                className="min-w-16 text-center text-xs font-medium tabular-nums text-foreground"
                data-debate-rounds={rounds}
              >
                {t(m.debateRoundsValue, { count: rounds })}
              </span>
              <Button
                aria-label={t(m.debateIncreaseRounds)}
                disabled={rounds >= 6 || debateMutation.isPending}
                onClick={() => setRounds((value) => Math.min(6, value + 1))}
                size="compact"
                tone="ghost"
              >
                +
              </Button>
            </div>
          </div>
        </div>

        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <div>
            <label
              className="mb-1.5 block text-xs font-medium text-app-ink"
              htmlFor={topicId}
            >
              {t(m.debateTopicLabel)}
            </label>
            <textarea
              className="min-h-20 w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id={topicId}
              onChange={(event) => setTopic(event.target.value)}
              placeholder={t(m.debateTopicPlaceholder)}
              value={topic}
            />
          </div>
          <div>
            <label
              className="mb-1.5 block text-xs font-medium text-app-ink"
              htmlFor={contextId}
            >
              {t(m.debateContextLabel)}
            </label>
            <textarea
              className="min-h-20 w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id={contextId}
              onChange={(event) => setContext(event.target.value)}
              placeholder={t(m.debateContextPlaceholder)}
              value={context}
            />
          </div>
        </div>

        <div className="mt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-app-ink">
              {t(m.debatePersonasHeading)}
            </span>
            <Button
              aria-expanded={showCustomForm}
              onClick={() => setShowCustomForm((open) => !open)}
              size="compact"
              tone="ghost"
            >
              {t(m.debateCustomPersonaToggle)}
            </Button>
          </div>

          <div className="mt-2 flex flex-wrap gap-2">
            {resolvedPersonas.map((persona) => {
              const selected = selectedIds.includes(persona.id);
              const personaName = displayPersonaName(persona);
              const personaRole = displayPersonaRole(persona);
              return (
                <div
                  className={cn(
                    "flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border py-1 pl-1 pr-1.5 transition-colors",
                    selected
                      ? "border-app-accent-border bg-app-accent-surface"
                      : "border-border bg-card",
                  )}
                  key={persona.id}
                >
                  <button
                    aria-pressed={selected}
                    className={cn(
                      "inline-flex min-h-9 min-w-0 cursor-pointer items-center rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors hover:bg-app-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none md:min-h-8",
                      selected ? "text-app-accent-text" : "text-app-muted",
                    )}
                    data-persona-chip={persona.id}
                    onClick={() => togglePersona(persona.id)}
                    type="button"
                  >
                    <span className="min-w-0">
                      {personaName}
                      <span className="ml-1 font-normal text-muted-foreground">
                        ({personaRole})
                      </span>
                    </span>
                  </button>
                  {selected ? (
                    <div className="relative inline-flex max-w-full min-w-0 items-center">
                      <select
                        aria-label={`${personaName} ${t(m.debateModelLabel)}`}
                        className="min-h-9 max-w-full min-w-0 appearance-none rounded-md border border-border bg-app-surface py-1 pl-2.5 pr-7 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 md:min-h-8"
                        disabled={models.length === 0}
                        onChange={(event) =>
                          updatePersonaModel(persona.id, event.target.value)
                        }
                        value={persona.modelId}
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
                  ) : null}
                </div>
              );
            })}
          </div>

          {showCustomForm ? (
            <div className="mt-3 grid gap-2 rounded-lg border border-border bg-app-surface-soft p-3 md:grid-cols-3">
              <div className="min-w-0">
                <label
                  className="mb-1 block text-xs font-medium text-app-ink"
                  htmlFor={customNameId}
                >
                  {t(m.debateCustomPersonaName)}
                </label>
                <input
                  className="w-full min-w-0 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={customNameId}
                  onChange={(event) => setCustomName(event.target.value)}
                  value={customName}
                />
              </div>
              <div className="min-w-0">
                <label
                  className="mb-1 block text-xs font-medium text-app-ink"
                  htmlFor={customRoleId}
                >
                  {t(m.debateCustomPersonaRole)}
                </label>
                <input
                  className="w-full min-w-0 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={customRoleId}
                  onChange={(event) => setCustomRole(event.target.value)}
                  value={customRole}
                />
              </div>
              <div className="min-w-0">
                <label
                  className="mb-1 block text-xs font-medium text-app-ink"
                  htmlFor={customPromptId}
                >
                  {t(m.debateCustomPersonaPrompt)}
                </label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    className="min-w-0 flex-1 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    id={customPromptId}
                    onChange={(event) => setCustomPrompt(event.target.value)}
                    value={customPrompt}
                  />
                  <Button
                    disabled={
                      !customName.trim() ||
                      !customRole.trim() ||
                      !customPrompt.trim()
                    }
                    onClick={handleAddCustomPersona}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.debateCustomPersonaAdd)}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <label
              className="shrink-0 text-xs font-medium text-app-muted"
              htmlFor={moderatorId}
            >
              {t(m.debateModeratorLabel)}
            </label>
            <div className="relative inline-flex max-w-full min-w-0 items-center">
              <select
                className="max-w-full min-w-0 appearance-none rounded-md border border-border bg-card py-1 pl-2.5 pr-7 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                disabled={models.length === 0}
                id={moderatorId}
                onChange={(event) => setModeratorModelId(event.target.value)}
                value={effectiveModeratorModelId}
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
          <div className="flex flex-wrap items-center gap-2">
            {activePersonas.length < 2 ? (
              <span className="text-xs text-app-warning">
                {t(m.debateMinPersonasHint)}
              </span>
            ) : null}
            {debateMutation.isPending ? (
              <Button onClick={handleCancelDebate} tone="danger">
                <Icon icon={Cancel01Icon} size={14} />
                <span>{t(m.debateCancel)}</span>
              </Button>
            ) : null}
            <Button
              disabled={!canStart}
              loading={debateMutation.isPending}
              onClick={() => void handleStartDebate()}
              tone="primary"
            >
              {debateMutation.isPending ? null : (
                <Icon icon={PlayIcon} size={14} />
              )}
              <span>
                {debateMutation.isPending
                  ? t(m.debateRunning)
                  : t(m.debateStart)}
              </span>
            </Button>
          </div>
        </div>
      </section>

      {errorMessage ? (
        <FormFeedback tone="danger">{errorMessage}</FormFeedback>
      ) : null}

      {result ? (
        <div className="space-y-4">
          {result.budgetExhausted ? (
            <FormFeedback tone="warning">
              {t(m.debateBudgetExhausted)}
            </FormFeedback>
          ) : null}

          <section
            className="rounded-xl border border-app-accent-border bg-app-surface p-4 shadow-outline"
            data-debate-synthesis="true"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-app-ink">
                <Icon icon={SparklesIcon} size={16} />
                <span>{t(m.debateSynthesisHeading)}</span>
              </h3>
              <StatusPill tone="info">{result.moderatorModelId}</StatusPill>
            </div>
            <p className="mt-2 text-sm text-foreground">
              {result.synthesis.summary}
            </p>

            <div className="mt-4 grid gap-3 md:grid-cols-3">
              <div className="min-w-0 rounded-lg border border-border bg-card p-3">
                <h4 className="flex items-center gap-1.5 text-xs font-semibold text-app-success">
                  <Icon icon={CheckmarkCircle02Icon} size={14} />
                  <span>{t(m.debateConsensusHeading)}</span>
                </h4>
                {result.synthesis.consensus.length > 0 ? (
                  <ul className="mt-2 list-disc space-y-1 break-words pl-4 text-xs text-foreground">
                    {result.synthesis.consensus.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(m.debateNoItems)}
                  </p>
                )}
              </div>

              <div className="min-w-0 rounded-lg border border-border bg-card p-3">
                <h4 className="text-xs font-semibold text-app-warning">
                  {t(m.debateDivergencesHeading)}
                </h4>
                {result.synthesis.divergences.length > 0 ? (
                  <div className="mt-2 space-y-2">
                    {result.synthesis.divergences.map((div) => (
                      <div
                        className="rounded-md bg-app-surface-soft p-2"
                        key={div.topic}
                      >
                        <div className="break-words text-xs font-medium text-app-ink">
                          {div.topic}
                        </div>
                        <ul className="mt-1 space-y-1 break-words text-xs text-muted-foreground">
                          {div.positions.map((pos) => (
                            <li key={`${div.topic}:${pos.personaId}`}>
                              <span className="font-medium text-foreground">
                                {resolvePersonaDisplayName(pos.personaId)}:
                              </span>{" "}
                              {pos.stance}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(m.debateNoItems)}
                  </p>
                )}
              </div>

              <div className="min-w-0 rounded-lg border border-border bg-card p-3">
                <h4 className="text-xs font-semibold text-app-ink">
                  {t(m.debateNextStepsHeading)}
                </h4>
                {result.synthesis.recommendedNextSteps.length > 0 ? (
                  <ol className="mt-2 list-decimal space-y-1 break-words pl-4 text-xs text-foreground">
                    {result.synthesis.recommendedNextSteps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                ) : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(m.debateNoItems)}
                  </p>
                )}
              </div>
            </div>
          </section>

          <section className="rounded-xl border border-border bg-app-surface p-4 shadow-outline">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-app-ink">
              <Icon icon={Message01Icon} size={16} />
              <span>{t(m.debateTranscriptHeading)}</span>
            </h3>
            <div className="mt-3 space-y-4">
              {result.rounds.map((round) => (
                <div className="space-y-2" key={round.roundNumber}>
                  <div className="flex items-center gap-2">
                    <StatusPill tone="neutral">
                      {t(m.debateRoundHeading, { round: round.roundNumber })}
                    </StatusPill>
                  </div>
                  <div className="grid gap-2 md:grid-cols-2">
                    {round.turns.map((turn) => (
                      <article
                        className="min-w-0 rounded-lg border border-border bg-card p-3"
                        key={turn.turnId}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <span className="text-xs font-semibold text-app-ink">
                              {turn.personaName}
                            </span>
                            <span className="ml-1.5 text-xs text-muted-foreground">
                              {turn.roleLabel}
                            </span>
                          </div>
                          <span className="break-all text-xs tabular-nums text-muted-foreground">
                            {turn.modelId} ·{" "}
                            {t(m.debateTokensMeta, {
                              tokens: turn.promptTokens + turn.completionTokens,
                              ms: turn.latencyMs,
                            })}
                          </span>
                        </div>
                        <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-5 text-foreground">
                          {turn.content}
                        </p>
                      </article>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
