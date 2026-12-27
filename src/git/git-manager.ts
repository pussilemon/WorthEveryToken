import { execa } from "execa";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../utils/logger.js";
import type { Task } from "../config/schema.js";

export interface GitManagerOptions {
  repoRoot?: string;
  baseBranch?: string;
  auditBranchPrefix?: string;
  worktreeDir?: string;
  /** Pin the audit branch of the current cycle (stored in the backlog) instead of deriving it from today's date */
  auditBranch?: string;
}

const DEPENDENCY_DIRS = ["node_modules", ".venv", "venv"];
// How deep below the repository root a subproject (backend/, packages/api/...) may keep its own
const DEPENDENCY_SEARCH_DEPTH = 3;

/**
 * Unattended Git: no hook of the repository may run (they can prompt, install things or take
 * minutes), no commit may wait for a GPG passphrase, and nothing may open an editor or ask for
 * credentials.
 */
const UNATTENDED_GIT_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
const UNATTENDED_GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no" };

/** How long a fetch may take, and how long to wait before the next one (longer after a failure: offline, no credentials) */
const FETCH_TIMEOUT_MS = 40_000;
const FETCH_INTERVAL_MS = 60_000;
const FETCH_RETRY_MS = 10 * 60_000;
/** The worktree (and its temporary branch) where the work of others is merged before the audit branch moves */
const BASE_MERGE_ID = "base-merge";

/** Commits of the base branch that the audit branch does not have yet. */
export interface BaseNews {
  /** The branch they are on: the base itself, or its upstream when somebody pushed there */
  ref: string;
  sha: string;
  commits: number;
  authors: string[];
  subjects: string[];
  /** Files they change, repo-relative */
  files: string[];
}

export interface BaseMerge {
  worktree: string;
  /** Files Git could not merge by itself */
  conflicts: string[];
  /** The tree Git produced alone, to tell what an agent changed afterwards */
  automaticTree: string | null;
}

/** The audit branch is checked out by the user, so wet must not move it under their feet. */
export class AuditBranchBusyError extends Error {
  constructor(
    public readonly branch: string,
    public readonly worktree: string
  ) {
    super(`The audit branch '${branch}' is checked out in ${worktree}: switch that working tree to another branch to let wet continue`);
    this.name = "AuditBranchBusyError";
  }
}

export class GitManager {
  public readonly repoRoot: string;
  public readonly baseBranch: string;
  public auditBranch: string;
  public readonly auditBranchPrefix: string;
  private resolvedBaseRef: string | null = null;
  public readonly worktreeDir: string;
  public readonly auditHeadDir: string;
  public readonly auditWorktreePath: string;
  private integrationMutex: Promise<void> = Promise.resolve();
  /** The commit each task worktree started from */
  private readonly startCommits = new Map<string, string>();
  private identityArgs: string[] | null = null;
  private nextFetchMs = 0;

  constructor(options: GitManagerOptions = {}) {
    this.repoRoot = path.resolve(options.repoRoot ?? ".");
    this.baseBranch = options.baseBranch ?? "main";
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    this.auditBranchPrefix = options.auditBranchPrefix ?? "ai-weekend-audit";
    this.auditBranch = options.auditBranch ?? `${this.auditBranchPrefix}-${dateStr}`;
    this.worktreeDir = path.resolve(this.repoRoot, options.worktreeDir ?? ".wet/worktrees");
    this.auditHeadDir = path.resolve(this.repoRoot, ".wet/audit-head");
    this.auditWorktreePath = path.resolve(this.repoRoot, ".wet/audit-worktree");
  }

  private async execGit(args: string[], cwd = this.repoRoot, timeout?: number): Promise<{ stdout: string; stderr: string }> {
    return execa("git", [...UNATTENDED_GIT_CONFIG, ...(this.identityArgs ?? []), ...args], {
      cwd,
      env: { ...process.env, ...UNATTENDED_GIT_ENV },
      stdin: "ignore",
      ...(timeout ? { timeout } : {})
    });
  }

  /** Commits need an author: fall back to a neutral identity when the user has none configured. */
  private async ensureIdentity(): Promise<void> {
    if (this.identityArgs !== null) return;
    this.identityArgs = [];
    try {
      const { stdout } = await this.execGit(["config", "user.email"]);
      if (stdout.trim().length > 0) return;
    } catch {
      // Not configured
    }
    this.identityArgs = ["-c", "user.name=WorthEveryToken", "-c", "user.email=wet@localhost"];
  }

  private samePath(a: string, b: string): boolean {
    const real = (p: string): string => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    return real(a) === real(b);
  }

