import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { logger } from "../utils/logger.js";
import { getGlobalWetDir, loadGlobalConfig } from "../config/global-store.js";

export interface WatcherServiceStatus {
  installed: boolean;
  method?: "systemd" | "cron";
  active?: boolean;
  details: string;
}

export function getCliPath(): string {
  // 1. Resolve symlinks from process.argv[1] (handles `npm link` binary like ~/.local/bin/wet -> dist/cli.js)
  const scriptPath = process.argv[1];
  if (scriptPath) {
    try {
      const resolved = fs.realpathSync(scriptPath);
      if (resolved.endsWith("cli.js")) {
        return resolved;
      }
      if (resolved.endsWith("cli.ts")) {
        // Running from sources (tsx): the service needs the compiled entry point
        const built = path.resolve(path.dirname(resolved), "../dist/cli.js");
        return fs.existsSync(built) ? built : resolved;
      }
    } catch {
      if (scriptPath.endsWith("cli.js") || scriptPath.endsWith("cli.ts")) {
        return path.resolve(scriptPath);
      }
    }
  }

  // 2. Resolve relative to current module (dist/scheduler/service-installer.js -> dist/cli.js)
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const pkgCli = path.resolve(moduleDir, "../cli.js");
  if (fs.existsSync(pkgCli)) {
    return pkgCli;
  }

  // 3. A checkout that was built but is being run from its sources
  return path.resolve(process.cwd(), "dist/cli.js");
}

/** The entry point the background watcher will run. Throws when wet has not been built. */
function requireBuiltCli(): string {
  const cliPath = getCliPath();
  if (!cliPath.endsWith(".js") || !fs.existsSync(cliPath)) {
    throw new Error(
      `Cannot install the background watcher: the compiled command line was not found (${cliPath}). Build wet first ('pnpm run build') and run this command again.`
    );
  }
  return cliPath;
}

function describeInterval(minutes: number): string {
  return minutes === 1 ? "minute" : `${minutes} minutes`;
}

function configuredInterval(): number {
  try {
    return Math.max(1, Math.floor(loadGlobalConfig().schedule.watcher_interval_minutes));
  } catch {
    return 15;
  }
}

/**
 * Environment the background watcher needs to behave like the shell it was installed from:
 * the PATH that finds the provider CLI, and the variables that relocate wet's or the provider's
 * state. Nothing else is copied (no secrets end up in a unit file).
 */
