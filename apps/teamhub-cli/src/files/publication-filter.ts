const EXCLUDED_PUBLICATION_ENTRIES = new Set([
  ".teamhub",
  ".agents",
  ".git",
  ".github",
  ".claude",
  ".codex",
  ".gemini",
  ".cursor",
  ".pi",
  ".ssh",
  ".gnupg",
  ".husky",
  ".vscode",
  "node_modules",
  ".env",
  ".envrc",
  ".mcp.json",
  ".npmrc",
  ".gitconfig",
  ".gitmodules",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
  ".zlogout",
  ".cshrc",
  ".tcshrc",
  ".kshrc",
]);

/** Private runtime state, protected dotfiles, and installed dependencies never belong in published folders or implicit downloads. */
export const isExcludedPublicationEntry = (name: string): boolean => {
  // Windows and the default macOS filesystem resolve `.Git` to `.git`, and
  // NTFS strips trailing dots and spaces when opening files (for example
  // `.mcp.json.` or `.env `), so normalize both case and trailing dots/spaces.
  const entry = name.trim().toLowerCase();
  const ntfsNormalized = entry.replace(/[ .]+$/u, "");
  return (
    EXCLUDED_PUBLICATION_ENTRIES.has(entry) ||
    entry.startsWith(".env.") ||
    (ntfsNormalized.length > 0 &&
      (EXCLUDED_PUBLICATION_ENTRIES.has(ntfsNormalized) ||
        ntfsNormalized.startsWith(".env.")))
  );
};
