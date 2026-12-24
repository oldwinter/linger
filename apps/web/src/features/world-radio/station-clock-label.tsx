import type { StationClock } from "./station-clock";

export function StationClockLabel({
  clock,
  id,
}: {
  clock: StationClock | null;
  id?: string;
}) {
  if (!clock) return null;
  if (clock.kind === "civil") return <span id={id}>{clock.text}</span>;
  return (
    <span id={id} title={clock.label}>
      <span aria-hidden="true">{clock.text}</span>
      <span className="sr-only">{clock.label}</span>
    </span>
  );
}