function serviceEnvironment(): Array<[string, string]> {
  const entries: Array<[string, string]> = [["PATH", process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"]];
  for (const key of ["WET_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
    const value = process.env[key]?.trim();
    if (value) entries.push([key, value]);
  }
  return entries;
}

/**
 * Name of the systemd units and tag of the crontab entry. Every machine-wide directory has a watcher
 * of its own: with one name for all, arming a repository under a second `WET_HOME` (another provider
 * or account) would silently replace the watcher of the first.
 */
export function getWatcherName(): string {
  const home = os.homedir();
  const dir = getGlobalWetDir();
  if (dir === path.join(home, ".wet")) return "wet-watch";
  const relative = path.relative(home, dir);
  const readable = (relative.startsWith("..") ? dir : relative)
    .replace(/^\.wet-/, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `wet-watch-${readable || "home"}`;
}

/** True for the crontab line of this watcher (and not of another one whose name starts the same). */
function isOwnCronLine(line: string): boolean {
  return line.trimEnd().endsWith(`# ${getWatcherName()}`);
}

export async function isSystemdUserAvailable(): Promise<boolean> {
  try {
    await execa("systemctl", ["--user", "show-environment"], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function isLingerEnabled(username?: string): Promise<boolean> {
  const user = username ?? process.env.USER ?? os.userInfo().username;
  try {
    const { stdout } = await execa("loginctl", ["show-user", user, "--property=Linger"]);
    return stdout.includes("Linger=yes");
  } catch {
    return false;
  }
}

export async function installBackgroundWatcher(intervalMinutes?: number): Promise<{
  method: "systemd" | "cron";
  message: string;
  lingerWarning?: string;
}> {
  const globalCfg = loadGlobalConfig();
  const interval = Math.max(1, Math.floor(intervalMinutes ?? globalCfg.schedule.watcher_interval_minutes ?? 15));
  const cliPath = requireBuiltCli();
  const systemdAvailable = await isSystemdUserAvailable();
  const nodePath = process.execPath;
  const username = process.env.USER ?? os.userInfo().username;

  if (systemdAvailable) {
    const userSystemdDir = path.join(os.homedir(), ".config/systemd/user");
    fs.mkdirSync(userSystemdDir, { recursive: true });

    const servicePath = path.join(userSystemdDir, `${getWatcherName()}.service`);
    const timerPath = path.join(userSystemdDir, `${getWatcherName()}.timer`);

    const scheduleRule = interval < 60 && 60 % interval === 0
      ? `OnCalendar=*:0/${interval}`
      : `OnUnitActiveSec=${interval}m`;

    const quoteArg = (p: string) => (/\s/.test(p) ? `"${p}"` : p);
    const environmentLines = serviceEnvironment()
      .map(([key, value]) => `Environment="${key}=${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`)
      .join("\n");

    const serviceContent = `[Unit]
Description=WorthEveryToken Background Watcher
After=network.target

[Service]
Type=oneshot
ExecStart=${quoteArg(nodePath)} ${quoteArg(cliPath)} watch
${environmentLines}
Nice=10
StandardOutput=journal
StandardError=journal
`;

    const timerContent = `[Unit]
Description=Run WorthEveryToken Watcher every ${interval} minutes

[Timer]
OnActiveSec=1m
${scheduleRule}
Persistent=true

[Install]
WantedBy=timers.target
`;

    fs.writeFileSync(servicePath, serviceContent, "utf-8");
    fs.writeFileSync(timerPath, timerContent, "utf-8");

    await execa("systemctl", ["--user", "daemon-reload"]);
    await execa("systemctl", ["--user", "enable", "--now", `${getWatcherName()}.timer`]);

    const linger = await isLingerEnabled(username);
    let lingerWarning: string | undefined;
    if (!linger) {
      lingerWarning = `To keep the timer active after closing your SSH session, run:\n  loginctl enable-linger ${username}`;
    }

    logger.info({ interval }, `Successfully installed ${getWatcherName()} systemd --user timer`);
    return {
      method: "systemd",
      message: `systemd --user timer installed and enabled (runs every ${describeInterval(interval)}).`,
      lingerWarning
    };
  }

  // Fallback to crontab
  const logPath = path.join(getGlobalWetDir(), "watch.log");
  const cronExpr = interval < 60 ? `*/${interval} * * * *` : `0 */${Math.max(1, Math.floor(interval / 60))} * * *`;
  const cronEnv = serviceEnvironment()
    .map(([key, value]) => `${key}='${value.replace(/'/g, "'\\''").replace(/%/g, "\\%")}'`)
    .join(" ");
  const cronLine = `${cronExpr} ${cronEnv} "${nodePath}" "${cliPath}" watch >> "${logPath}" 2>&1 # ${getWatcherName()}`;

  let currentCrontab = "";
  try {
    const { stdout } = await execa("crontab", ["-l"]);
    currentCrontab = stdout;
  } catch {
    // No crontab for user yet
  }

  const lines = currentCrontab.split("\n").filter((l) => !isOwnCronLine(l) && l.trim().length > 0);
  lines.push(cronLine);

  const newCrontab = lines.join("\n") + "\n";
  const proc = execa("crontab", ["-"]);
  proc.stdin?.write(newCrontab);
  proc.stdin?.end();
  await proc;

  logger.info(`Successfully installed ${getWatcherName()} in crontab`);
  return {
    method: "cron",
    message: `Watch job installed in crontab (runs every ${describeInterval(interval)}).`
  };
}

export async function uninstallBackgroundWatcher(): Promise<{ success: boolean; message: string }> {
  let removedAny = false;

  // Try systemd
  const userSystemdDir = path.join(os.homedir(), ".config/systemd/user");
  const timerPath = path.join(userSystemdDir, `${getWatcherName()}.timer`);
  const servicePath = path.join(userSystemdDir, `${getWatcherName()}.service`);

  if (fs.existsSync(timerPath) || fs.existsSync(servicePath)) {
    try {
      await execa("systemctl", ["--user", "disable", "--now", `${getWatcherName()}.timer`]);
    } catch {
      // Ignore
    }
    if (fs.existsSync(timerPath)) fs.unlinkSync(timerPath);
    if (fs.existsSync(servicePath)) fs.unlinkSync(servicePath);
    try {
      await execa("systemctl", ["--user", "daemon-reload"]);
    } catch {
      // Ignore
    }
    removedAny = true;
  }

  // Try crontab
  try {
    const { stdout } = await execa("crontab", ["-l"]);
    if (stdout.split("\n").some(isOwnCronLine)) {
      const filtered = stdout
        .split("\n")
        .filter((l) => !isOwnCronLine(l))
        .join("\n")
        .trim();
      const proc = execa("crontab", ["-"]);
      proc.stdin?.write(filtered ? filtered + "\n" : "");
      proc.stdin?.end();
      await proc;
      removedAny = true;
    }
  } catch {
    // Ignore
  }

  return {
    success: true,
    message: removedAny ? "Background watcher successfully removed." : "No active watcher found."
  };
}

export async function getWatcherStatus(): Promise<WatcherServiceStatus> {
  // Check systemd timer
  try {
    const { stdout } = await execa("systemctl", ["--user", "is-active", `${getWatcherName()}.timer`]);
    if (stdout.trim() === "active") {
      return {
        installed: true,
        method: "systemd",
        active: true,
        details: `systemd --user timer active (every ${describeInterval(configuredInterval())})`
      };
    }
  } catch {
    // Not active or not installed
  }

  // Check crontab
  try {
    const { stdout } = await execa("crontab", ["-l"]);
    if (stdout.split("\n").some(isOwnCronLine)) {
      return {
        installed: true,
        method: "cron",
        active: true,
        details: `Crontab job active (every ${describeInterval(configuredInterval())})`
      };
    }
  } catch {
    // Crontab not found
  }

  return {
    installed: false,
    active: false,
    details: "No background watcher installed"
  };
}
