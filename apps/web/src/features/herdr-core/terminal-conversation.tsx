import {
  ArrowRight01Icon,
  CodeIcon,
  CommandLineIcon,
  File01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { herdrCoreMessages as m } from "./herdr-core.messages";
import type { HerdrCoreConversation } from "./types";

const agentNames = { claude: "Claude Code", codex: "Codex", pi: "Pi" };

function toolLabel(name?: string) {
  switch (name?.toLowerCase()) {
    case "bash":
    case "exec_command":
      return m.conversationToolRun;
    case "write_stdin":
      return m.conversationToolInput;
    case "read":
    case "read_file":
      return m.conversationToolRead;
    case "edit":
    case "multiedit":
      return m.conversationToolEdit;
    case "write":
      return m.conversationToolWrite;
    case "apply_patch":
      return m.conversationToolPatch;
  }
}

export function TerminalConversation({
  conversation,
}: {
  conversation: HerdrCoreConversation;
}) {
  const t = useT();
  return (
    <ol
      aria-label={t(m.conversationTitle)}
      className="mx-auto flex w-full max-w-3xl flex-col gap-3 text-sm leading-relaxed [overflow-wrap:anywhere]"
    >
      {conversation.entries.map((entry) => {
        const notice = entry.truncated ? (
          <span className="block text-xs text-muted-foreground">
            {t(m.conversationTruncated)}
          </span>
        ) : null;
        switch (entry.kind) {
          case "tool": {
            const label = toolLabel(entry.name);
            return (
              <li key={entry.id}>
                <details className="group rounded-xl border border-border bg-card">
                  <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2 text-xs hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                    <Icon
                      className="shrink-0 text-muted-foreground"
                      icon={CommandLineIcon}
                      size={15}
                    />
                    <span className="font-medium">
                      {label ? t(label) : entry.name}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
                      {entry.text}
                    </span>
                    <Icon
                      className="shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
                      icon={ArrowRight01Icon}
                      size={14}
                    />
                  </summary>
                  <div className="max-h-64 overflow-auto border-t border-border px-3 py-2 font-mono text-xs">
                    {notice}
                    {entry.text ? (
                      <pre className="whitespace-pre-wrap">{entry.text}</pre>
                    ) : null}
                    <pre className="whitespace-pre-wrap text-muted-foreground">
                      {entry.result || t(m.conversationNoResult)}
                    </pre>
                  </div>
                </details>
              </li>
            );
          }
          case "code":
          case "diff":
            return (
              <li key={entry.id}>
                {notice}
                <CodeCard
                  diff={entry.kind === "diff"}
                  name={entry.name}
                  text={entry.text}
                />
              </li>
            );
          case "assistant":
          case "user":
            return (
              <li
                className={cn(
                  "flex flex-col gap-1.5",
                  entry.kind === "user" &&
                    "max-w-[92%] self-end rounded-2xl rounded-br-sm bg-muted px-3.5 py-2.5",
                )}
                key={entry.id}
              >
                <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  {entry.kind === "user" ? (
                    t(m.conversationYou)
                  ) : (
                    <>
                      <Icon icon={SparklesIcon} size={14} />
                      {agentNames[conversation.agent]}
                    </>
                  )}
                </span>
                {notice}
                <MessageBody text={entry.text} />
              </li>
            );
        }
      })}
    </ol>
  );
}

// Interpret fenced code only. Terminal text never creates links, HTML or embeds.
function MessageBody({ text }: { text: string }) {
  const parts = [];
  let start = 0;
  for (const fence of text.matchAll(
    /^```([^\r\n`]*)\r?\n([\s\S]*?)^```[ \t]*\r?$/gmu,
  )) {
    const before = text.slice(start, fence.index).trim();
    if (before)
      parts.push(
        <p className="whitespace-pre-wrap" key={start}>
          {before}
        </p>,
      );
    const language = fence[1]?.trim();
    parts.push(
      <CodeCard
        key={fence.index}
        diff={language === "diff" || language === "patch"}
        text={fence[2]?.trimEnd() ?? ""}
        name={language}
      />,
    );
    start = fence.index + fence[0].length;
  }
  const rest = text.slice(start).trim();
  if (rest)
    parts.push(
      <p className="whitespace-pre-wrap" key={start}>
        {rest}
      </p>,
    );
  return parts;
}

function CodeCard({
  diff,
  name,
  text,
}: {
  diff: boolean;
  name?: string;
  text: string;
}) {
  const t = useT();
  return (
    <figure className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
      <figcaption className="flex items-center gap-1.5 border-b border-border bg-muted/40 px-3 py-1.5 text-xs font-medium text-muted-foreground">
        <Icon
          className="shrink-0"
          icon={diff ? File01Icon : CodeIcon}
          size={14}
        />
        {name || t(diff ? m.conversationDiff : m.conversationCode)}
      </figcaption>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap py-2 font-mono text-xs leading-relaxed">
        <code>
          {diff ? (
            text.split("\n").map((line, index) => (
              <span
                key={index}
                className={cn(
                  "block min-h-4 px-3",
                  line.startsWith("+") &&
                    !line.startsWith("+++") &&
                    "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]",
                  line.startsWith("-") &&
                    !line.startsWith("---") &&
                    "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]",
                )}
              >
                {line}
              </span>
            ))
          ) : (
            <span className="block px-3">{text}</span>
          )}
        </code>
      </pre>
    </figure>
  );
}
