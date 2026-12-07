import fs from "node:fs";
import path from "node:path";
import { execaSync } from "execa";

/** Top-level directory of the Git work tree containing `dir`, or null when `dir` is not in a repository. */
export function resolveGitRoot(dir: string): string | null {
  try {
    const { stdout } = execaSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, timeout: 5000 });
    const root = stdout.trim();
    return root ? fs.realpathSync(root) : null;
  } catch {
    return null;
  }
}

/**
 * Keeps wet's working directory out of `git status` without touching any tracked file: the rule
 * goes into the repository's private exclude file, never into the user's `.gitignore`.
 * Returns true when the rule was added.
 */
export function ensureWetIgnored(repoRoot: string): boolean {
  try {
    const { stdout } = execaSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: repoRoot, timeout: 5000 });
    const excludePath = path.resolve(repoRoot, stdout.trim());
    const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf-8") : "";
    if (/^\/?\.wet\/?\s*$/m.test(current)) return false;
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    fs.appendFileSync(excludePath, `${current.length > 0 && !current.endsWith("\n") ? "\n" : ""}.wet/\n`, "utf-8");
    return true;
  } catch {
    return false;
  }
}
