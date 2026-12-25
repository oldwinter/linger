import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import {
  createTeamHubIdempotencyKey,
  TeamHubError,
} from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { invalidateSkillQueries } from "../skills-queries";
import { compare, localOrigin, publish, restore } from "./api";
import { CaseEditor } from "./case-editor";
import {
  caseKey,
  delta,
  maxCases,
  readCases,
  saveCases,
  subscribeRehearsalCases,
  verdict,
  type Example,
  type Pair,
  type Target,
  type Trial,
} from "./cases";
import { rehearsalMessages as m } from "./rehearsal.messages";

function Result({
  example,
  trial,
  label,
}: {
  example: Example;
  trial: Trial;
  label: string;
}) {
  const { language, t } = useTranslation();
  const outcome = verdict(example, trial);
  return (
    <div className="min-w-0 flex-1 basis-44 space-y-1 rounded-md bg-muted/40 p-2">
      <p className="text-muted-foreground tabular-nums">
        {t(m.runInfo, {
          label,
          time: trial.elapsed_ms.toLocaleString(formatLocale(language)),
        })}
      </p>
      <p
        className={
          outcome === "pass" ? "font-medium" : "font-medium text-destructive"
        }
      >
        {t(m[outcome])}
      </p>
      {trial.output ? (
        <pre className="max-h-48 overflow-auto font-sans whitespace-pre-wrap [overflow-wrap:anywhere]">
          {trial.output}
        </pre>
      ) : null}
      {trial.actions.length ? (
        <p>
          {t(m.proposed, {
            actions: new Intl.ListFormat(formatLocale(language)).format(
              trial.actions.map((action) => t(m[action])),
            ),
          })}
        </p>
      ) : null}
    </div>
  );
}

type Notice =
  | "storage"
  | "stopped"
  | "unavailable"
  | "busy"
  | "conflict"
  | "invalid"
  | "failedRun"
  | "writeError";

function failure(error: unknown, fallback: Notice): Notice {
  if (error instanceof TeamHubError) {
    if (error.code === "SKILL_BINDING_CONFLICT") return "conflict";
    if (error.code === "PREVIEW_MODEL_UNAVAILABLE") return "unavailable";
    if (error.status === 429) return "busy";
    if (error.status === 400) return "invalid";
  }
  return fallback;
}

