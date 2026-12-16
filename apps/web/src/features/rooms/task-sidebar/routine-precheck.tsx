import { CommandLineIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { precheckMessages } from "./routine-precheck.messages";
import { routinesMessages as m } from "./routines.messages";

function readOnlyClause(clause: string): boolean {
  const words = clause
    .trim()
    .replace(/\s+2>(?:&1|\/dev\/null)$/, "")
    .split(/\s+/);
  if (
    words.some(
      (word) =>
        /["'|&<>$(){}\\*?#]|^~|=~/.test(word) ||
        (/[[\]!]/.test(word) && !["[", "]", "!", "!="].includes(word)),
    )
  )
    return false;
  const [program, ...args] = words;
  const [action, verb] = args;
  switch (program) {
    case "true":
    case "false":
      return !args.length;
    case "ls":
    case "stat":
    case "test":
    case "jq":
      return true;
    case "[":
      return args.at(-1) === "]";
    case "git":
      while (args[0] === "-C") args.splice(0, 2);
      return /^(status|diff|show|log|rev-parse|ls-files|ls-tree|show-ref|describe|grep|blame|rev-list|merge-base|shortlog|cat-file)$/.test(
        args[0] ?? "",
      );
    case "gh":
      if (action === "pr")
        return /^(list|view|checks|diff|status)$/.test(verb ?? "");
      if (action === "issue") return /^(list|view|status)$/.test(verb ?? "");
      if (action === "search")
        return /^(prs|issues|repos|code|commits)$/.test(verb ?? "");
      return (
        /^(run|workflow|release|repo)$/.test(action ?? "") &&
        /^(list|view)$/.test(verb ?? "")
      );
    case "teamhub":
      return (
        /^(list|get|show|view|search|read|status|history|query|peek|inspect)$/.test(
          verb ?? "",
        ) && args[2] !== "suggest"
      );
    default:
      return false;
  }
}

// Mask single-quoted literals before splitting chains so jq expressions can
// contain pipes, operators, spaces, and quoted strings.
export function validRoutinePrecheck(raw: string): boolean {
  if (!raw.trim()) return true;
  if (
    new TextEncoder().encode(raw.trim()).length > 1000 ||
    /[\u2018\u2019\u201c\u201d\x60]|\$\(/.test(raw) ||
    Array.from(raw).some((c) => (c < " " && c !== "\t") || c === "\x7f")
  )
    return false;
  const clauses = raw.replace(/'[^']*'/g, "literal").split(/&&|\|\||;/);
  return clauses.length <= 16 && clauses.every(readOnlyClause);
}

export function RoutinePrecheckField({
  value,
  onChange,
  fieldClass,
}: {
  value: string;
  onChange: (next: string) => void;
  fieldClass: string;
}) {
  const t = useT();
  const invalid = !validRoutinePrecheck(value);
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="inline-flex items-center gap-1 font-medium text-foreground">
        <Icon
          className="text-muted-foreground"
          icon={CommandLineIcon}
          size={12}
        />
        <span>{t(m.precheckCommandLabel)}</span>
      </span>
      <input
        aria-label={t(m.precheckCommandLabel)}
        aria-invalid={invalid}
        className={fieldClass}
        maxLength={1000}
        onChange={(event) => onChange(event.target.value)}
        placeholder={t(m.precheckCommandPlaceholder)}
        type="text"
        value={value}
      />
      <span className="text-[11px] font-normal leading-4 text-muted-foreground">
        {t(m.precheckSecurityHint)} {t(precheckMessages.syntax)}
      </span>
      {invalid ? (
        <span role="alert" className="text-destructive">
          {t(precheckMessages.invalid)}
        </span>
      ) : null}
    </label>
  );
}
