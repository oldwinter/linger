import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  ListViewIcon,
  PlayIcon,
} from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { AlbumButton } from "./album-button";
import { m, players } from "./album.messages";
import PocketMini from "./mini";
import { Photograph, type PhotographHandle } from "./photograph";
import { Portrait } from "./portrait";
import { cast, leads, step, type Player } from "./seating";

interface AlbumProps {
  figure?: string;
  guest: string;
  onPlay: (id: string) => void;
  onClose: () => void;
}

function number(index: number) {
  return String(index + 1).padStart(2, "0");
}

export default function PocketAlbum({
  figure,
  guest,
  onPlay,
  onClose,
}: AlbumProps) {
  const t = useT();
  const photo = useRef<PhotographHandle>(null);
  const owner = cast.findIndex((s) => s.id === figure);
  const [lead, setLead] = useState<Player>(
    () => leads.find((id) => id === guest) ?? "beat_12",
  );
  const [index, setIndex] = useState(() =>
    owner >= 0 ? owner : cast.findIndex((s) => s.id === lead),
  );
  const seat = cast[index]!;

  function select(next: number, zoom?: number) {
    setIndex(next);
    photo.current?.locate(cast[next]!, zoom);
  }

  return (
    <section className="@container relative size-full min-h-0 overflow-auto overscroll-contain bg-[#103b39] text-[#fff0cd] dark:bg-[#082727] [&_:focus-visible]:outline-3 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-[#ffbd51]">
      <div className="relative flex h-full min-h-[616px] flex-col gap-3 bg-[radial-gradient(ellipse_at_35%_0%,#42867d7a,transparent_75%),repeating-linear-gradient(117deg,#e0dac306_0_1px,transparent_1px_4px)] px-5 py-4 ring-1 ring-[#e7c98eaa] ring-inset @[700px]:min-h-[448px] @[700px]:gap-5 @[700px]:px-7 @[950px]:px-10 @[950px]:py-6">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-1.5 border border-[#dfbd7f80]"
        />
        <header className="flex shrink-0 items-center gap-2 @[700px]:gap-4">
          <div
            aria-hidden="true"
            className="hidden size-12 shrink-0 place-items-center rounded-full bg-[repeating-radial-gradient(#243437_0_1px,#10191f_1px_3px)] shadow-[0_3px_5px_#03121288] ring-1 ring-[#d7b579] @[490px]:grid"
          >
            <span className="size-5 rounded-full border border-[#ffc382] bg-[radial-gradient(circle,#102c2d_0_2px,#dd824a_2px_6px,#efac5e_6px)]" />
          </div>
          <div className="mr-auto">
            <h2 className="font-serif text-xl leading-tight font-medium tracking-tight @[700px]:text-3xl @[1050px]:text-4xl">
              {t(m.title)}
            </h2>
            <p className="mt-0.5 text-[11px] tracking-wide text-[#f2d6a5] @[700px]:text-xs">
              {t(m.edition)}
            </p>
          </div>
          <div
            aria-hidden="true"
            className="mx-5 hidden flex-1 items-center justify-center gap-2 text-[#e3bb7d] before:h-px before:flex-1 before:bg-linear-to-r before:from-transparent before:to-current after:h-px after:flex-1 after:bg-linear-to-l after:from-transparent after:to-current @[700px]:flex"
          >
            {[4, 8, 4].map((size, i) => (
              <span
                key={i}
                className="rotate-45 bg-current"
                style={{ width: size, height: size }}
              />
            ))}
          </div>
          <label className="relative flex min-h-10 shrink-0 items-center gap-1.5 rounded-full border border-[#f7d79770] px-2 text-xs hover:bg-white/10 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-[#ffbd51] @[700px]:px-4">
            <Icon icon={ListViewIcon} />
            <span className="hidden @[390px]:inline">{t(m.roster)}</span>
            <Icon icon={ArrowDown01Icon} />
            <select
              aria-label={t(m.roster)}
              value={index}
              onChange={(e) => select(Number(e.target.value))}
              className="absolute inset-0 size-full cursor-pointer bg-app-surface text-app-ink opacity-0"
            >
              {cast.map((s, i) => (
                <option value={i} key={s.id}>
                  {t(m.entry, {
                    number: number(i),
                    name: t(players[s.id]),
                    id: s.id,
                  })}
                </option>
              ))}
            </select>
          </label>
          <AlbumButton
            icon={Cancel01Icon}
            label={t(m.close)}
            onClick={onClose}
          />
        </header>
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(212px,1.55fr)_minmax(144px,1fr)] gap-2 @[700px]:grid-cols-[minmax(0,1fr)_minmax(222px,25%)] @[700px]:grid-rows-1 @[700px]:gap-6 @[1000px]:gap-9">
          <Photograph
            ref={photo}
            index={index}
            onSelect={select}
            onFind={owner >= 0 ? () => select(owner, 2.8) : undefined}
          />
          <div className="relative grid min-h-0 grid-cols-[43%_1fr] items-center gap-1 rounded-xs bg-linear-to-br from-[#fffbed] via-[#f7ecd2] to-[#e8d3aa] p-3 text-[#183836] shadow-[0_7px_18px_#031d1d66,inset_0_0_0_5px_#fffaec44] outline-1 -outline-offset-6 outline-[#a37e3f80] dark:from-[#364b49] dark:via-[#233d3c] dark:to-[#172a29] dark:text-[#fdefcf] dark:shadow-lg dark:outline-[#edce8f88] @[700px]:grid-cols-1 @[700px]:grid-rows-[auto_minmax(0,1fr)_auto] @[700px]:gap-2 @[700px]:p-5 [&_:focus-visible]:outline-[#9e4c11] dark:[&_:focus-visible]:outline-[#ffbd51]">
            <div className="hidden items-center gap-3 text-xs font-medium tabular-nums after:h-px after:flex-1 after:bg-[#b99353aa] @[700px]:flex">
              <span>
                {number(index)} / {cast.length}
              </span>
              {owner === index && <span>{t(m.mine)}</span>}
            </div>
            <Portrait seat={seat} />
            <div className="min-w-0 text-center">
              <div aria-live="polite" aria-atomic="true">
                <div className="text-[11px] tabular-nums @[700px]:hidden">
                  {number(index)} / {cast.length}
                </div>
                <h3 className="my-1 font-serif text-xl leading-tight font-medium text-balance @[900px]:text-2xl @[1150px]:text-3xl">
                  {t(players[seat.id])}
                </h3>
                <p className="text-xs">
                  {t(m.seat, { row: seat.row, seat: seat.seat })}
                </p>
              </div>
              <div className="mt-1 flex items-center justify-center gap-1 @[700px]:mt-3">
                <AlbumButton
                  icon={ArrowLeft01Icon}
                  label={t(m.previous)}
                  onClick={() => select(step(index, "ArrowLeft")!)}
                />
                <span className="font-mono text-[11px] tracking-wide">
                  {seat.id}
                </span>
                <AlbumButton
                  icon={ArrowRight01Icon}
                  label={t(m.next)}
                  onClick={() => select(step(index, "ArrowRight")!)}
                />
              </div>
            </div>
          </div>
        </div>
        <footer className="grid shrink-0 grid-cols-1 gap-2 border-t border-[#e8c3836e] pt-2 @[700px]:grid-cols-[auto_1fr_auto] @[700px]:items-center @[700px]:gap-3 @[700px]:pt-4">
          <div className="flex items-baseline justify-between gap-2 @[700px]:block">
            <h3 className="font-serif text-base @[950px]:text-xl">
              {t(m.invite)}
            </h3>
            <p className="text-[11px] tracking-wide text-[#f4d9ab] @[950px]:text-xs">
              {t(m.once)}
            </p>
          </div>
          <div
            role="group"
            aria-label={t(m.invite)}
            className="grid grid-cols-3 items-stretch justify-center gap-1.5 @[700px]:mx-auto @[700px]:w-full @[700px]:max-w-xl @[950px]:gap-4"
          >
            {leads.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={lead === id}
                className="flex min-h-11 flex-col items-center justify-center gap-1 rounded-lg border border-transparent px-1 py-1 text-xs leading-tight text-balance hover:bg-white/8 aria-pressed:border-[#f4d295] aria-pressed:bg-[#ffe8bd]/12 @[1050px]:flex-row @[1050px]:gap-2 @[1050px]:rounded-full @[1050px]:py-2"
                onClick={() => {
                  setLead(id);
                  select(cast.findIndex((s) => s.id === id));
                }}
              >
                <PocketMini
                  figure={id}
                  color={lead === id ? "#f9cf85" : "#d6e1ce"}
                />
                {t(players[id])}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-full border border-[#ffe5ad] bg-linear-to-b from-[#ffe6ab] to-[#dfaf66] px-4 text-sm font-semibold text-[#183533] shadow-[0_3px_0_#a9793d,0_5px_8px_#061d1e66] hover:brightness-110 active:translate-y-px @[950px]:px-6"
            onClick={() => onPlay(lead)}
          >
            <Icon icon={PlayIcon} />
            {t(m.play, { name: t(players[lead]) })}
          </button>
        </footer>
      </div>
    </section>
  );
}
