export interface ReplayAnchor {
  actor: string;
  room: string;
  tenant: string;
  message: string;
}

const sendKinds = [
  "send",
  "accepted",
  "not_sent",
  "rejected",
  "queue_requested",
  "unconfirmed",
] as const;

interface Frame {
  kind: "offline" | (typeof sendKinds)[number] | "online" | "seen";
  ms: number;
  ref: number;
}

export interface Run {
  version: string;
  executed: number;
  source: string;
  counts: number[];
}

export interface Observation {
  id: string;
  events: Frame[];
  baseline: Run;
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid replay evidence");
}

function object(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number) {
  check(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
  );
  return value;
}

function frames(value: unknown): Frame[] {
  const { events, expected } = object(value);
  check(
    expected === 1 &&
      Array.isArray(events) &&
      events.length >= 3 &&
      events.length <= 64,
  );
  const control = object(events[0]).kind === "accepted";
  const second = object(events[1]).kind;
  const send = sendKinds.find((kind) => kind === second);
  check(control ? second === "offline" : Boolean(send));
  if (send === "not_sent" || send === "rejected") check(events.length === 3);
  const sequence: Frame["kind"][] = control
    ? ["accepted", "offline", "online"]
    : ["offline", send ?? "send", "online"];
  let last = 0;
  let highest = 0;
  return events.map((raw: unknown, i) => {
    const frame = object(raw);
    const kind = sequence[i] ?? "seen";
    check(frame.kind === kind);
    const ms = integer(frame.ms, last, i === 0 ? 0 : 300_000);
    last = ms;
    const ref =
      i < 3 ? integer(frame.ref, 0, 0) : integer(frame.ref, 1, highest + 1);
    highest = Math.max(highest, ref);
    return { kind, ms, ref };
  });
}

function run(value: unknown, size: number, candidate: boolean): Run {
  const { source, version, counts, executed } = object(value);

  check(
    typeof version === "string" &&
      (candidate
        ? /^[0-9a-f]{40}$/
        : /^(?:fixture-)?[0-9][a-zA-Z0-9.+-]{0,59}$/
      ).test(version),
  );
  check(
    typeof source === "string" &&
      source ===
        (!candidate && version.startsWith("fixture-")
          ? "fixture/append-only"
          : "mobile/upsertRoomMessageLocked"),
  );
  check(Array.isArray(counts) && counts.length === size);
  return {
    source,
    version,
    executed: integer(executed, 1, Date.now() + 300_000),
    counts: counts.map((count: unknown, i) =>
      integer(count, 0, Math.max(0, i - 2)),
    ),
  };
}

async function digest(...parts: string[]) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(parts.join("\n")),
  );
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

// Never retain the file, finding prose, reproduction command or unknown fields.
export async function readObservation(
  raw: unknown,
  scope: ReplayAnchor,
): Promise<Observation> {
  const { id, anchor, input, baseline } = object(object(raw).replay);
  check(typeof id === "string" && /^[0-9a-f]{32}$/.test(id));
  check(scope.actor && scope.tenant && scope.room && scope.message);
  const alias = await digest(id, scope.message);
  check(
    anchor === (await digest(alias, scope.tenant, scope.room, scope.actor)),
  );
  const events = frames(input);
  return { id, events, baseline: run(baseline, events.length, false) };
}

export function readCandidate(raw: unknown, observation: Observation): Run {
  const { id, input, candidate } = object(raw);
  check(
    id === observation.id &&
      JSON.stringify(frames(input)) === JSON.stringify(observation.events),
  );
  return run(candidate, observation.events.length, true);
}
