import {
  Cancel01Icon,
  FileCodeIcon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubSkillManifestContent } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { formatSkillBytes } from "../skill-frontmatter";
import { assetMessages as m } from "./assets.messages";
import {
  maxArchiveBytes,
  packageFiles,
  textAsset,
  textPreview,
  validAsset,
  type Files,
} from "./package-files";

export function AssetEditor({
  content,
  tenantId,
  canEdit,
  pending,
  save,
  close,
}: {
  content: TeamHubSkillManifestContent;
  tenantId: string;
  canEdit: boolean;
  pending: boolean;
  save: (files: Files) => void;
  close: () => void;
}) {
  const { client } = useTeamHubRuntime();
  const query = useQuery(packageFiles(client, tenantId, content));
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [edited, setEdited] = useState<Files>();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState("");
  const [issue, setIssue] = useState<"unsafe" | "archiveTooLarge">();
  const [reading, setReading] = useState(false);
  const files = edited ?? query.data;
  if (query.isError)
    return (
      <p role="alert" className="text-app-danger">
        {t(m.unavailable)}{" "}
        <Button
          tone="secondary"
          size="compact"
          onClick={() => void query.refetch()}
        >
          {t(m.retry)}
        </Button>
        <Button tone="ghost" size="compact" data-voice-close="" onClick={close}>
          {t(m.hide)}
        </Button>
      </p>
    );
  if (!files) return <p role="status">{t(m.loading)}</p>;
  const assets = Array.from(files.keys())
    .filter((path) => path.startsWith("assets/"))
    .sort();
  const active = assets.includes(selected) ? selected : assets[0];
  const body = active ? files.get(active) : undefined;
  const text = active && body ? textPreview(active, body) : null;
  function add() {
    const path = "assets/" + name;
    if (
      !files ||
      !textAsset.test(path) ||
      !validAsset(path, files.keys()) ||
      files.size >= 255
    ) {
      setIssue("unsafe");
      return;
    }
    setEdited(new Map(files).set(path, new Uint8Array()));
    setSelected(path);
    setIssue(undefined);
    setName("");
  }
  async function upload(local: File[]) {
    if (!files || !local.length) return;
    const currentSize = Array.from(files.values()).reduce(
      (size, bytes) => size + bytes.byteLength,
      new TextEncoder().encode(content.skill_md).length,
    );
    const addedSize = local.reduce((size, file) => size + file.size, 0);
    if (currentSize + addedSize > maxArchiveBytes) {
      setIssue("archiveTooLarge");
      return;
    }
    if (files.size + local.length > 255) {
      setIssue("unsafe");
      return;
    }
    const next = new Map(files);
    setReading(true);
    try {
      for (const file of local) {
        const path = "assets/" + file.name;
        if (!validAsset(path, next.keys()) || file.size > 8 * 1024 * 1024) {
          setIssue("unsafe");
          return;
        }
        next.set(path, new Uint8Array(await file.arrayBuffer()));
      }
      setEdited(next);
      setIssue(undefined);
      setSelected("assets/" + local[0]!.name);
    } catch {
      setIssue("unsafe");
    } finally {
      setReading(false);
    }
  }
  return (
    <fieldset disabled={pending || reading} className="min-w-0 space-y-3">
      {canEdit ? (
        <>
          <div className="flex flex-wrap gap-2">
            <input
              aria-label={t(m.filename)}
              className="min-w-28 flex-1 rounded-md border border-app-border bg-background px-2 py-1 text-app-ink"
              placeholder={t(m.example)}
              value={name}
              onChange={(e) => {
                setIssue(undefined);
                setName(e.target.value);
              }}
            />
            <Button
              tone="secondary"
              size="compact"
              onClick={add}
              disabled={!name}
            >
              {t(m.add)}
            </Button>
            <input
              hidden
              type="file"
              multiple
              ref={input}
              onChange={(e) => {
                void upload(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            <Button
              size="compact"
              tone="secondary"
              onClick={() => input.current?.click()}
            >
              <Icon icon={Upload04Icon} size={14} />
              {t(m.upload)}
            </Button>
          </div>
          <p className="text-app-muted">{t(m.formats)}</p>
          {issue && (
            <p role="alert" className="text-app-danger">
              {t(m[issue])}
            </p>
          )}
        </>
      ) : (
        <p className="text-app-muted">{t(m.readOnly)}</p>
      )}
      <div className="space-y-1">
        {assets.map((path) => (
          <div
            key={path}
            className={
              active === path
                ? "flex items-center gap-1 rounded-md bg-muted"
                : "flex items-center gap-1"
            }
          >
            <button
              className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
              type="button"
              aria-pressed={active === path}
              onClick={() => setSelected(path)}
            >
              <Icon icon={FileCodeIcon} size={14} />
              <span className="truncate font-mono">{path.slice(7)}</span>
              <span className="ml-auto shrink-0 text-app-muted">
                {formatSkillBytes(files.get(path)?.length ?? 0)}
              </span>
            </button>
            {canEdit && (
              <Button
                size="compactIcon"
                tone="ghost"
                data-voice-risk="never"
                aria-label={t(m.remove, { name: path.slice(7) })}
                onClick={() => {
                  const next = new Map(files);
                  next.delete(path);
                  setEdited(next);
                  setIssue(undefined);
                }}
              >
                <Icon icon={Cancel01Icon} size={14} />
              </Button>
            )}
          </div>
        ))}
      </div>
      {active &&
        (text === null ? (
          <p className="text-app-muted">{t(m.binary)}</p>
        ) : (
          <textarea
            aria-label={t(m.edit, { name: active.slice(7) })}
            readOnly={!canEdit}
            className="block min-h-28 w-full resize-y rounded-lg border border-app-border bg-background p-3 font-mono leading-5 text-app-ink outline-none focus-visible:ring-2 focus-visible:ring-ring"
            rows={5}
            value={text}
            onChange={(event) => {
              const bytes = new TextEncoder().encode(event.target.value);
              if (bytes.length > 256 * 1024 || bytes.includes(0)) {
                setIssue("unsafe");
                return;
              }
              setEdited(new Map(files).set(active, bytes));
              setIssue(undefined);
            }}
          />
        ))}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {edited && <span className="mr-auto text-app-muted">{t(m.draft)}</span>}
        <Button size="compact" tone="ghost" data-voice-close="" onClick={close}>
          {t(edited ? m.cancel : m.hide)}
        </Button>
        {canEdit && (
          <Button
            size="compact"
            tone="primary"
            disabled={!edited}
            data-voice-risk="never"
            onClick={() => save(files)}
          >
            {t(pending ? m.saving : m.save)}
          </Button>
        )}
      </div>
    </fieldset>
  );
}
