import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { HoldButton } from "./hold-button";
import type { AgentRow, Variant } from "./layout";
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
  const [follow, setFollow] = useState("");
  const [variant, setVariant] = useState<Variant | undefined>(choice?.variant);
  const [reveal, setReveal] = useState(choice?.reveal ?? false);
  const [original, setOriginal] = useState(false);
  const [held, setHeld] = useState(false);
  const [failed, setFailed] = useState(false);
  const alt = useRevealHeld(reveal);

  function apply(value: LayoutChoice | null) {
    if (save(value)) onClose();
    else setFailed(true);
  }
  function refine() {
    setReveal(true);
  }
  const selecting = stage === "select";
  const suggesting = stage === "suggest";
  const comparing = stage === "compare";
  return (
    <ModalDialog
      className="lg:ml-16!"
      size={selecting ? "md" : "lg"}
      onClose={onClose}
      title={t(suggesting ? m.draft : m.title)}
      description={
        selecting ? (
          t(m.description)
        ) : !suggesting && request.trim() ? (
          <span className="line-clamp-2 break-words">{request}</span>
        ) : undefined
      }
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
              onClick={() => apply(null)}
            >
              {t(m.restore)}
            </Button>
          ) : null}
          <Button tone="ghost" onClick={onClose}>
            {t(m.cancel)}
          </Button>
          {selecting ? (
            <Button tone="primary" onClick={() => setStage("compare")}>
              {t(m.compare)}
            </Button>
          ) : suggesting ? (
            <Button onClick={() => setStage("compare")}>
              {t(m.returnCompare)}
            </Button>
          ) : (
            <>
              <Button
                disabled={!variant || original}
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
                disabled={!variant || original}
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
            onRequest={setRequest}
            onCompare={() => setStage("compare")}
          />
        ) : null}
        {comparing ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <Button
                size="compact"
                tone="ghost"
                onClick={() => setStage("select")}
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
                  ? t(m.expired, { variant: choice.variant })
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
              onChoose={setVariant}
            />
            {variant && !original ? (
              <div className="space-y-2 border-t border-border pt-3">
                {!reveal ? (
                  <Field
                    label={t(m.follow, { variant })}
                    placeholder={t(m.followPrompt)}
                    maxLength={320}
                    hint={t(m.followHint)}
                    value={follow}
                    onChange={(e) => setFollow(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        refine();
                      }
                    }}
                  />
                ) : null}
                {reveal && follow.trim() ? (
                  <p className="line-clamp-2 text-xs break-words text-app-muted">
                    {follow}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  {reveal ? (
                    <>
                      <span className="text-xs">{t(m.reveal)}</span>
                      <HoldButton held={held || alt} onChange={setHeld}>
                        {t(m.hold)}
                      </HoldButton>
                      <Button
                        size="compact"
                        tone="ghost"
                        onClick={() => setReveal(false)}
                      >
                        {t(m.removeReveal)}
                      </Button>
                    </>
                  ) : (
                    <Button onClick={refine}>{t(m.reveal)}</Button>
                  )}
                  <Button
                    size="compact"
                    className="ml-auto"
                    tone="ghost"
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
