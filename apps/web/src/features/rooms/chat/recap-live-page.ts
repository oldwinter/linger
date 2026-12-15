import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";

export function formatRecapDurationMs(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1_000));
  const hours = Math.floor(totalSec / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function escapeRecapHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderRecapLivePageShell(input: {
  readonly title: string;
  readonly headerHtml: string;
  readonly bodyHtml: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeRecapHtml(input.title)}</title>
  <style>
    :root { color-scheme: light dark; --bg: #fafaf7; --card: #ffffff; --ink: #181816; --muted: #66655e; --border: #e6e5df; --warn-bg: rgba(217, 146, 59, 0.1); --warn-border: rgba(217, 146, 59, 0.35); --accent: #2c5b60; }
    @media (prefers-color-scheme: dark) { :root { --bg: #0c0d10; --card: #14161b; --ink: #f4f4f6; --muted: #989ca6; --border: #262933; --warn-bg: rgba(245, 166, 75, 0.12); --warn-border: rgba(245, 166, 75, 0.35); --accent: #7fc9d0; } }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px 20px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--ink); line-height: 1.55; }
    main { max-width: 820px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
    header { border-bottom: 1px solid var(--border); padding-bottom: 14px; }
    h1 { margin: 0 0 8px; font-size: 21px; font-weight: 600; }
    .meta { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: var(--muted); }
    .chip { border: 1px solid var(--border); background: var(--card); border-radius: 999px; padding: 3px 10px; font-variant-numeric: tabular-nums; }
    section, details { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 16px 18px; }
    h2, summary { margin: 0 0 10px; font-size: 13px; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); font-weight: 600; }
    summary { cursor: pointer; margin-bottom: 0; }
    details[open] summary { margin-bottom: 12px; }
    ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 8px; font-size: 14px; }
    ul.actions { list-style: none; padding-left: 0; }
    .action-item label { display: flex; align-items: flex-start; gap: 10px; font-size: 14px; cursor: pointer; }
    .action-item input:checked + span { text-decoration: line-through; color: var(--muted); }
    .followup { margin-top: 6px; padding: 6px 10px; border-radius: 8px; background: var(--warn-bg); border: 1px solid var(--warn-border); font-size: 13px; }
    .turn { padding: 8px 0; border-bottom: 1px solid var(--border); }
    .turn:last-child { border-bottom: none; }
    .turn-meta, .speaker { font-size: 12px; font-weight: 600; color: var(--accent); margin-bottom: 2px; }
    .turn-body, .text { font-size: 14px; white-space: pre-wrap; }
    .muted { color: var(--muted); font-size: 13px; }
  </style>
</head>
<body>
  <main>
    <header>${input.headerHtml}</header>
    ${input.bodyHtml}
  </main>
</body>
</html>`;
}

export async function uploadRecapLivePageDocument(
  client: TeamHubClient,
  tenantId: string,
  input: {
    readonly fileName: string;
    readonly html: string;
  },
): Promise<{ readonly id: string }> {
  const file = new File([input.html], input.fileName, { type: "text/html" });
  return client.uploadPersonalWikiDocument(
    tenantId,
    { file, representationFormat: "html" },
    createTeamHubIdempotencyKey(),
  );
}
