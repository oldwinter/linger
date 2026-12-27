import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEventHandler,
} from "react";
import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { Icon } from "@/components/ui/icon";
import {
  agentAvatarAppearance,
  figureKey,
} from "@/features/rooms/members/agent-avatar";
import { useTranslation } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";
import { AlbumButton } from "./album-button";
import { family, m, players } from "./album.messages";
import PocketMini from "./mini";
import { cast } from "./seating";

const entries = cast.map(({ id }, index) => ({
  id,
  index,
  number: String(index + 1).padStart(2, "0"),
  color: agentAvatarAppearance(figureKey(id)).color,
}));

export function Roster({
  initialIndex,
  onSelect,
  onKeyDown,
}: {
  initialIndex: number;
  onSelect: (index: number) => void;
  onKeyDown: KeyboardEventHandler;
}) {
  const { language, t } = useTranslation();
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const [query, setQuery] = useState("");
  // Each opening starts at the photo seat. Browsing then belongs to the search field.
  const [cursor, setCursor] = useState(initialIndex);
  const [aliases, setAliases] = useState<Record<string, string>>({});
  useEffect(() => {
    // Only the roster needs alternate names in an English session.
    if (language !== "en") return;
    let closed = false;
    async function loadAliases() {
      try {
        const { default: catalog } = await withLocalPreloadRetry(
          () => import("@/i18n/locales/lingerx/pocket-album.zh-CN.json"),
        );
        if (!closed) setAliases(catalog.pocketPlayer);
      } catch {
        // Names in the current language, seat numbers and IDs still work.
      }
    }
    void loadAliases();
    return () => {
      closed = true;
    };
  }, [language]);

  const key = query.normalize("NFKC").trim().toLowerCase();
  // Digits refer to printed seats, never to the suffix of a hidden figure ID.
  const seat = /^\d+$/.test(key) ? Number(key) : null;
  const matches = entries.filter(({ number, index, id }) => {
    if (!key) return true;
    if (seat !== null) return index + 1 === seat || number.startsWith(key);
    return [
      id,
      players[id].source,
      t(players[id]),
      t(family(id)),
      aliases[id] ?? "",
    ].some((value) => value.toLowerCase().includes(key));
  });
  const active = matches[cursor] ?? matches[0];

  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    current.current?.scrollIntoView?.({ block: "nearest" });
  }, [active, query]);

  function update(value: string) {
    setQuery(value);
    setCursor(0);
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div
        className="flex min-h-11 shrink-0 items-center gap-2 border-b px-1 pb-2"
        style={{ borderColor: "#ecd19699" }}
      >
        <Icon icon={Search01Icon} size={20} />
        <input
          ref={input}
          type="text"
          role="combobox"
          autoComplete="off"
          spellCheck={false}
          className="h-10 min-w-0 flex-1 rounded-sm px-1 text-base placeholder:text-current/85"
          aria-autocomplete="list"
          aria-controls={listId}
          aria-expanded="true"
          aria-activedescendant={
            active ? listId + "-" + active.index : undefined
          }
          aria-label={t(m.search)}
          placeholder={t(m.search)}
          value={query}
          onChange={(e) => update(e.target.value)}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onKeyDown={(e) => {
            if (composing.current || isImeComposition(e)) {
              e.stopPropagation();
              return;
            }
            onKeyDown(e);
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            if (e.key === "Enter") {
              e.preventDefault();
              if (active) onSelect(active.index);
            } else if (
              (e.key === "ArrowDown" || e.key === "ArrowUp") &&
              matches.length
            ) {
              e.preventDefault();
              const step = e.key === "ArrowDown" ? 1 : -1;
              setCursor((cursor + step + matches.length) % matches.length);
            }
          }}
        />
        {query && (
          <AlbumButton
            icon={Cancel01Icon}
            label={t(m.clear)}
            onKeyDown={onKeyDown}
            onClick={() => {
              update("");
              input.current?.focus();
            }}
          />
        )}
        <span role="status" className="text-xs whitespace-nowrap tabular-nums">
          {t(m.results, { count: matches.length })}
        </span>
      </div>
      {!active && <p className="py-5 text-center">{t(m.empty)}</p>}
      <div
        role="listbox"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        aria-label={t(m.roster)}
        id={listId}
        className="grid min-h-0 auto-rows-max gap-x-4 overflow-y-auto overscroll-contain pb-3 @[570px]:grid-cols-2 @[850px]:grid-cols-3 @[1150px]:grid-cols-4"
      >
        {/* The combobox owns focus via aria-activedescendant. Native buttons
            would become dialog focus targets even with tabIndex=-1. */}
        {matches.map((item) => (
          <div
            key={item.id}
            id={listId + "-" + item.index}
            role="option"
            tabIndex={-1}
            aria-selected={active === item}
            ref={active === item ? current : null}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelect(item.index)}
            onKeyDown={(e) => {
              if (isImeComposition(e) || (e.key !== "Enter" && e.key !== " "))
                return;
              e.preventDefault();
              onSelect(item.index);
            }}
            className="flex min-h-16 cursor-pointer items-center gap-3 border-b px-2 py-1.5 text-left hover:bg-white/10"
            style={{
              borderColor: "#eed39533",
              backgroundColor: active === item ? "#ffe1a5" : undefined,
              color: active === item ? "#133332" : undefined,
            }}
          >
            <span className="text-xs tabular-nums">{item.number}</span>
            <PocketMini figure={item.id} color={item.color} />
            <span className="grid gap-0.5 text-sm font-medium">
              {t(players[item.id])}
              <span className="text-xs font-normal opacity-85">
                {t(family(item.id))}
              </span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
