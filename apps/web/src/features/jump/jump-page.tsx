import { ArrowLeft01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useCoreModules } from "@/features/core-modules/core-modules-context";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import { useMeetings } from "@/features/memory/memory-queries";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  anotherMeQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import { isSearchPlaceVisibleInSimpleMode } from "@/features/search/global-search-model";
import { searchShortcutLabel } from "@/features/search/search-shortcut";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { buildJumpPlaces, filterJumpPlaces } from "./jump-places";
import { jumpMessages as m } from "./jump.messages";

function hasInAppHistory(locationKey: string): boolean {
  const index = (window.history.state as { idx?: unknown } | null)?.idx;
  if (typeof index === "number") return index > 0;
  return locationKey !== "default";
}

/** One field that opens a room, a meeting, or a part of the library. */
export function JumpPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <JumpPageContent key={tenantId} tenantId={tenantId} />;
}

function JumpPageContent({ tenantId }: { readonly tenantId: string }) {
  const { client } = useTeamHubRuntime();
  const location = useLocation();
  const navigate = useNavigate();
  const { language, t } = useTranslation();
  const labs = useExperimentalFeaturesControl();
  const coreModules = useCoreModules();
  const interfaceMode = useInterfaceMode();
  const locale = formatLocale(language);
  const rooms = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const anotherMe = useQuery(anotherMeQueryOptions(client, tenantId));
  const meetings = useMeetings(tenantId);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLAnchorElement | null>>([]);
  const scrollActiveRef = useRef(false);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const places = filterJumpPlaces(
    buildJumpPlaces({
      anotherMeRoomId: anotherMe.data?.room_id,
      locale,
      meetings: meetings.data ?? [],
      rooms: rooms.data?.items ?? [],
      t,
      tenantId,
    }).filter(
      (place) =>
        (!interfaceMode?.simple ||
          isSearchPlaceVisibleInSimpleMode(place.id)) &&
        labs.isJumpPlaceVisible(place.id) &&
        coreModules.isJumpPlaceVisible(place.id),
    ),
    query,
  );
  const active = Math.min(activeIndex, Math.max(places.length - 1, 0));
  const loading =
    rooms.isPending ||
    meetings.isPending ||
    (anotherMe.isPending && !anotherMe.isError);
  const failed = rooms.isError || meetings.isError;
  const searchShortcut = searchShortcutLabel();

  useEffect(() => {
    if (!scrollActiveRef.current) return;
    scrollActiveRef.current = false;
    optionRefs.current[active]?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  function leaveJump() {
    if (hasInAppHistory(location.key)) {
      void navigate(-1);
      return;
    }
    void navigate(`/t/${encodeURIComponent(tenantId)}/rooms`, {
      replace: true,
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      leaveJump();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      scrollActiveRef.current = true;
      setActiveIndex(Math.min(active + 1, Math.max(places.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      scrollActiveRef.current = true;
      setActiveIndex(Math.max(active - 1, 0));
    } else if (event.key === "Enter") {
      const place = places[active];
      if (!place) return;
      event.preventDefault();
      void navigate(place.path);
    }
  }

  return (
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-canvas px-5 py-7">
      <div className="mx-auto flex w-full min-w-0 max-w-xl flex-col gap-6">
        <header className="flex flex-col gap-3">
          <div className="flex items-center">
            <Button
              className="-ml-2"
              onClick={leaveJump}
              size="compact"
              tone="ghost"
            >
              <Icon className="shrink-0" icon={ArrowLeft01Icon} size={15} />
              <span>{t(commonMessages.back)}</span>
            </Button>
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              {t(m.title)}
            </h1>
            <p className="mt-1.5 text-sm text-app-muted">{t(m.subtitle)}</p>
            <p className="mt-2.5 inline-flex items-center gap-2 rounded-lg border border-app-border bg-card px-3 py-1.5 text-xs text-app-muted shadow-outline">
              <Icon className="shrink-0" icon={Search01Icon} size={14} />
              <span>{t(m.searchHint, { shortcut: searchShortcut })}</span>
            </p>
          </div>
        </header>
        <div className="flex flex-col gap-2">
          <label
            className="text-sm font-medium text-foreground"
            htmlFor="jump-query"
          >
            {t(m.fieldLabel)}
          </label>
          <div className="flex items-center gap-2.5 rounded-xl border border-border bg-card px-3.5 shadow-xs transition-[border-color,box-shadow] focus-within:border-border-hover focus-within:ring-2 focus-within:ring-ring motion-reduce:transition-none">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={Search01Icon}
              size={16}
            />
            <input
              aria-activedescendant={
                places[active] ? `jump-place-${places[active].id}` : undefined
              }
              aria-autocomplete="list"
              aria-controls="jump-places"
              aria-expanded={!loading && places.length > 0}
              className="min-w-0 flex-1 bg-transparent py-3 text-sm text-foreground placeholder:text-app-placeholder focus:outline-none"
              id="jump-query"
              ref={inputRef}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={onKeyDown}
              placeholder={t(m.placeholder)}
              role="combobox"
              value={query}
            />
          </div>
        </div>
        {failed ? (
          <div
            className="flex items-center justify-between gap-3 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3.5 py-2.5 text-sm text-(--app-status-danger-text)"
            role="alert"
          >
            <span>
              {rooms.isError && meetings.isError
                ? t(m.loadFailedAll)
                : rooms.isError
                  ? t(m.loadFailedRooms)
                  : t(m.loadFailedMeetings)}
            </span>
            <Button
              onClick={() => {
                if (rooms.isError) void rooms.refetch();
                if (meetings.isError) void meetings.refetch();
                if (anotherMe.isError) void anotherMe.refetch();
              }}
              size="compact"
              tone="ghost"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : null}
        {loading ? (
          <p className="text-sm text-app-muted" role="status">
            {t(m.loading)}
          </p>
        ) : places.length === 0 ? (
          <p className="text-sm text-app-muted" role="status">
            {t(m.noMatch)}
          </p>
        ) : (
          <ul
            aria-label={t(m.placesLabel)}
            className="flex min-w-0 flex-col gap-1"
            id="jump-places"
            role="listbox"
          >
            {places.map((place, index) => (
              <li className="min-w-0 rounded-xl" key={place.id} role="none">
                <Link
                  aria-selected={index === active}
                  className={`flex min-w-0 items-baseline justify-between gap-3 overflow-hidden rounded-xl px-4 py-3 text-sm text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring${index === active ? " bg-app-selected" : ""}`}
                  id={`jump-place-${place.id}`}
                  onMouseMove={() => setActiveIndex(index)}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  role="option"
                  tabIndex={-1}
                  to={place.path}
                >
                  <span className="min-w-0 flex-1 truncate" title={place.title}>
                    {place.title}
                  </span>
                  <span className="shrink-0 text-app-muted">
                    {place.detail}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}
