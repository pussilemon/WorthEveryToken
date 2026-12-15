import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * Resolves where a provider CLI keeps its local state. Multi-account launchers (for example the
 * Omarchy agent-account dispatcher) point the CLI at another home through an environment variable
 * that only the launched process sees, so wet asks the same helper the launcher uses.
 */
const HOME_ENV: Record<string, string> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME"
};

const cache = new Map<string, string | null>();

function accountHomeFromHelper(provider: string): string | null {
  if (cache.has(provider)) return cache.get(provider) ?? null;
  let resolved: string | null = null;
  try {
    const out = execFileSync("omarchy-agent-account-home", [provider], {
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf-8"
    }).trim();
    if (out && fs.existsSync(out)) resolved = out;
  } catch {
    // Helper not installed: the default home applies
  }
  cache.set(provider, resolved);
  return resolved;
}

export function resetProviderHomeCache(): void {
  cache.clear();
}

/** Directory holding the provider's sessions/logs (e.g. ~/.claude, ~/.codex). */
export function getProviderHome(provider: "claude" | "codex"): string {
  const envVar = HOME_ENV[provider]!;
  const fromEnv = process.env[envVar];
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv);
  return accountHomeFromHelper(provider) ?? path.join(os.homedir(), `.${provider}`);
}

/** Claude Code's main config file: ~/.claude.json, or <CLAUDE_CONFIG_DIR>/.claude.json for other accounts. */
export function getClaudeConfigFile(): string {
  const fromEnv = process.env.CLAUDE_CONFIG_DIR;
  const custom = fromEnv && fromEnv.trim() ? path.resolve(fromEnv) : accountHomeFromHelper("claude");
  if (custom) {
    const inside = path.join(custom, ".claude.json");
    if (fs.existsSync(inside)) return inside;
  }
  return path.join(os.homedir(), ".claude.json");
}

/** Where agy (Antigravity CLI) keeps its history and conversations. */
export function getAgyHome(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
}
