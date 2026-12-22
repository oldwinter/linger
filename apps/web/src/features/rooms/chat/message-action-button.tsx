import { DragDropVerticalIcon } from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useExperimentalFeature } from "@/features/labs/use-labs";

export function TearOffHandle(props: {
  label: string;
  releaseLabel: string;
  onOpen: () => void;
}) {
  const enabled = useExperimentalFeature("tear-off-pinned-cards");
  if (!enabled) return null;
  return <TearOffHandleActive {...props} />;
}

function TearOffHandleActive({
  label,
  releaseLabel,
  onOpen,
}: {
  label: string;
  releaseLabel: string;
  onOpen: () => void;
}) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(
    null,
  );
  const opened = useRef(false);
  return (
    <span className="message-action-tooltip-trigger relative inline-flex items-center">
      <Button
        tone="ghost"
        size="compactIcon"
        aria-label={label}
        className="message-inline-action-button touch-none cursor-grab text-muted-foreground active:cursor-grabbing"
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          opened.current = false;
          event.currentTarget.setPointerCapture(event.pointerId);
          start.current = { x: event.clientX, y: event.clientY };
        }}
        onPointerMove={(event) => {
          if (
            start.current &&
            Math.hypot(
              event.clientX - start.current.x,
              event.clientY - start.current.y,
            ) > 12
          )
            setPosition({ x: event.clientX, y: event.clientY });
        }}
        onPointerCancel={() => {
          start.current = null;
          setPosition(null);
        }}
        onPointerUp={(event) => {
          if (!start.current || !event.isPrimary) return;
          opened.current = !!position;
          start.current = null;
          setPosition(null);
          if (opened.current) onOpen();
        }}
        onClick={(event) => {
          if (!opened.current || event.detail === 0) onOpen();
        }}
      >
        <Icon icon={DragDropVerticalIcon} size={16} />
      </Button>
      {position ? (
        createPortal(
          <span
            role="status"
            className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-full border border-border bg-card px-3 py-2 text-sm text-foreground shadow-lg"
            style={{
              left: Math.max(
                4,
                Math.min(position.x + 10, window.innerWidth - 220),
              ),
              top: Math.max(4, position.y - 50),
            }}
          >
            <Icon icon={DragDropVerticalIcon} size={16} />
            {releaseLabel}
          </span>,
          document.body,
        )
      ) : (
        <span className="message-action-tooltip" role="tooltip">
          {label}
        </span>
      )}
    </span>
  );
}

export function MessageActionButton({
  "aria-label": ariaLabel,
  "aria-pressed": ariaPressed,
  children,
  "data-testid": testId,
  onClick,
  tooltip,
}: {
  "aria-label": string;
  "aria-pressed"?: boolean;
  children: React.ReactNode;
  "data-testid"?: string;
  onClick: () => void;
  tooltip: string;
}) {
  return (
    <span className="message-action-tooltip-trigger relative inline-flex items-center leading-none">
      <Button
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        className="message-inline-action-button !border-0 rounded-lg p-0.5 text-muted-foreground shadow-none hover:text-accent-foreground [&_svg]:!size-4 [&_svg]:shrink-0"
        data-testid={testId}
        onClick={onClick}
        size="compactIcon"
        tone="ghost"
      >
        {children}
      </Button>
      <span className="message-action-tooltip" role="tooltip">
        {tooltip}
      </span>
    </span>
  );
}
