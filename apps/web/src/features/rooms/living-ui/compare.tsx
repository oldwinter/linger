import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { HoldButton } from "./hold-button";
import { readLayoutIntent } from "./intent";
import type { AgentRow, Variant } from "./layout";
import { launcherMessages } from "./launcher.messages";
import { layoutMessages as m } from "./living-ui.messages";
import {
  trialDuration,
  useRevealHeld,
  type LayoutChoice,
  type useLayoutPreference,
} from "./preference";
import { Preview } from "./preview";
import { Suggestion } from "./suggestion";
import { TargetPicker } from "./target-picker";

interface PreviewSettings {
  variant?: Variant;
  reveal: boolean;
}

export default function Compare({
  preference,
  rows,
  onClose,
}: {
  preference: ReturnType<typeof useLayoutPreference>;
  rows: readonly AgentRow[];
  onClose: () => void;
}) {
  const { language, t } = useTranslation();
  const { choice, expired, save } = preference;
  const [stage, setStage] = useState<"select" | "compare" | "suggest">(
    choice ? "compare" : "select",
  );
  const [targets, setTargets] = useState<ReadonlySet<string>>(new Set());
  const [request, setRequest] = useState("");
  const [problem, setProblem] = useState<
    "ambiguous" | "unsupported" | "nothingToUndo"
  >();
  const [history, setHistory] = useState<PreviewSettings[]>([
    { variant: choice?.variant, reveal: choice?.reveal ?? false },
  ]);
  const { variant, reveal } = history[history.length - 1]!;
  const [original, setOriginal] = useState(false);
  const [held, setHeld] = useState(false);
  const [failed, setFailed] = useState(false);
  const alt = useRevealHeld(reveal);

  function apply(value: LayoutChoice | null) {
    if (save(value)) onClose();
    else setFailed(true);
  }
  function edit(text: string) {
    setRequest(text);
    setProblem(undefined);
  }
  function update(next: PreviewSettings) {
    if (next.variant !== variant || next.reveal !== reveal)
      setHistory([...history.slice(-20), next]);
    edit("");
    setOriginal(false);
    setStage("compare");
  }
  function undo() {
    if (history.length === 1) {
      setProblem("nothingToUndo");
      return;
    }
    setHistory(history.slice(0, -1));
    edit("");
    setOriginal(false);
    setStage("compare");
  }
  function interpret() {
    if (!request.trim()) return;
    const intent = readLayoutIntent(request);
    if (intent.kind === "undo") return undo();
    if (intent.kind !== "preview") {
      setProblem(intent.kind);
      return;
    }
    update({
      variant:
        intent.variant ?? (intent.reveal === undefined ? undefined : variant),
      reveal: intent.reveal ?? reveal,
    });
  }
  const pending = Boolean(request.trim());
  const canApply = Boolean(variant && !original && !pending);
  const selecting = stage === "select";
  const suggesting = stage === "suggest";
  const comparing = stage === "compare";
  return (
    <ModalDialog
      className="lg:ml-16!"
      size={selecting ? "md" : "lg"}
      onClose={onClose}
      title={t(suggesting ? m.draft : launcherMessages.title)}
      description={selecting ? t(m.description) : undefined}
      footer={
        <div className="flex w-full flex-wrap justify-end gap-2">
          {failed ? (
            <p className="w-full text-sm text-app-danger" role="alert">
              {t(m.failed)}
            </p>
          ) : null}
          {!suggesting && choice ? (
            <Button
              className="mr-auto"
              tone="ghost"
              data-voice-risk="confirm"
              onClick={() => apply(null)}
            >
              {t(m.restore)}
            </Button>
          ) : null}
          <Button tone="ghost" onClick={onClose}>
            {t(launcherMessages.cancel)}
          </Button>
          {selecting ? (
            <>
              <Button
                tone={pending ? "ghost" : "primary"}
                onClick={() => update({ variant, reveal })}
              >
                {t(pending ? m.manual : m.compare)}
              </Button>
              {pending ? (
                <Button tone="primary" onClick={interpret}>
                  {t(m.previewRequest)}
                </Button>
              ) : null}
            </>
          ) : suggesting ? (
            <Button onClick={() => setStage("compare")}>
              {t(m.returnCompare)}
            </Button>
          ) : (
            <>
              <Button
                data-voice-risk="confirm"
                disabled={!canApply}
                onClick={() =>
                  variant &&
                  apply({
                    variant,
                    reveal,
                    expiresAt: Date.now() + trialDuration,
                  })
                }
              >
                {t(m.tryDay)}
              </Button>
              <Button
                tone="primary"
                data-voice-risk="confirm"
                disabled={!canApply}
                onClick={() =>
                  variant && apply({ variant, reveal, expiresAt: null })
                }
              >
                {t(m.keep)}
              </Button>
            </>
          )}
        </div>
      }
    >
      <div className="px-5 pb-2">
        {selecting ? (
          <TargetPicker
            rows={rows}
            selected={targets}
            onSelect={setTargets}
            request={request}
            onRequest={edit}
            error={problem && t(m[problem])}
            onCompare={pending ? interpret : () => update({ variant, reveal })}
          />
        ) : null}
        {comparing ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <Button
                size="compact"
                tone="ghost"
                onClick={() => {
                  edit("");
                  setOriginal(false);
                  setStage("select");
                }}
              >
                {t(m.back)}
              </Button>
              <Button
                aria-pressed={original}
                size="compact"
                onClick={() => setOriginal(!original)}
              >
                {t(original ? m.returnCompare : m.viewOriginal)}
              </Button>
            </div>
            {choice?.expiresAt ? (
              <p className="text-xs text-app-muted">
                {expired
                  ? t(launcherMessages.expired, { variant: choice.variant })
                  : t(m.until, {
                      time: new Date(choice.expiresAt).toLocaleString(
                        formatLocale(language),
                      ),
                    })}
              </p>
            ) : null}
            <Preview
              rows={rows}
              targets={targets}
              reveal={alt || held}
              variant={variant}
              original={original}
              onChoose={(next) => update({ variant: next, reveal })}
            />
            {!original ? (
              <div className="space-y-2 border-t border-border pt-3">
                <div
                  aria-live="polite"
                  className="flex flex-wrap items-center gap-x-3 text-xs text-app-muted"
                >
                  <span>
                    {t(
                      variant === "A"
                        ? m.resultA
                        : variant === "B"
                          ? m.resultB
                          : m.resultBoth,
                    )}
                  </span>
                  <span>{t(reveal ? m.enabled : m.disabled)}</span>
                  <Button
                    size="compact"
                    tone="ghost"
                    disabled={history.length === 1}
                    onClick={undo}
                  >
                    {t(m.undo)}
                  </Button>
                </div>
                <Field
                  label={t(m.follow)}
                  placeholder={t(m.followPrompt)}
                  maxLength={320}
                  error={problem && t(m[problem])}
                  hint={t(m.followHint)}
                  value={request}
                  onChange={(e) => edit(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      interpret();
                    }
                  }}
                />
                <div className="flex flex-wrap items-center gap-2">
                  {pending ? (
                    <>
                      <Button size="compact" tone="primary" onClick={interpret}>
                        {t(m.previewRequest)}
                      </Button>
                      <Button
                        size="compact"
                        tone="ghost"
                        data-voice-risk="never"
                        onClick={() => edit("")}
                      >
                        {t(m.discard)}
                      </Button>
                    </>
                  ) : reveal ? (
                    <>
                      <HoldButton held={held || alt} onChange={setHeld}>
                        {t(m.hold)}
                      </HoldButton>
                      <Button
                        size="compact"
                        tone="ghost"
                        onClick={() => update({ variant, reveal: false })}
                      >
                        {t(m.removeReveal)}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="compact"
                      onClick={() => update({ variant, reveal: true })}
                    >
                      {t(m.reveal)}
                    </Button>
                  )}
                  <Button
                    size="compact"
                    className="ml-auto"
                    tone="ghost"
                    disabled={!canApply}
                    onClick={() => setStage("suggest")}
                  >
                    {t(m.suggest)}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        {suggesting && variant ? (
          <Suggestion variant={variant} reveal={reveal} />
        ) : null}
      </div>
    </ModalDialog>
  );
}
