import type { CSSProperties, RefObject } from "react";

import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { FactoryMascotSvg } from "./factory-mascots";
import type { FactoryBoardSnapshot } from "./factory-model";
import { workItemsFactoryMessages as fm } from "./work-items-factory.messages";

const CREW_RING_CIRCUMFERENCE = 2 * Math.PI * 18.5;

export interface FactoryLeftRailProps {
  readonly crewGridRef: RefObject<HTMLDivElement | null>;
  readonly isDemoMode: boolean;
  readonly leadBusy: boolean;
  readonly leadSlotRef: RefObject<HTMLSpanElement | null>;
  readonly leadStatusLabel: string;
  readonly onHighlightCard: (
    cardId: string | null,
    tone: string | null,
  ) => void;
  readonly onOpenAgentCard: (item: TeamHubWorkItem, cardId: string) => void;
  readonly onTriggerThemeSwitch: () => void;
  readonly shippedPopped: boolean;
  readonly snapshot: FactoryBoardSnapshot;
}

/**
 * Left rail of the Software Factory: compact KPI strip, Lead agent switch bar,
 * Crew roster with idle/deployed ring states, and 24h Cards moved chart.
 */
export function FactoryLeftRail({
  crewGridRef,
  isDemoMode,
  leadBusy,
  leadSlotRef,
  leadStatusLabel,
  onHighlightCard,
  onOpenAgentCard,
  onTriggerThemeSwitch,
  shippedPopped,
  snapshot,
}: FactoryLeftRailProps) {
  const t = useT();
  const maxHourlyVal = Math.max(
    8,
    ...snapshot.hourly.map((bucket) => bucket.agent + bucket.you),
  );

  return (
    <aside className="lx-sidebar">
      <div className="lx-kpis">
        <div className="lx-kpi">
          <span className="lx-kpi-label">{t(fm.kpiShipped)}</span>
          <span
            className={cn("lx-kpi-value is-shipped", shippedPopped && "is-pop")}
            data-testid="factory-kpi-shipped"
          >
            {snapshot.shippedTotal}
          </span>
        </div>
        <div className="lx-kpi">
          <span className="lx-kpi-label">{t(fm.kpiWorking)}</span>
          <span className="lx-kpi-value" data-testid="factory-kpi-working">
            {snapshot.workingCount}
          </span>
        </div>
        <div className="lx-kpi">
          <span className="lx-kpi-label">{t(fm.kpiApprove)}</span>
          <span className="lx-kpi-value" data-testid="factory-kpi-ready">
            {snapshot.readyCount}
          </span>
        </div>
      </div>

      <button
        aria-label={t(fm.leadBarTitle)}
        className="lx-lead-bar"
        data-testid="factory-lead-bar"
        onClick={onTriggerThemeSwitch}
        title={t(fm.leadBarTitle)}
        type="button"
      >
        <span
          className={cn("lx-lead-slot", leadBusy && "is-departed")}
          ref={leadSlotRef}
        >
          <FactoryMascotSvg persona={snapshot.lead} size={30} />
        </span>
        <span className="lx-lead-info">
          <span className="lx-lead-name-row">
            <span className="lx-lead-name">{snapshot.lead.name}</span>
            <span className="lx-lead-role">{t(fm.leadRoleBadge)}</span>
          </span>
          <span className="lx-lead-status">{leadStatusLabel}</span>
        </span>
      </button>

      <div className="lx-crew-card">
        <div className="lx-panel-head">
          <span className="lx-panel-title">{t(fm.crewTitle)}</span>
          <span className="lx-panel-hint">
            {t(isDemoMode ? fm.crewHintDemo : fm.crewHintLive)}
          </span>
        </div>
        {snapshot.crew.length === 0 ? (
          <p className="lx-crew-empty">{t(fm.crewEmptyHint)}</p>
        ) : (
          <div
            className="lx-crew-grid"
            data-testid="factory-crew-grid"
            ref={crewGridRef}
          >
            {snapshot.crew.map((slot, idx) => {
              const deployed = slot.status !== "idle";
              const pct = Math.max(0.06, Math.min(1, slot.progress || 0.1));
              const dashOffset = deployed
                ? CREW_RING_CIRCUMFERENCE * (1 - pct)
                : CREW_RING_CIRCUMFERENCE;
              const bobStyle = {
                "--bob-delay": `${((idx * 0.27) % 2.4).toFixed(2)}s`,
              } as CSSProperties;
              const activeCard = slot.cardId
                ? snapshot.cardsById.get(slot.cardId)
                : undefined;

              return (
                <button
                  className={cn(
                    "lx-crew-slot",
                    deployed ? "is-deployed" : "is-idle",
                  )}
                  data-factory-agent-id={slot.persona.id}
                  data-mascot-tone={slot.persona.tone}
                  key={slot.persona.id}
                  onBlur={() => onHighlightCard(null, null)}
                  onClick={() => {
                    if (activeCard?.workItem) {
                      onOpenAgentCard(activeCard.workItem, activeCard.id);
                    }
                  }}
                  onFocus={() => {
                    if (slot.cardId) {
                      onHighlightCard(slot.cardId, slot.persona.tone);
                    }
                  }}
                  onMouseEnter={() => {
                    if (slot.cardId) {
                      onHighlightCard(slot.cardId, slot.persona.tone);
                    }
                  }}
                  onMouseLeave={() => onHighlightCard(null, null)}
                  style={bobStyle}
                  title={t(fm.crewSlotTitle, {
                    harness: slot.persona.harness,
                    name: slot.persona.name,
                  })}
                  type="button"
                >
                  <span className="lx-crew-avatar-well">
                    <span className="lx-crew-mascot-wrap">
                      <FactoryMascotSvg
                        blinkDelaySec={(idx % 9) * 0.45}
                        persona={slot.persona}
                        size={38}
                      />
                    </span>
                    <span className="lx-ring-badge">
                      <svg
                        aria-hidden="true"
                        className="lx-ring-svg"
                        viewBox="0 0 42 42"
                      >
                        <circle
                          className="lx-ring-track"
                          cx="21"
                          cy="21"
                          r="18.5"
                        />
                        <circle
                          className="lx-ring-fill"
                          cx="21"
                          cy="21"
                          r="18.5"
                          stroke="var(--lx-mascot-main)"
                          strokeDasharray={CREW_RING_CIRCUMFERENCE.toFixed(1)}
                          strokeDashoffset={dashOffset.toFixed(1)}
                        />
                      </svg>
                      <span className="lx-ring-ticket">
                        {slot.ticketNum !== null ? `#${slot.ticketNum}` : ""}
                      </span>
                    </span>
                    <span aria-hidden="true" className="lx-zzz">
                      Zzz
                    </span>
                  </span>
                  <span className="lx-crew-name">{slot.persona.name}</span>
                  <span className="lx-crew-harness">
                    {slot.persona.harness}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="lx-chart-card">
        <div className="lx-panel-head lx-chart-head">
          <span className="lx-panel-title">{t(fm.chartTitle)}</span>
          <div className="lx-chart-legend">
            <span>
              <i className="lx-legend-dot is-agent" />
              {t(fm.chartLegendAgents)}
            </span>
            <span>
              <i className="lx-legend-dot is-you" />
              {t(fm.chartLegendYou)}
            </span>
          </div>
        </div>
        <div className="lx-bars" data-testid="factory-hourly-bars">
          {snapshot.hourly.map((bucket, hour) => {
            const youScale = Math.min(1, bucket.you / maxHourlyVal);
            const agentScale = Math.min(1, bucket.agent / maxHourlyVal);
            return (
              <div
                className={cn(
                  "lx-bar-col",
                  hour === snapshot.currentHour && "is-current",
                )}
                key={hour}
              >
                <span className="lx-bar-track">
                  <span
                    className="lx-bar-seg is-you"
                    style={{
                      transform: `scaleY(${youScale.toFixed(3)})`,
                    }}
                  />
                </span>
                <span className="lx-bar-track">
                  <span
                    className="lx-bar-seg is-agent"
                    style={{
                      transform: `scaleY(${agentScale.toFixed(3)})`,
                    }}
                  />
                </span>
              </div>
            );
          })}
        </div>
        <div className="lx-chart-axis">
          <span>00</span>
          <span>06</span>
          <span>12</span>
          <span>18</span>
          <span>23</span>
        </div>
      </div>
    </aside>
  );
}