  /** Worktrees of this repository: path and checked-out branch (null when detached). */
  private async listWorktrees(): Promise<Array<{ path: string; branch: string | null }>> {
    const { stdout } = await this.execGit(["worktree", "list", "--porcelain"]);
    const entries: Array<{ path: string; branch: string | null }> = [];
    for (const line of stdout.split("\n")) {
      if (line.startsWith("worktree ")) {
        entries.push({ path: line.slice("worktree ".length).trim(), branch: null });
      } else if (line.startsWith("branch ") && entries.length > 0) {
        entries[entries.length - 1]!.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
      }
    }
    return entries;
  }

  /** A cycle keeps one audit branch for all its waves, even when they span several days. */
  public useAuditBranch(branch: string): void {
    this.auditBranch = branch;
  }

  /**
   * A new cycle gets a branch (and a report) of its own, also when an earlier one was started on the
   * same day: ai-weekend-audit-20261207, then ai-weekend-audit-20261207-2.
   */
  public async useNewAuditBranch(): Promise<string> {
    const name = this.auditBranch;
    for (let n = 2; await this.refExists(`refs/heads/${this.auditBranch}`); n++) this.auditBranch = `${name}-${n}`;
    return this.auditBranch;
  }

  private async refExists(ref: string): Promise<boolean> {
    try {
      await this.execGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The commit the audit starts from: the configured base branch when it exists, otherwise the
   * repository's default branch, otherwise whatever is checked out.
   */
  public async resolveBaseRef(): Promise<string> {
    if (this.resolvedBaseRef) return this.resolvedBaseRef;
    const candidates: string[] = [];
    if (this.baseBranch && this.baseBranch !== "auto") candidates.push(this.baseBranch);
    try {
      const { stdout } = await this.execGit(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
      const remoteDefault = stdout.trim();
      if (remoteDefault) candidates.push(remoteDefault.replace(/^origin\//, ""), remoteDefault);
    } catch {
      // No remote default branch recorded
    }
    candidates.push("main", "master");
    for (const candidate of candidates) {
      if (await this.refExists(candidate)) {
        this.resolvedBaseRef = candidate;
        return candidate;
      }
    }
    this.resolvedBaseRef = "HEAD";
    return "HEAD";
  }

  /**
   * Newest earlier audit branch whose work was never merged: a new cycle can continue from it instead
   * of rediscovering and redoing the same fixes. It must contain the current base, or at least merge
   * with it without conflicts; otherwise it is left alone (its code is stale) and the audit starts fresh.
   */
  public async findStackableAuditBranch(): Promise<string | null> {
    try {
      const base = await this.resolveBaseRef();
      const { stdout } = await this.execGit([
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)",
        `refs/heads/${this.auditBranchPrefix}-*`
      ]);
      for (const branch of stdout.split("\n").map((b) => b.trim()).filter(Boolean)) {
        if (branch === this.auditBranch) continue;
        try {
          const { stdout: ahead } = await this.execGit(["rev-list", "--count", `${base}..${branch}`]);
          if (parseInt(ahead.trim(), 10) === 0) continue;
          // Also succeeds, without merging anything, when the branch already contains the base
          await this.execGit(["merge-tree", "--write-tree", "--name-only", branch, base]);
          return branch;
        } catch {
          // In conflict with the base or unreadable: not a candidate
        }
      }
    } catch {
      // No audit branches yet
    }
    return null;
  }

  public async checkPreflight(): Promise<void> {
    // Zero-Touch Git: We verify that repoRoot is a valid Git repository.
    // We intentionally do NOT fail on dirty working trees because wet NEVER checks out
    // or switches branches in repoRoot.
    await this.execGit(["rev-parse", "--git-dir"]);
    try {
      await this.execGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    } catch {
      throw new Error("The repository has no commits yet: nothing to audit");
    }
  }

  public async createAuditWorktree(): Promise<string> {
    await this.removeAuditWorktree();
    fs.mkdirSync(path.dirname(this.auditWorktreePath), { recursive: true });

    // Later passes audit the audit branch itself, so fixes already applied are not reported again
    const baseRef = (await this.refExists(this.auditBranch)) ? this.auditBranch : await this.resolveBaseRef();

    try {
      await this.execGit(["worktree", "add", "--detach", this.auditWorktreePath, baseRef]);
    } catch {
      await this.execGit(["worktree", "prune"]);
      await this.execGit(["worktree", "add", "--detach", "--force", this.auditWorktreePath, baseRef]);
    }

    this.linkDependencyDirectories(this.auditWorktreePath);
    return this.auditWorktreePath;
  }

  public async removeAuditWorktree(): Promise<void> {
    if (fs.existsSync(this.auditWorktreePath)) {
      try {
        // wet's own dependency links are not the agent's doing
        const { stdout } = await this.execGit(
          ["status", "--porcelain", "--", ".", ...this.excludePathspecs(this.auditWorktreePath)],
          this.auditWorktreePath
        );
        if (stdout.trim().length > 0) {
          logger.warn(
            { modifications: stdout.trim() },
            "Audit agent attempted modifications inside isolated audit worktree! Changes discarded safely."
          );
        }
      } catch {
        // Ignore
      }

      this.unlinkDependencyDirectories(this.auditWorktreePath);
      try {
        await this.execGit(["worktree", "remove", "--force", this.auditWorktreePath]);
      } catch {
        try {
          fs.rmSync(this.auditWorktreePath, { recursive: true, force: true });
        } catch {
          // Ignore
        }
      }

      try {
        await this.execGit(["worktree", "prune"]);
      } catch {
        // Ignore
      }
    }
  }

  public async ensureCleanPostAudit(): Promise<void> {
    // Zero-Touch Git: Non-destructive no-op.
    // Phase 1 Audit runs entirely in an isolated detached worktree (.wet/audit-worktree).
    // repoRoot is NEVER modified or reset.
  }

  public async initAuditBranch(resume = false, startPoint?: string): Promise<string> {
    await this.ensureIdentity();
    // Never move a branch the user is looking at
    const busy = (await this.listWorktrees()).find(
      (w) => w.branch === this.auditBranch && !this.samePath(w.path, this.auditHeadDir)
    );
    if (busy) {
      throw new AuditBranchBusyError(this.auditBranch, busy.path);
    }

    const { stdout: branches } = await this.execGit(["branch", "--list", this.auditBranch]);
    const branchExists = branches.trim().length > 0;

    if (!branchExists) {
      const baseRef = startPoint && (await this.refExists(startPoint)) ? startPoint : await this.resolveBaseRef();
      logger.info({ branch: this.auditBranch, base: baseRef }, "Creating new audit branch from base (Zero-Touch)");
      await this.execGit(["branch", this.auditBranch, baseRef]);
    } else if (!resume) {
      logger.info({ branch: this.auditBranch }, "Audit branch already exists. Using existing branch.");
    }

    // Zero-Touch Git: Maintain dedicated hidden worktree .wet/audit-head attached to auditBranch
    fs.mkdirSync(path.dirname(this.auditHeadDir), { recursive: true });
    if (!fs.existsSync(this.auditHeadDir)) {
      try {
        await this.execGit(["worktree", "add", this.auditHeadDir, this.auditBranch]);
      } catch {
        await this.execGit(["worktree", "prune"]);
        await this.execGit(["worktree", "add", "--force", this.auditHeadDir, this.auditBranch]);
      }
    } else {
      // The hidden integration worktree must sit on this cycle's audit branch, in a clean state
      // (a crash can leave a half-applied cherry-pick behind).
      try {
        await this.execGit(["cherry-pick", "--abort"], this.auditHeadDir).catch(() => {});
        const { stdout: headBranch } = await this.execGit(["rev-parse", "--abbrev-ref", "HEAD"], this.auditHeadDir);
        if (headBranch.trim() !== this.auditBranch) {
          logger.info({ from: headBranch.trim(), to: this.auditBranch }, "Switching .wet/audit-head to current audit branch");
          await this.execGit(["checkout", "--force", this.auditBranch], this.auditHeadDir);
        }
        await this.execGit(["reset", "--hard", this.auditBranch], this.auditHeadDir);
      } catch {
        // Unusable worktree: rebuild it from scratch
        await this.execGit(["worktree", "remove", "--force", this.auditHeadDir]).catch(() => {});
        fs.rmSync(this.auditHeadDir, { recursive: true, force: true });
        await this.execGit(["worktree", "prune"]).catch(() => {});
        await this.execGit(["worktree", "add", "--force", this.auditHeadDir, this.auditBranch]);
      }
    }

    return this.auditBranch;
  }

  /**
   * The least wet does when it does not follow the base branch: once the user has merged the audit
   * branch and gone on working, the next wave builds on their code. Everything on the audit branch is
   * in the base by then, so moving it forward loses nothing; one with work of its own stays where it is.
   */
  public async catchUpWithBase(): Promise<void> {
    const base = await this.resolveBaseRef();
    const { stdout: behind } = await this.execGit(["rev-list", "--count", `${this.auditBranch}..${base}`]);
    if (parseInt(behind.trim(), 10) === 0 || !(await this.isAuditBranchIn(base))) return;
    // As a commit: a base that is just "HEAD" means another one in the integration worktree
    const { stdout: sha } = await this.execGit(["rev-parse", `${base}^{commit}`]);
    if (await this.fastForwardTo(sha.trim())) {
      logger.info({ branch: this.auditBranch, base, commits: behind.trim() }, "The audit branch was merged: moved forward to the base branch");
    }
  }

  /** Whether the base is a branch that can be followed, rather than whatever is checked out. */
  public async hasBaseBranch(): Promise<boolean> {
    return (await this.baseSources()).length > 0;
  }

  /**
   * The refs that hold the newest code to build on, by full name: the base branch, then the remote
   * branch it tracks, where the others push. A base that is just "whatever is checked out" is not
   * followed: the user may be on any branch.
   */
  private async baseSources(): Promise<string[]> {
    const base = await this.resolveBaseRef();
    if (base === "HEAD") return [];
    try {
      const { stdout } = await this.execGit(["rev-parse", "--symbolic-full-name", base]);
      const ref = stdout.trim();
      if (!ref) return [];
      if (!ref.startsWith("refs/heads/")) return [ref];
      const { stdout: tracked } = await this.execGit(["for-each-ref", "--format=%(upstream)", ref]);
      const upstream = tracked.trim();
      return upstream.startsWith("refs/remotes/") && (await this.refExists(upstream)) ? [ref, upstream] : [ref];
    } catch {
      return [];
    }
  }

  /**
   * Downloads what others pushed to the base branch. Only remote-tracking refs change, as with any
   * `git fetch`. Best effort: offline, or without credentials, the last known state is used.
   */
  public async fetchBase(): Promise<void> {
    if (Date.now() < this.nextFetchMs) return;
    this.nextFetchMs = Date.now() + FETCH_INTERVAL_MS;
    const tracked = (await this.baseSources()).filter((ref) => ref.startsWith("refs/remotes/"));
    if (tracked.length === 0) return;
    try {
      const { stdout } = await this.execGit(["remote"]);
      const remotes = stdout.split("\n").map((r) => r.trim()).filter(Boolean);
      for (const remote of remotes.filter((r) => tracked.some((ref) => ref.startsWith(`refs/remotes/${r}/`)))) {
        // Nobody is there to type the passphrase of a key
        const { stdout: ssh } = await this.execGit(["config", "--default", "", "core.sshCommand"]);
        const quietSsh = ssh.trim() || process.env.GIT_SSH_COMMAND ? [] : ["-c", "core.sshCommand=ssh -o BatchMode=yes"];
        await this.execGit([...quietSsh, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", remote], this.repoRoot, FETCH_TIMEOUT_MS);
      }
    } catch (err: any) {
      this.nextFetchMs = Date.now() + FETCH_RETRY_MS;
      logger.warn({ reason: err?.timedOut ? "timed out" : String(err?.stderr ?? err?.message ?? err).trim().slice(0, 300) }, "Could not fetch the base branch: going on from the last known state");
    }
  }

  /** What each source of the base branch has that the audit branch does not. Empty: it is up to date. */
  public async baseNews(): Promise<BaseNews[]> {
    const news: BaseNews[] = [];
    for (const ref of await this.baseSources()) {
      const { stdout: sha } = await this.execGit(["rev-parse", `${ref}^{commit}`]);
      const { stdout: log } = await this.execGit(["log", "--format=%an%x09%p%x09%s", `${this.auditBranch}..${sha.trim()}`]);
      const commits = log.split("\n").filter(Boolean).map((line) => line.split("\t"));
      if (commits.length === 0 || news.some((n) => n.sha === sha.trim())) continue;
      const { stdout: files } = await this.execGit(["diff", "--name-only", "-z", `${this.auditBranch}...${sha.trim()}`]).catch(() => ({ stdout: "" }));
      news.push({
        ref: ref.replace(/^refs\/(?:heads|remotes)\//, ""),
        sha: sha.trim(),
        commits: commits.length,
        authors: [...new Set(commits.map(([author]) => author!))],
        // A merge commit says nothing about what changed
        subjects: commits.filter(([, parents]) => !parents!.includes(" ")).map(([, , ...subject]) => subject.join(" ")),
        files: files.split("\0").filter(Boolean)
      });
    }
    return news;
  }

  /** Files that people (not wet) changed on the base branch in the last hours: somebody may still be at work on them. */
  public async recentlyChangedFiles(hours: number): Promise<string[]> {
    const sources = await this.baseSources();
    if (sources.length === 0) return [];
    try {
      const { stdout } = await this.execGit([
        "log", `--since=${hours}.hours`, "--no-merges", "--invert-grep", "--grep=^audit(", "--name-only", "-z", "--format=", ...sources
      ]);
      return [...new Set(stdout.split("\0").map((f) => f.trim()).filter(Boolean))];
    } catch {
      return [];
    }
  }

  /** Moves the audit branch to a commit that contains it. False when it has commits that one does not. */
  public async fastForwardTo(sha: string): Promise<boolean> {
    const release = await this.acquireMutex();
    try {
      await this.execGit(["merge", "--ff-only", "--quiet", sha], this.auditHeadDir);
      return true;
    } catch {
      return false;
    } finally {
      release();
    }
  }

  public async isAuditBranchIn(sha: string): Promise<boolean> {
    try {
      await this.execGit(["merge-base", "--is-ancestor", this.auditBranch, sha]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Merges a commit of the base branch in a worktree of its own: the audit branch does not move until
   * the result has been verified. Conflicts are left in the files, with the common ancestor shown.
   */
  public async startBaseMerge(sha: string): Promise<BaseMerge> {
    const worktree = await this.createWorktree(BASE_MERGE_ID);
    // Same merge without a worktree: exit code 1 means conflicts, and the first line is the tree all the same
    const automatic = await this.execGit(["merge-tree", "--write-tree", "--name-only", this.auditBranch, sha]).catch((err: any) => err);
    const automaticTree = /^[0-9a-f]{40,64}$/m.exec(String(automatic?.stdout ?? "").split("\n")[0] ?? "")?.[0] ?? null;
    try {
      await this.execGit(["-c", "merge.conflictStyle=diff3", "merge", "--no-commit", "--no-ff", "--quiet", sha], worktree);
      return { worktree, conflicts: [], automaticTree };
    } catch (err: any) {
      const { stdout } = await this.execGit(["diff", "--name-only", "--diff-filter=U", "-z"], worktree);
      const conflicts = [...new Set(stdout.split("\0").filter(Boolean))];
      // Stopped by something else (unrelated histories, a full disk...)
      if (conflicts.length === 0) throw new Error(String(err?.stderr || err?.shortMessage || err).trim());
      return { worktree, conflicts, automaticTree };
    }
  }

  private async blobAt(commit: string, file: string): Promise<string | null> {
    try {
      const { stdout } = await this.execGit(["rev-parse", "--verify", "--quiet", `${commit}:${file}`]);
      return stdout.trim();
    } catch {
      return null;
    }
  }

  /** Settles files with the version of the base branch, deletion included. */
  public async takeFromBase(worktree: string, sha: string, files: string[]): Promise<void> {
    for (const file of files) {
      if (await this.blobAt(sha, file)) await this.execGit(["checkout", sha, "--", file], worktree);
      else await this.execGit(["rm", "--force", "--quiet", "--ignore-unmatch", "--", file], worktree);
    }
  }

  /** Files no one can merge line by line. */
  public binaryFiles(worktree: string, files: string[]): string[] {
    return files.filter((file) => {
      try {
        return fs.readFileSync(path.join(worktree, file)).subarray(0, 8000).includes(0);
      } catch {
        return false;
      }
    });
  }

  /** Why the conflicts are not settled: markers left behind, or the work of the others thrown away. Null when they are. */
  public async unsettledConflict(worktree: string, files: string[]): Promise<string | null> {
    for (const file of files) {
      const full = path.join(worktree, file);
      const exists = fs.existsSync(full);
      if (exists && /^(?:<{7}|\|{7}|>{7})(?: |$)/m.test(fs.readFileSync(full, "utf-8"))) return `${file} still contains conflict markers`;
      const { stdout: now } = exists ? await this.execGit(["hash-object", `--path=${file}`, "--", full], worktree) : { stdout: "" };
      if ((now.trim() || null) === (await this.blobAt(this.auditBranch, file))) return `${file} came out without the changes of the base branch`;
    }
    return null;
  }

  /** Commits on either side that touched these files, for the prompt: "abc1234 Author: subject". */
  public async describeSides(sha: string, files: string[]): Promise<{ base: string[]; audit: string[] }> {
    const log = async (range: string): Promise<string[]> => {
      const { stdout } = await this.execGit(["log", "--no-merges", "-n", "30", "--format=%h %an: %s", range, "--", ...files]);
      return stdout.split("\n").filter(Boolean);
    };
    return { base: await log(`${this.auditBranch}..${sha}`), audit: await log(`${sha}..${this.auditBranch}`) };
  }

  /** Everything in the merge worktree as a tree, whatever an agent did to its index or HEAD. */
  public async writeMergeTree(worktree: string): Promise<string> {
    await this.execGit(["add", "-A", "--", ".", ...this.excludePathspecs(worktree)], worktree);
    const { stdout } = await this.execGit(["write-tree"], worktree);
    return stdout.trim();
  }

  public async filesBetween(treeA: string, treeB: string): Promise<string[]> {
    const { stdout } = await this.execGit(["diff", "--name-only", "--no-renames", "-z", treeA, treeB]);
    return stdout.split("\0").filter(Boolean);
  }

  /** Commits the verified merge and moves the audit branch to it. */
  public async finishBaseMerge(tree: string, sha: string, message: string): Promise<string> {
    await this.ensureIdentity();
    const { stdout } = await this.execGit(["commit-tree", tree, "-p", this.auditBranch, "-p", sha, "-m", message]);
    const merged = stdout.trim();
    if (!(await this.fastForwardTo(merged))) throw new Error("The audit branch moved while the base branch was being merged");
    await this.removeWorktree(BASE_MERGE_ID);
    return merged;
  }

  /** Forgets a merge that did not work out: the audit branch never moved. */
  public async dropBaseMerge(): Promise<void> {
    await this.removeWorktree(BASE_MERGE_ID);
  }

  /** The base branch alone, to tell whether a failing check is its own doing. */
  public async withCheckoutOf<T>(sha: string, use: (worktree: string) => Promise<T>): Promise<T> {
    const id = "base-check";
    const worktree = await this.createWorktree(id);
    try {
      await this.execGit(["checkout", "--quiet", "--detach", sha], worktree);
      return await use(worktree);
    } finally {
      await this.removeWorktree(id);
    }
  }

  /**
   * Detaches wet from the audit branch between waves, so the user can check the branch out to
   * review or test it. The branch itself is untouched.
   */
  public async releaseAuditHead(): Promise<void> {
    if (!fs.existsSync(this.auditHeadDir)) return;
    this.unlinkDependencyDirectories(this.auditHeadDir);
    try {
      await this.execGit(["worktree", "remove", "--force", this.auditHeadDir]);
    } catch {
      try {
        fs.rmSync(this.auditHeadDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
    }
    await this.execGit(["worktree", "prune"]).catch(() => {});
  }

  public async createWorktree(taskId: string): Promise<string> {
    const taskWorktreePath = path.join(this.worktreeDir, taskId);
    const taskBranch = `wet-task-${taskId}`;

    fs.mkdirSync(this.worktreeDir, { recursive: true });

    // Ensure stale worktree or branch is cleared if present
    await this.removeWorktree(taskId);
    try {
      await this.execGit(["branch", "-D", taskBranch]);
    } catch {
      // Branch may not exist, ignore
    }

    // Create worktree with dedicated branch branching off auditBranch HEAD
    await this.execGit([
      "worktree",
      "add",
      "-b",
      taskBranch,
      taskWorktreePath,
      this.auditBranch
    ]);

    const { stdout: start } = await this.execGit(["rev-parse", "HEAD"], taskWorktreePath);
    this.startCommits.set(taskWorktreePath, start.trim());

    // Symlink dependency directories from repoRoot if they exist
    this.linkDependencyDirectories(taskWorktreePath);

    return taskWorktreePath;
  }

  /**
   * Agents are told not to commit, and now and then they do it anyway. Their commits are turned back
   * into plain changes, so that the work is verified and committed like any other instead of being
   * taken for "nothing changed" and lost. Returns the number of commits undone.
   */
  public async foldAgentCommits(worktreePath: string): Promise<number> {
    const start = this.startCommits.get(worktreePath);
    if (!start) return 0;
    const { stdout: head } = await this.execGit(["rev-parse", "HEAD"], worktreePath);
    if (head.trim() === start) return 0;
    try {
      await this.execGit(["merge-base", "--is-ancestor", start, "HEAD"], worktreePath);
    } catch {
      throw new Error("The agent moved the worktree to another commit: its changes cannot be told apart");
    }
    const { stdout: count } = await this.execGit(["rev-list", "--count", `${start}..HEAD`], worktreePath);
    await this.execGit(["reset", "--soft", start], worktreePath);
    logger.warn({ worktreePath, commits: count.trim() }, "The agent committed by itself: its commits were turned back into changes to verify");
    return parseInt(count.trim(), 10);
  }

  /**
   * Dependency directories of the checkout that a worktree can share, repo-relative: the root's
   * and those of subprojects such as backend/node_modules. Only directories that also exist in the
   * worktree are searched, so ignored trees (build output, media, data) are never walked.
   */
  private dependencyDirectories(worktreePath: string): string[] {
    const found: string[] = [];
    const walk = (rel: string, depth: number): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(this.repoRoot, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const child = path.join(rel, entry.name);
        if (DEPENDENCY_DIRS.includes(entry.name)) found.push(child);
        else if (depth < DEPENDENCY_SEARCH_DEPTH && !entry.name.startsWith(".") && fs.existsSync(path.join(worktreePath, child))) {
          walk(child, depth + 1);
        }
      }
    };
    walk("", 0);
    return found;
  }

  /** The dependency directories of the checkout that are linked into this worktree. */
  private linkedDependencyDirectories(worktreePath: string): string[] {
    return this.dependencyDirectories(worktreePath).filter((dep) => {
      try {
        return fs.lstatSync(path.join(worktreePath, dep)).isSymbolicLink();
      } catch {
        return false;
      }
    });
  }

  private linkDependencyDirectories(worktreePath: string): void {
    for (const dep of this.dependencyDirectories(worktreePath)) {
      const destPath = path.join(worktreePath, dep);
      if (fs.existsSync(destPath)) continue;
      try {
        fs.symlinkSync(path.join(this.repoRoot, dep), destPath, "junction");
        logger.debug({ dep, worktreePath }, "Symlinked dependency directory into worktree");
      } catch (err) {
        logger.warn({ dep, err }, "Failed to symlink dependency directory");
      }
    }
  }

  private unlinkDependencyDirectories(worktreePath: string): void {
    for (const dep of this.linkedDependencyDirectories(worktreePath)) {
      try {
        fs.unlinkSync(path.join(worktreePath, dep));
      } catch {
        // Ignore unlink errors
      }
    }
  }

  /**
   * Pathspecs that keep wet's own artifacts out of commits and diffs. The dependency symlinks are
   * listed explicitly: a `node_modules/` ignore rule matches directories only, not a symlink.
   */
  private excludePathspecs(worktreePath: string): string[] {
    return [
      ":(exclude).wet",
      ...this.linkedDependencyDirectories(worktreePath).map((dep) => `:(exclude)${dep.split(path.sep).join("/")}`)
    ];
  }

  /** Files the agent changed in a worktree (tracked and new), repo-relative. */
  public async listChangedFiles(worktreePath: string): Promise<string[]> {
    // -z: NUL-separated entries with unquoted paths, whatever characters they contain
    const { stdout } = await this.execGit(
      ["status", "--porcelain", "-z", "-uall", "--", ".", ...this.excludePathspecs(worktreePath)],
      worktreePath
    );
    const entries = stdout.split("\0");
    const files: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.length < 4) continue;
      files.push(entry.slice(3));
      // Renames and copies are followed by the original path as a separate entry; a rename changes it too
      if (/[RC]/.test(entry.slice(0, 2))) {
        i++;
        if (entry.slice(0, 2).includes("R") && entries[i]) files.push(entries[i]!);
      }
    }
    return files;
  }

  public async commitTaskInWorktree(taskId: string, task: Task, worktreePath: string): Promise<string> {
    const changed = await this.listChangedFiles(worktreePath);
    if (changed.length === 0) {
      throw new Error("No file changes produced by agent");
    }

    await this.execGit(["add", "-A", "--", ".", ...this.excludePathspecs(worktreePath)], worktreePath);

    await this.ensureIdentity();
    const summary = task.digest?.summary && task.digest.summary !== "Completed without structured digest" ? task.digest.summary : "";
    const body = [summary, task.description].filter((t) => t && t.trim().length > 0).join("\n\n");
    const message = `audit(${task.category}): ${task.title.replace(/\s+/g, " ")} [${taskId}]`;
    await this.execGit(["commit", "--no-verify", "-m", message, ...(body ? ["-m", body] : [])], worktreePath);

    const { stdout: sha } = await this.execGit(["rev-parse", "HEAD"], worktreePath);
    return sha.trim();
  }

  public async integrateTask(
    taskId: string,
    commitSha: string,
    worktreePath: string,
    onConflictRetry?: () => Promise<boolean>
  ): Promise<boolean> {
    const release = await this.acquireMutex();

    try {
      logger.info({ taskId, commitSha }, "Integrating task commit into audit branch via .wet/audit-head");

      // Cherry-pick strictly inside .wet/audit-head — ZERO touch on repoRoot HEAD
      try {
        await this.execGit(["cherry-pick", commitSha], this.auditHeadDir);
        logger.info({ taskId, commitSha }, "Cherry-pick integrated cleanly into .wet/audit-head");
        return true;
      } catch (cherryPickErr) {
        logger.warn({ taskId, err: cherryPickErr }, "Cherry-pick conflict detected during integration, attempting rebase");
        await this.execGit(["cherry-pick", "--abort"], this.auditHeadDir).catch(() => {});

        // Rebase task worktree on latest auditBranch
        try {
          await this.execGit(["rebase", this.auditBranch], worktreePath);
        } catch {
          await this.execGit(["rebase", "--abort"], worktreePath).catch(() => {});
          logger.error({ taskId }, "Rebase failed due to unresolvable conflict");
          return false;
        }

        if (onConflictRetry) {
          const retriedPassed = await onConflictRetry();
          if (retriedPassed) {
            try {
              const { stdout: newSha } = await this.execGit(["rev-parse", "HEAD"], worktreePath);
              await this.execGit(["cherry-pick", newSha.trim()], this.auditHeadDir);
              logger.info({ taskId, newSha: newSha.trim() }, "Rebased commit integrated cleanly into .wet/audit-head");
              return true;
            } catch (retryPickErr) {
              await this.execGit(["cherry-pick", "--abort"], this.auditHeadDir).catch(() => {});
              logger.error({ taskId, err: retryPickErr }, "Cherry-pick failed after rebase");
              return false;
            }
          }
        }

        return false;
      }
    } finally {
      release();
    }
  }

  public async getAuditHeadSha(): Promise<string | null> {
    try {
      const targetDir = fs.existsSync(this.auditHeadDir) ? this.auditHeadDir : this.repoRoot;
      const ref = fs.existsSync(this.auditHeadDir) ? "HEAD" : this.auditBranch;
      const { stdout } = await this.execGit(["rev-parse", ref], targetDir);
      return stdout.trim();
    } catch {
      return null;
    }
  }

  public async removeWorktree(taskId: string): Promise<void> {
    const taskWorktreePath = path.join(this.worktreeDir, taskId);
    const taskBranch = `wet-task-${taskId}`;

    this.unlinkDependencyDirectories(taskWorktreePath);

    try {
      await this.execGit(["worktree", "remove", "--force", taskWorktreePath]);
    } catch {
      // Worktree might not exist or might already be removed
    }

    if (fs.existsSync(taskWorktreePath)) {
      try {
        this.unlinkDependencyDirectories(taskWorktreePath);
        fs.rmSync(taskWorktreePath, { recursive: true, force: true });
      } catch {
        // Ignore fs removal errors
      }
    }

    try {
      await this.execGit(["branch", "-D", taskBranch]);
    } catch {
      // Branch might not exist
    }

    try {
      await this.execGit(["worktree", "prune"]);
    } catch {
      // Ignore prune errors
    }
  }

  public async cleanupAll(): Promise<void> {
    logger.info("Cleaning up all wet worktrees and temporary branches...");
    try {
      const { stdout } = await this.execGit(["worktree", "list", "--porcelain"]);
      const lines = stdout.split("\n");
      for (const line of lines) {
        const wtPath = line.startsWith("worktree ") ? line.slice("worktree ".length).trim() : "";
        // Only wet's own worktrees (inside this repository's .wet directory)
        if (wtPath && this.isInsideWetDir(wtPath)) {
          this.unlinkDependencyDirectories(wtPath);
          try {
            await this.execGit(["worktree", "remove", "--force", wtPath]);
          } catch {
            // Ignore
          }
        }
      }
      await this.execGit(["worktree", "prune"]);
    } catch {
      // Ignore
    }

    try {
      const { stdout: branches } = await this.execGit(["branch", "--list", "wet-task-*"]);
      for (const b of branches.split("\n")) {
        const branchName = b.replace("*", "").trim();
        if (branchName) {
          try {
            await this.execGit(["branch", "-D", branchName]);
          } catch {
            // Ignore
          }
        }
      }
    } catch {
      // Ignore
    }
  }

  private isInsideWetDir(target: string): boolean {
    const real = (p: string): string => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const wetDir = real(path.join(this.repoRoot, ".wet"));
    const relative = path.relative(wetDir, real(target));
    return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
  }

  public async getDiff(worktreePath: string): Promise<string> {
    const excludes = this.excludePathspecs(worktreePath);
    // Intent-to-add makes brand new files show up in the diff as well
    await this.execGit(["add", "-N", "--", ".", ...excludes], worktreePath).catch(() => {});
    const { stdout } = await this.execGit(["diff", "HEAD", "--", ".", ...excludes], worktreePath);
    return stdout;
  }

  private acquireMutex(): Promise<() => void> {
    let releaseFunc: () => void = () => {};
    const nextPromise = new Promise<void>((resolve) => {
      releaseFunc = resolve;
    });

    const currentPromise = this.integrationMutex;
    this.integrationMutex = this.integrationMutex.then(() => nextPromise);

    return currentPromise.then(() => releaseFunc);
  }
}
