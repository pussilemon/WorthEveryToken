/**
 * `project.protected_paths`: files and folders that only a human may change (a content policy, legal
 * text, secrets). The agents are told about them, and a task whose changes touch one is rejected
 * before anything is committed, whatever the agent was told.
 */

/** A rule is a repo-relative file, or a folder that covers everything below it ("docs" or "docs/"). */
function normalizeRule(rule: string): string {
  return rule.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** The changed files (repo-relative) that a protected path covers. */
export function touchedProtectedPaths(changedFiles: string[], protectedPaths: string[]): string[] {
  const rules = protectedPaths.map(normalizeRule).filter((rule) => rule.length > 0);
  if (rules.length === 0) return [];
  return changedFiles.filter((file) => {
    const normalized = file.replace(/\\/g, "/");
    return rules.some((rule) => normalized === rule || normalized.startsWith(`${rule}/`));
  });
}

/** The list as the prompts show it. */
export function describeProtectedPaths(protectedPaths: string[]): string {
  const rules = protectedPaths.map(normalizeRule).filter((rule) => rule.length > 0);
  return rules.length > 0 ? rules.map((rule) => `\`${rule}\``).join(", ") : "none";
}

export function describeProtectedChange(files: string[]): string {
  return `Changed protected path(s), which only a human may edit: ${files.join(", ")}`;
}