export default function SkillRehearsal({
  target,
  original,
  initial,
  close,
  onPublished,
}: {
  target: Target;
  original: string;
  initial: string;
  close: () => void;
  onPublished: (binding: Target["binding"]) => void;
}) {
  const { t, language } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const key = caseKey(target);
  const [saved, setSaved] = useState(() => readCases(key));
  const cases = saved ?? [];
  const [editor, setEditor] = useState<number | null>(null);
  const [draft, setDraft] = useState(initial);
  const [pairs, setPairs] = useState<Pair[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [running, setRunning] = useState(false);
  const [writing, setWriting] = useState(false);
  const [confirm, setConfirm] = useState<"publish" | "restore" | null>(null);
  const [version, setVersion] = useState("");
  const active = useRef<AbortController | null>(null);
  const lock = useRef(false);
  const uploadKey = useRef("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.abort();
    };
  }, []);
  const current = target.binding.skill.manifest_version;
  const versions = target.versions.filter((item) => item !== current);
  const busy = running || writing;
  const changes = pairs.map((pair, index) => delta(cases[index]!, pair));
  const ready =
    cases.length > 0 &&
    pairs.length === cases.length &&
    !running &&
    notice !== "stopped";
  const canAdopt =
    ready &&
    pairs.every(
      (pair, index) =>
        delta(cases[index]!, pair) !== "inconclusive" &&
        verdict(cases[index]!, pair.candidate) === "pass",
    );
  function reset() {
    setPairs([]);
    setNotice(null);
    setConfirm(null);
    uploadKey.current = "";
  }
  const refreshCases = useEffectEvent(() => {
    const next = readCases(key);
    if (JSON.stringify(next) === JSON.stringify(saved)) return;
    active.current?.abort();
    reset();
    setSaved(next);
    setEditor(null);
  });
  useEffect(() => subscribeRehearsalCases(refreshCases), [key]);

  function update(next: Example[]) {
    if (!saveCases(key, next)) {
      setNotice("storage");
      return;
    }
    reset();
    setSaved(next);
    setEditor(null);
  }
  async function run() {
    if (active.current || lock.current) return;
    const controller = new AbortController();
    active.current = controller;
    reset();
    setRunning(true);
    try {
      await compare(client, target, draft, cases, controller.signal, (pair) => {
        setPairs((prev) => [...prev, pair]);
        if (
          pair.baseline.status === "unavailable" ||
          pair.candidate.status === "unavailable"
        )
          setNotice("unavailable");
      });
    } catch (error) {
      if (mounted.current)
        setNotice(
          controller.signal.aborted ? "stopped" : failure(error, "failedRun"),
        );
    } finally {
      active.current = null;
      if (mounted.current) setRunning(false);
    }
  }
  async function commit() {
    if (
      lock.current ||
      active.current ||
      !confirm ||
      (confirm === "publish" ? !canAdopt : !versions.includes(version))
    )
      return;
    lock.current = true;
    setWriting(true);
    setNotice(null);
    try {
      uploadKey.current ||= createTeamHubIdempotencyKey();
      const binding =
        confirm === "publish"
          ? await publish(client, target, draft, uploadKey.current)
          : await restore(client, target, version);
      if (mounted.current) onPublished(binding);
      await invalidateSkillQueries(
        queryClient,
        target.binding.tenant_id,
        target.binding.agent_actor_id,
      );
    } catch (error) {
      if (mounted.current) {
        const reason = failure(error, "writeError");
        setNotice(reason);
        setConfirm(null);
        if (reason === "conflict")
          await invalidateSkillQueries(
            queryClient,
            target.binding.tenant_id,
            target.binding.agent_actor_id,
          );
      }
    } finally {
      lock.current = false;
      if (mounted.current) setWriting(false);
    }
  }
  if (!localOrigin() || saved === null)
    return (
      <div className="space-y-2 text-xs">
        <p role="alert">{t(saved === null ? m.storage : m.localOnly)}</p>
        <Button data-voice-close="" onClick={close}>
          {t(m.close)}
        </Button>
      </div>
    );
  return (
    <section className="flex min-w-0 flex-col gap-3 text-xs leading-5 text-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="min-w-0 font-medium [overflow-wrap:anywhere]">
          {t(m.title, { agent: target.agentName, version: current })}
        </h4>
        <Button
          data-voice-close=""
          size="compact"
          tone="ghost"
          onClick={close}
          disabled={writing}
        >
          {t(m.close)}
        </Button>
      </div>
      <p className="text-muted-foreground">{t(m.privacy)}</p>
      <details>
        <summary className="cursor-pointer font-medium">
          {t(m.baseline, { version: current })}
        </summary>
        <pre className="max-h-56 overflow-auto rounded-lg bg-muted/40 p-3 whitespace-pre-wrap [overflow-wrap:anywhere]">
          {original}
        </pre>
      </details>
      <label className="flex flex-col gap-1">
        <span className="flex flex-wrap justify-between gap-1 font-medium">
          {t(m.candidate)}
          <span
            className={
              draft.length > 8000
                ? "text-destructive tabular-nums"
                : "text-muted-foreground tabular-nums"
            }
          >
            {t(m.length, { count: draft.length, limit: 8000 })}
          </span>
        </span>
        <textarea
          aria-label={t(m.candidate)}
          spellCheck={false}
          disabled={busy}
          rows={7}
          className="w-full resize-y rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5 focus-visible:ring-2 focus-visible:ring-ring"
          value={draft}
          onChange={(e) => {
            reset();
            setDraft(e.target.value);
          }}
        />
      </label>
      {draft === original ? (
        <p className="text-muted-foreground">{t(m.change)}</p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium tabular-nums">
          {t(m.cases, { count: cases.length })}
        </h4>
        {editor === null && cases.length < maxCases ? (
          <Button
            size="compact"
            disabled={busy}
            onClick={() => {
              setConfirm(null);
              setEditor(cases.length);
            }}
          >
            {t(m.add)}
          </Button>
        ) : null}
      </div>
      {cases.length === 0 && editor === null ? (
        <p className="text-muted-foreground">{t(m.noCases)}</p>
      ) : null}
      {pairs.length ? (
        <p role="status" className="font-medium tabular-nums">
          {t(m.summary, {
            better: changes.filter((v) => v === "improved").length,
            worse: changes.filter((v) => v === "regressed").length,
            total: pairs.length,
          })}
        </p>
      ) : null}
      {cases.map((example, index) => {
        const pair = pairs[index];
        const change = changes[index];
        return (
          <article
            key={index}
            className="min-w-0 space-y-2 rounded-lg border border-border p-3 [overflow-wrap:anywhere]"
          >
            <div className="flex flex-wrap items-start justify-between gap-1">
              <p className="min-w-0 flex-1 basis-36 whitespace-pre-wrap">
                {example.input}
              </p>
              {editor === null ? (
                <div className="flex gap-1">
                  <Button
                    size="compact"
                    tone="ghost"
                    disabled={busy}
                    onClick={() => {
                      setConfirm(null);
                      setEditor(index);
                    }}
                  >
                    {t(m.edit)}
                  </Button>
                  <Button
                    size="compact"
                    tone="ghost"
                    data-voice-risk="never"
                    disabled={busy}
                    onClick={() => update(cases.filter((_, i) => i !== index))}
                  >
                    {t(m.remove)}
                  </Button>
                </div>
              ) : null}
            </div>
            <p className="whitespace-pre-wrap text-muted-foreground">
              {t(m.expectedPreview, { text: example.expected })}
            </p>
            {example.forbidden.length ? (
              <p className="text-muted-foreground">
                {t(m.rules, {
                  actions: new Intl.ListFormat(formatLocale(language)).format(
                    example.forbidden.map((action) => t(m[action])),
                  ),
                })}
              </p>
            ) : null}
            {pair && change ? (
              <>
                <p
                  className={
                    change === "regressed"
                      ? "font-medium text-destructive"
                      : "font-medium"
                  }
                >
                  {t(m[change])}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Result
                    label={t(m.baseline, { version: current })}
                    example={example}
                    trial={pair.baseline}
                  />
                  <Result
                    label={t(m.candidate)}
                    example={example}
                    trial={pair.candidate}
                  />
                </div>
              </>
            ) : null}
          </article>
        );
      })}
      {editor !== null ? (
        <CaseEditor
          target={target}
          initial={cases[editor]}
          cancel={() => setEditor(null)}
          save={(item) => {
            const next = [...cases];
            next[editor] = item;
            update(next);
          }}
        />
      ) : null}
      {notice ? (
        <p
          role="alert"
          className={
            notice === "stopped" ? "text-muted-foreground" : "text-destructive"
          }
        >
          {t(m[notice])}
        </p>
      ) : null}
      {running ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="tabular-nums" role="status">
            {t(m.comparing, {
              index: Math.min(pairs.length + 1, cases.length),
              count: cases.length,
            })}
          </p>
          <Button size="compact" onClick={() => active.current?.abort()}>
            {t(m.stop)}
          </Button>
        </div>
      ) : null}
      {editor === null && !running && !confirm ? (
        <>
          <div className="flex flex-wrap gap-2">
            <Button
              size="compact"
              tone={canAdopt ? "secondary" : "primary"}
              disabled={
                busy ||
                !cases.length ||
                draft === original ||
                !draft.trim() ||
                draft.length > 8000
              }
              onClick={() => void run()}
            >
              {t(m.compare)}
            </Button>
            {draft !== original ? (
              <Button
                size="compact"
                disabled={busy}
                tone="ghost"
                data-voice-risk="confirm"
                onClick={close}
              >
                {t(m.dismiss)}
              </Button>
            ) : null}
            {canAdopt ? (
              <Button
                size="compact"
                tone="primary"
                onClick={() => setConfirm("publish")}
              >
                {t(m.adopt)}
              </Button>
            ) : null}
          </div>
          {ready && !canAdopt && notice !== "unavailable" ? (
            <p>{t(m.fix)}</p>
          ) : null}
          {versions.length ? (
            <details className="space-y-2 border-t border-border pt-2">
              <summary className="cursor-pointer">{t(m.rollback)}</summary>
              <Select
                aria-label={t(m.pick)}
                placeholder={t(m.pick)}
                value={version}
                onValueChange={setVersion}
              >
                {versions.map((v) => (
                  <SelectItem key={v} value={v}>
                    v{v}
                  </SelectItem>
                ))}
              </Select>
              {versions.includes(version) ? (
                <Button size="compact" onClick={() => setConfirm("restore")}>
                  {t(m.restore, { agent: target.agentName, version })}
                </Button>
              ) : null}
            </details>
          ) : null}
        </>
      ) : null}
      {confirm ? (
        <div className="space-y-2 rounded-lg border border-border p-3">
          <p>
            {confirm === "publish"
              ? t(m.confirmAdopt, { agent: target.agentName })
              : t(m.restoring, { agent: target.agentName, version })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="compact"
              disabled={writing}
              onClick={() => setConfirm(null)}
            >
              {t(m.cancel)}
            </Button>
            <Button
              size="compact"
              data-voice-risk="never"
              tone="primary"
              loading={writing}
              onClick={() => void commit()}
            >
              {t(confirm === "publish" ? m.confirm : m.confirmRestore)}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
