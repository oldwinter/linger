import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { desktopLocalVaults } from "../desktop-bridge";
import { localVaultsMessages as vault } from "../local-vaults.messages";
import { parseVaultCitations, type LocalVaultStatus } from "../types";
import { impactMessages as m } from "./impact.messages";
import {
  cite,
  type Passage,
  type Scope,
  type Source,
  type Target,
} from "./model";
import type { Submit } from "./read";
import { readNote, readPublication } from "./read";
import { Failure, lines } from "./shared";

type Pick = Source & { line?: number };

function PassagePicker({
  passages,
  selected,
  choose,
  label,
}: {
  passages: Passage[];
  selected?: Passage;
  choose: (p: Passage) => void;
  label: string;
}) {
  const name = useId();
  const [limit, setLimit] = useState(50);
  const visible = passages.slice(0, limit);
  if (selected && !visible.includes(selected) && passages.includes(selected))
    visible.unshift(selected);
  const t = useT();
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="font-medium">{label}</legend>
      <div className="max-h-52 overflow-auto rounded-lg border border-border">
        {!passages.length && (
          <p className="p-3 text-muted-foreground">{t(m.noText)}</p>
        )}
        {visible.map((p) => (
          <label
            key={p.start}
            className="flex cursor-pointer items-start gap-2 px-2 py-2 text-xs leading-relaxed hover:bg-muted has-checked:bg-secondary"
          >
            <input
              className="mt-0.5 shrink-0 accent-primary"
              type="radio"
              name={name}
              checked={selected === p}
              onChange={() => choose(p)}
            />
            <span className="shrink-0 font-mono text-muted-foreground">
              {lines(p)}
            </span>
            <span className="min-w-0 whitespace-pre-wrap">{p.text}</span>
          </label>
        ))}
        {passages.length > limit && (
          <Button
            size="compact"
            tone="ghost"
            onClick={() => setLimit(limit + 50)}
          >
            {t(m.more)}
          </Button>
        )}
      </div>
    </fieldset>
  );
}

function Search({
  scope,
  mounts,
  choose,
}: {
  scope: Scope;
  mounts: LocalVaultStatus[];
  choose: (pick: Pick) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [selected, setSelected] = useState("");
  const vaultId =
    mounts.find((v) => v.vault_id === selected)?.vault_id ??
    mounts[0]!.vault_id;
  const result = useQuery({
    queryKey: ["vault-impact-search", scope, vaultId, term],
    enabled: !!term,
    retry: false,
    gcTime: 0,
    queryFn: async () => {
      const response = await desktopLocalVaults()!.search({
        query: term,
        vaultId,
        limit: 8,
      });
      return (response.hits ?? []).filter((hit) => hit?.vault_id === vaultId);
    },
  });
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1">
        {mounts.map((v) => (
          <Button
            key={v.vault_id}
            className="max-w-full"
            size="compact"
            tone={v.vault_id === vaultId ? "secondary" : "ghost"}
            aria-pressed={vaultId === v.vault_id}
            onClick={() => {
              setSelected(v.vault_id);
              setTerm("");
            }}
          >
            <span className="truncate">{v.label || v.vault_name}</span>
          </Button>
        ))}
      </div>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setTerm(query.trim());
        }}
      >
        <input
          className="min-w-0 flex-1 rounded-lg border border-input bg-background px-2 text-sm"
          type="search"
          aria-label={t(vault.searchSectionTitle)}
          placeholder={t(vault.searchPlaceholder)}
          maxLength={500}
          value={query}
          onChange={(e) => {
            setTerm("");
            setQuery(e.target.value);
          }}
        />
        <Button
          type="submit"
          size="compact"
          tone="secondary"
          disabled={!query.trim()}
        >
          {t(commonMessages.search)}
        </Button>
      </form>
      {term &&
        (result.isFetching ? (
          <p role="status">{t(commonMessages.loading)}</p>
        ) : result.error ? (
          <Failure error={result.error} retry={() => void result.refetch()} />
        ) : !result.data?.length ? (
          <p role="status">{t(vault.searchEmpty)}</p>
        ) : (
          result.data.map((hit, index) => (
            <Button
              key={index}
              className="max-w-full"
              size="compact"
              tone="secondary"
              onClick={() =>
                choose({
                  vaultId,
                  relativePath: hit.rel_path,
                  line: hit.start_line,
                })
              }
            >
              <span className="truncate">{hit.rel_path}</span>
              <span className="font-mono">L{hit.start_line}</span>
            </Button>
          ))
        ))}
    </div>
  );
}

