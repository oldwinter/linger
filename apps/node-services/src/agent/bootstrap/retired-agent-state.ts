import { readdir } from "node:fs/promises";

import {
  hasAsciiControlChars,
  pinConfinedChildDir,
  pinParentDir,
  removeConfinedDirTree,
  verifyParentConfinement,
  type PinnedParentDir,
} from "../../confined-file-io.js";

const RETIRED_WORKSPACE_DIRS = [
  "agent-skills",
  "context-transfer",
  "sandboxes",
] as const;

const RETIRED_AGENT_DIRS = [
  "host-state",
  "runtime-views",
  "runtime-view-retired",
] as const;

async function tryPinDir(
  dirPath: string,
  label: string,
): Promise<PinnedParentDir | undefined> {
  if (!dirPath || !dirPath.trim() || hasAsciiControlChars(dirPath)) {
    return undefined;
  }
  try {
    return await pinParentDir(dirPath, label);
  } catch {
    return undefined;
  }
}

async function tryPinChildDir(
  parent: PinnedParentDir,
  segment: string,
  label: string,
): Promise<PinnedParentDir | undefined> {
  try {
    return await pinConfinedChildDir(parent, segment, label);
  } catch {
    return undefined;
  }
}

async function tryRemoveChildDirTree(
  parent: PinnedParentDir,
  segment: string,
  label: string,
): Promise<void> {
  try {
    await removeConfinedDirTree(parent, segment, label);
  } catch {
    // Fail closed: skip symlinked or escaped retired directories.
  }
}

/**
 * Deletes the directories the Agent Service wrote before Computers pulled
 * Context Views by manifest digest: the Skill extraction, file-transfer and
 * sandbox roots, each Agent's host-state and Runtime View roots, and the per-Context
 * Runtime state directories, which TeamHub Runtime State replaced. Every ancestor,
 * directory segment, and subtree entry is verified non-symlink and confined before
 * removal, so symlinked roots or entries are never traversed or deleted.
 */
export async function removeRetiredAgentState(
  home: string,
  contextHostRoot: string,
): Promise<void> {
  const pinnedHome = await tryPinDir(home, "Retired agent home");
  if (pinnedHome) {
    const pinnedAgentManager = await tryPinChildDir(
      pinnedHome,
      "agent-manager",
      "Retired agent manager",
    );
    if (pinnedAgentManager) {
      await tryRemoveChildDirTree(
        pinnedAgentManager,
        "runtime-state",
        "Retired runtime state",
      );
      const pinnedWorkspaces = await tryPinChildDir(
        pinnedAgentManager,
        "workspaces",
        "Retired agent workspaces",
      );
      if (pinnedWorkspaces) {
        await Promise.all(
          RETIRED_WORKSPACE_DIRS.map((name) =>
            tryRemoveChildDirTree(
              pinnedWorkspaces,
              name,
              "Retired workspace state",
            ),
          ),
        );
      }
    }
  }

  const pinnedContextHost = await tryPinDir(
    contextHostRoot,
    "Retired context host root",
  );
  if (!pinnedContextHost) {
    return;
  }

  let agentEntries;
  try {
    await verifyParentConfinement(
      pinnedContextHost.parentDir,
      pinnedContextHost,
      "Retired context host root",
    );
    agentEntries = await readdir(pinnedContextHost.canonicalPath, {
      withFileTypes: true,
    });
  } catch {
    return;
  }

  for (const entry of agentEntries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    const pinnedAgent = await tryPinChildDir(
      pinnedContextHost,
      entry.name,
      "Retired agent directory",
    );
    if (!pinnedAgent) {
      continue;
    }
    await Promise.all(
      RETIRED_AGENT_DIRS.map((name) =>
        tryRemoveChildDirTree(pinnedAgent, name, "Retired agent state"),
      ),
    );
  }
}
