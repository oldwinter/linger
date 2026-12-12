import { buttonClassName } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";
import type { Variant } from "./layout";
import { layoutMessages as m } from "./living-ui.messages";

import { layoutFinding } from "./finding";

export function Suggestion({
  variant,
  reveal,
}: {
  variant: Variant;
  reveal: boolean;
}) {
  const t = useT();
  const finding = layoutFinding(variant, reveal);
  const data = JSON.stringify(finding, null, 2);
  const params = new URLSearchParams({
    title: finding.title,
    labels:
      "evolution:intake,tier:yellow,owner:feature-ideation,source:ux-audit,severity:p3",
    body: [
      `<!-- lingerx-finding-id:${finding.id} -->`,
      finding.summary,
      "<!-- lingerx-finding-meta:start -->",
      "```json",
      data,
      "```",
      "<!-- lingerx-finding-meta:end -->",
    ].join("\n\n"),
  });
  return (
    <div className="space-y-3 text-sm">
      <p className="text-app-muted">{t(m.privacy)}</p>
      <pre
        className="rounded-lg bg-muted p-3 text-xs break-words whitespace-pre-wrap"
        dir="ltr"
      >
        {data}
      </pre>
      <div className="flex flex-wrap gap-2">
        <a
          className={buttonClassName()}
          download="agent-layout.json"
          href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify([finding], null, 2))}`}
        >
          {t(m.export)}
        </a>
        <a
          className={buttonClassName({ tone: "primary" })}
          href={`https://github.com/oldwinter/linger/issues/new?${params}`}
          data-voice-risk="confirm"
          target="_blank"
          rel="noreferrer"
        >
          {t(m.confirm)}
        </a>
      </div>
    </div>
  );
}
