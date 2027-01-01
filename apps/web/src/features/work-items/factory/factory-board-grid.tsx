import { PlusSignIcon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { dashboardWorkItemPath } from "../work-item-routes";
import {
  FactoryMascotSvg,
  FactoryMiniLaptopSvg,
  FactoryMiniLoupeSvg,
} from "./factory-mascots";
import type {
  FactoryBoardSnapshot,
  FactoryCardView,
  FactoryColumnId,
  FactoryMascotPersona,
} from "./factory-model";
import { workItemsFactoryMessages as fm } from "./work-items-factory.messages";

export interface FactoryBoardGridProps {
  readonly approveButtonDisabled: boolean;
  readonly approveButtonTitle?: string;
  readonly crewPersonaById: ReadonlyMap<string, FactoryMascotPersona>;
  readonly dashboardSearch: string;
  readonly highlightedCardId: string | null;
  readonly highlightedTone: string | null;
  readonly isDemoMode: boolean;
  readonly onAddTodo: () => void;
  readonly onApproveAll: () => void;
  readonly onApproveDemoCard: (cardId: string) => void;
  readonly onDispatchDemoTodo: (cardId: string) => void;
  readonly onPeek: (item: TeamHubWorkItem, card: HTMLAnchorElement) => void;
  readonly setColumnListRef: (
    col: FactoryColumnId,
    node: HTMLDivElement | null,
  ) => void;
  readonly snapshot: FactoryBoardSnapshot;
  readonly tenantId: string;
}

/** Four-column Software Factory Kanban board (Todo, Working, Ready, Shipped). */
export function FactoryBoardGrid({
  approveButtonDisabled,
  approveButtonTitle,
  crewPersonaById,
  dashboardSearch,
  highlightedCardId,
  highlightedTone,
  isDemoMode,
  onAddTodo,
  onApproveAll,
  onApproveDemoCard,
  onDispatchDemoTodo,
  onPeek,
  setColumnListRef,
  snapshot,
  tenantId,
}: FactoryBoardGridProps) {
  const t = useT();

  return (
    <div aria-label={t(fm.boardAriaLabel)} className="lx-board" role="region">
      <section
        aria-label={t(fm.colTodo)}
        className="lx-col"
        data-col="todo"
        data-testid="factory-col-todo"
      >
        <div className="lx-col-head">
          <div className="lx-col-title-wrap">
            <span className="lx-col-dot is-todo" />
            <span className="lx-col-title">{t(fm.colTodo)}</span>
            <span className="lx-col-count">{snapshot.columns.todo.length}</span>
          </div>
          <button
            aria-label={t(isDemoMode ? fm.colDemoAddTitle : fm.colTodoAddTitle)}
            className="lx-col-add-btn"
            onClick={onAddTodo}
            title={t(isDemoMode ? fm.colDemoAddTitle : fm.colTodoAddTitle)}
            type="button"
          >
            <Icon icon={PlusSignIcon} size={13} />
          </button>
        </div>
        <div
          className="lx-col-list"
          ref={(node) => setColumnListRef("todo", node)}
        >
          {snapshot.columns.todo.length === 0 ? (
            <div className="lx-col-empty">{t(fm.emptyColumnLive)}</div>
          ) : (
            snapshot.columns.todo.map((card) => (
              <FactoryCardItem
                card={card}
                crewPersonaById={crewPersonaById}
                dashboardSearch={dashboardSearch}
                highlighted={highlightedCardId === card.id}
                highlightedTone={highlightedTone}
                isDemoMode={isDemoMode}
                key={card.id}
                onDemoClick={() => onDispatchDemoTodo(card.id)}
                onPeek={onPeek}
                tenantId={tenantId}
              />
            ))
          )}
        </div>
      </section>

      <section
        aria-label={t(fm.colWorking)}
        className="lx-col"
        data-col="working"
        data-testid="factory-col-working"
      >
        <div className="lx-col-head">
          <div className="lx-col-title-wrap">
            <span className="lx-col-dot is-working" />
            <span className="lx-col-title">{t(fm.colWorking)}</span>
            <span className="lx-col-count">
              {snapshot.columns.working.length}
            </span>
          </div>
        </div>
        <div
          className="lx-col-list"
          ref={(node) => setColumnListRef("working", node)}
        >
          {snapshot.columns.working.length === 0 ? (
            <div className="lx-col-empty">{t(fm.emptyColumnLive)}</div>
          ) : (
            snapshot.columns.working.map((card) => (
              <FactoryCardItem
                card={card}
                crewPersonaById={crewPersonaById}
                dashboardSearch={dashboardSearch}
                highlighted={highlightedCardId === card.id}
                highlightedTone={highlightedTone}
                isDemoMode={isDemoMode}
                key={card.id}
                onPeek={onPeek}
                tenantId={tenantId}
              />
            ))
          )}
        </div>
      </section>

      <section
        aria-label={t(fm.colReady)}
        className="lx-col"
        data-col="ready"
        data-testid="factory-col-ready"
      >
        <div className="lx-col-head">
          <div className="lx-col-title-wrap">
            <span className="lx-col-dot is-ready" />
            <span className="lx-col-title">{t(fm.colReady)}</span>
            <span className="lx-col-count">
              {snapshot.columns.ready.length}
            </span>
          </div>
          <button
            className="lx-approve-all-btn"
            data-testid="factory-approve-all-btn"
            data-voice-risk="confirm"
            disabled={approveButtonDisabled}
            onClick={onApproveAll}
            title={approveButtonTitle}
            type="button"
          >
            {t(fm.approveCount, { count: snapshot.approvableReadyCount })}
          </button>
        </div>
        <div
          className="lx-col-list"
          ref={(node) => setColumnListRef("ready", node)}
        >
          {snapshot.columns.ready.length === 0 ? (
            <div className="lx-col-empty">{t(fm.emptyColumnLive)}</div>
          ) : (
            snapshot.columns.ready.map((card) => (
              <FactoryCardItem
                card={card}
                crewPersonaById={crewPersonaById}
                dashboardSearch={dashboardSearch}
                highlighted={highlightedCardId === card.id}
                highlightedTone={highlightedTone}
                isDemoMode={isDemoMode}
                key={card.id}
                onDemoClick={() => {
                  if (card.approvable) onApproveDemoCard(card.id);
                }}
                onPeek={onPeek}
                tenantId={tenantId}
              />
            ))
          )}
        </div>
      </section>

      <section
        aria-label={t(fm.colShipped)}
        className="lx-col"
        data-col="shipped"
        data-testid="factory-col-shipped"
      >
        <div className="lx-col-head">
          <div className="lx-col-title-wrap">
            <span className="lx-col-dot is-shipped" />
            <span className="lx-col-title">{t(fm.colShipped)}</span>
            <span className="lx-col-count">{snapshot.shippedTotal}</span>
          </div>
        </div>
        <div
          className="lx-col-list"
          ref={(node) => setColumnListRef("shipped", node)}
        >
          {snapshot.columns.shipped.length === 0 ? (
            <div className="lx-col-empty">{t(fm.emptyColumnLive)}</div>
          ) : (
            snapshot.columns.shipped.map((card) => (
              <FactoryCardItem
                card={card}
                crewPersonaById={crewPersonaById}
                dashboardSearch={dashboardSearch}
                highlighted={highlightedCardId === card.id}
                highlightedTone={highlightedTone}
                isDemoMode={isDemoMode}
                key={card.id}
                onPeek={onPeek}
                tenantId={tenantId}
              />
            ))
          )}
        </div>
      </section>
    </div>
  );
}

function FactoryCardItem({
  card,
  crewPersonaById,
  dashboardSearch,
  highlighted,
  highlightedTone,
  isDemoMode,
  onDemoClick,
  onPeek,
  tenantId,
}: {
  readonly card: FactoryCardView;
  readonly crewPersonaById: ReadonlyMap<string, FactoryMascotPersona>;
  readonly dashboardSearch: string;
  readonly highlighted: boolean;
  readonly highlightedTone: string | null;
  readonly isDemoMode: boolean;
  readonly onDemoClick?: () => void;
  readonly onPeek: (item: TeamHubWorkItem, card: HTMLAnchorElement) => void;
  readonly tenantId: string;
}) {
  const workingPersona = card.agentId
    ? crewPersonaById.get(card.agentId)
    : undefined;
  const reviewerPersona = card.reviewerId
    ? crewPersonaById.get(card.reviewerId)
    : undefined;
  const hasMascot =
    (card.col === "working" && Boolean(workingPersona)) ||
    (card.col === "ready" && card.reviewing && Boolean(reviewerPersona));
  const isClickable = isDemoMode
    ? (card.col === "todo" || (card.col === "ready" && card.approvable)) &&
      !card.inFlight
    : Boolean(card.workItem);
  const showTopDiff =
    (card.col === "working" && card.addLines > 0) ||
    (card.col === "ready" && card.reviewing && card.addLines > 0);
  const showBottomDiff =
    (card.col === "ready" && !card.reviewing && card.addLines > 0) ||
    (card.col === "shipped" && card.addLines > 0);

  const cardClass = cn(
    "lx-card",
    isClickable && "is-clickable",
    highlighted && "is-highlighted",
    card.placeholder && "is-placeholder",
    card.justSpawned && "is-just-spawned",
    card.col === "shipped" && card.freshShipped && "is-shipped-glow",
    hasMascot && "has-mascot",
  );

  const innerContent = (
    <>
      <span className="lx-card-top">
        <span className="lx-card-id">LX-{card.num}</span>
        <span className="lx-card-top-right">
          {showTopDiff ? (
            <span className="lx-diff">
              <span className="lx-diff-add">+{card.addLines}</span>
              <span className="lx-diff-del">-{card.delLines}</span>
            </span>
          ) : null}
          <span className="lx-card-tag" data-tag-tone={card.tagTone}>
            <span className="lx-tag-dot" />
            <span>{card.tagLabel}</span>
          </span>
        </span>
      </span>

      <span className="lx-card-title">{card.title}</span>

      <span className="lx-card-meta">
        <span
          className={cn(
            "lx-card-status",
            card.statusTone === "pass" && "is-pass",
            card.statusTone === "mono" && "is-mono",
            card.statusTone === "warning" && "is-warning",
          )}
        >
          {card.statusTone === "pass"
            ? "\u2713 "
            : card.col === "todo"
              ? "\u25CC "
              : ""}
          {card.statusText}
        </span>
        {showBottomDiff ? (
          <span className="lx-diff">
            <span className="lx-diff-add">+{card.addLines}</span>
            <span className="lx-diff-del">-{card.delLines}</span>
          </span>
        ) : card.originRoomLabel ? (
          <span className="lx-card-room">{card.originRoomLabel}</span>
        ) : null}
      </span>

      {card.col === "working" ? (
        <span
          className="lx-progress-track"
          data-mascot-tone={workingPersona?.tone ?? "grape"}
        >
          <span
            className="lx-progress-fill"
            style={{
              transform: `scaleX(${Math.max(0.05, Math.min(1, card.progress)).toFixed(3)})`,
            }}
          />
        </span>
      ) : null}

      {card.col === "working" && workingPersona ? (
        <span className="lx-card-mascot is-working">
          <FactoryMiniLaptopSvg />
          <FactoryMascotSvg persona={workingPersona} size={30} />
        </span>
      ) : card.col === "ready" && card.reviewing && reviewerPersona ? (
        <span className="lx-card-mascot is-reviewing">
          <FactoryMiniLoupeSvg />
          <FactoryMascotSvg persona={reviewerPersona} size={30} />
        </span>
      ) : null}
    </>
  );

  if (!isDemoMode && card.workItem) {
    const workItem = card.workItem;
    return (
      <Link
        className={cardClass}
        data-factory-card-id={card.id}
        data-mascot-tone={
          highlighted && highlightedTone ? highlightedTone : undefined
        }
        data-work-item-id={workItem.id}
        onClick={(event) => {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          ) {
            return;
          }
          event.preventDefault();
          onPeek(workItem, event.currentTarget);
        }}
        to={{
          pathname: dashboardWorkItemPath(tenantId, workItem.id),
          search: dashboardSearch,
        }}
      >
        {innerContent}
      </Link>
    );
  }

  if (isClickable && onDemoClick) {
    return (
      <button
        className={cardClass}
        data-factory-card-id={card.id}
        data-mascot-tone={
          highlighted && highlightedTone ? highlightedTone : undefined
        }
        onClick={onDemoClick}
        type="button"
      >
        {innerContent}
      </button>
    );
  }

  return (
    <article
      className={cardClass}
      data-factory-card-id={card.id}
      data-mascot-tone={
        highlighted && highlightedTone ? highlightedTone : undefined
      }
    >
      {innerContent}
    </article>
  );
}
