import { GitBranchIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { herdrCoreMessages as m } from "./herdr-core.messages";

const notices = {
  remote: [m.worktreeRemoteUnsupportedTitle, m.worktreeRemoteUnsupportedBody],
  forbidden: [m.worktreeForbiddenTitle, m.worktreeForbiddenBody],
  notGit: [m.worktreeNotGitTitle, m.worktreeNotGitBody],
} as const;

export function WorktreeDiffNotice({
  reason,
}: {
  readonly reason: keyof typeof notices;
}) {
  const t = useT();
  const [title, body] = notices[reason];
  return (
    <div
      className="@container flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-muted/25 px-4 py-8 text-center"
      data-testid={
        reason === "remote" ? "worktree-diff-remote-unsupported" : undefined
      }
    >
      <Icon className="text-muted-foreground" icon={GitBranchIcon} size={20} />
      <h4 className="text-xs font-semibold text-foreground">{t(title)}</h4>
      <p className="max-w-xs text-[11px] text-muted-foreground">{t(body)}</p>
    </div>
  );
}
