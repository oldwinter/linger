import type { CommandArguments, CommandOption } from "./command-definition.js";
import { option } from "./command-input.js";

export const taskCreateOptions: Readonly<Record<string, CommandOption>> = {
  "--name": { description: "Short Task title, 1-120 characters." },
  "--requirement": {
    description:
      "Self-contained plain-text brief: the work, the Room context it needs, Document IDs or file paths, the completion standard and what to report.",
  },
  "--requirement-file": {
    description: "Read the requirement from a UTF-8 file, or - for stdin.",
  },
  "--agent-id": {
    description:
      'Optional active General Agent Actor ID owned by your Sponsor to run this Task under its specialist identity; omit or pass "self" for your own AlterEgo.',
  },
  "--skill": {
    description: "Effective Skill name. Repeat for up to 10 Skills.",
    repeatable: true,
  },
  "--worktree": {
    description:
      "Provision an isolated Git worktree for this Task on the Local Computer so concurrent Tasks never collide on disk.",
    boolean: true,
  },
  "--base-branch": {
    description:
      "Optional Git base branch or ref for --worktree (defaults to repository HEAD).",
  },
  "--wiki-context": {
    description:
      'Optional Personal Wiki context mount ("auto" or a project/page slug or key) injected into the Task brief.',
  },
  "--crew-scenario": {
    description:
      "Optional active crew scenario ID to apply confirmed scenario role routing and record a task observation.",
  },
};

export const parseTaskWorktreeFlags = (
  args: CommandArguments,
): { readonly worktree?: true; readonly base_branch?: string } => {
  const worktree = option(args, "--worktree") !== undefined;
  const baseBranch = option(args, "--base-branch");
  return {
    ...(worktree ? { worktree: true as const } : {}),
    ...(baseBranch !== undefined ? { base_branch: baseBranch } : {}),
  };
};