export function Composer({
  scope,
  target,
  busy,
  submit,
  cancel,
}: {
  scope: Scope;
  target: Target;
  busy: boolean;
  submit: Submit;
  cancel: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [claim, setClaim] = useState<Passage>();
  const [pick, setPick] = useState<Pick>();
  const [quote, setQuote] = useState<Passage>();
  const options = useQuery({
    queryKey: ["vault-impact-options", scope, target],
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    queryFn: async ({ signal }) => {
      const mounts = (await desktopLocalVaults()!.list()).filter(
        (v) =>
          v?.owner_actor_id === scope.actorId &&
          v.tenant_id === scope.tenantId &&
          v.status === "ready",
      );
      return {
        mounts,
        publication: await readPublication(client, scope, target, signal),
      };
    },
  });
  const source = useQuery({
    queryKey: ["vault-impact-note", scope, pick],
    queryFn: ({ signal }) => readNote(scope, pick!, signal),
    retry: false,
    enabled: !!pick,
    gcTime: 0,
    refetchOnWindowFocus: "always",
  });
  const note = source.data;
  const { mounts = [], publication } = options.data ?? {};
  const markers = parseVaultCitations(claim?.text ?? "").filter((ref) =>
    mounts.some((v) => v.vault_id === ref.vaultId),
  );
  const select = (next?: Pick) => {
    setPick(next);
    setQuote(undefined);
  };
  const line = pick?.line;
  const suggested = line
    ? note?.passages.find((p) => p.start <= line && p.end >= line)
    : undefined;
  const selected = quote ?? suggested;
  const currentClaim = claim && publication?.passages.includes(claim);
  const currentSource = pick && mounts.some((v) => v.vault_id === pick.vaultId);
  const index = selected && note ? note.passages.indexOf(selected) : -1;

  return (
    <fieldset
      disabled={busy}
      className="min-w-0 space-y-3 rounded-lg bg-muted/40 p-3"
    >
      {options.isPending ? (
        <p role="status">{t(commonMessages.loading)}</p>
      ) : options.error || !publication ? (
        <Failure error={options.error} retry={() => void options.refetch()} />
      ) : !mounts.length ? (
        <p role="status">{t(m.noVault)}</p>
      ) : (
        <>
          <PassagePicker
            label={t(m.claim)}
            passages={publication.passages}
            selected={claim}
            choose={(p) => {
              setClaim(p);
              select();
            }}
          />
          {currentClaim && !pick && (
            <>
              <p className="font-medium">{t(m.pickSource)}</p>
              {markers.map((ref) => (
                <Button
                  key={ref.rawMarker}
                  size="compact"
                  tone="secondary"
                  className="max-w-full"
                  onClick={() =>
                    select({
                      vaultId: ref.vaultId,
                      relativePath: ref.relativePath,
                      line: ref.startLine,
                    })
                  }
                >
                  <span className="truncate">
                    {t(m.marker, { file: ref.relativePath })}
                  </span>
                </Button>
              ))}
              <Search scope={scope} mounts={mounts} choose={select} />
            </>
          )}
          {currentClaim && currentSource && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs">{pick.relativePath}</span>
                <Button size="compact" tone="ghost" onClick={() => select()}>
                  {t(m.change)}
                </Button>
              </div>
              {source.isPending ? (
                <p role="status">{t(commonMessages.loading)}</p>
              ) : source.error || !note ? (
                <Failure
                  error={source.error}
                  retry={() => void source.refetch()}
                />
              ) : (
                <PassagePicker
                  label={t(m.quote)}
                  passages={note.passages}
                  selected={selected}
                  choose={setQuote}
                />
              )}
            </>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {pick && (
          <Button
            size="compact"
            tone="primary"
            data-voice-risk="never"
            disabled={
              !note ||
              index < 0 ||
              !currentClaim ||
              source.isError ||
              options.isError ||
              !currentSource
            }
            onClick={() => {
              if (note && claim && publication)
                submit(cite(note, index, publication, claim), {
                  kind: "track",
                });
            }}
          >
            {t(m.track)}
          </Button>
        )}
        <Button size="compact" tone="ghost" onClick={cancel}>
          {t(commonMessages.cancel)}
        </Button>
      </div>
    </fieldset>
  );
}
