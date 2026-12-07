import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  getCliPath,
  isSystemdUserAvailable,
  installBackgroundWatcher,
  uninstallBackgroundWatcher,
  getWatcherStatus
} from "../src/scheduler/service-installer.js";

describe("ServiceInstaller (systemd --user, cron fallback, symlink CLI resolution)", () => {
  let tmpHome: string;
  let tmpBin: string;
  let origHome: string | undefined;
  let origPath: string | undefined;
  let origArgv1: string | undefined;

  beforeEach(() => {
    origHome = process.env.HOME;
    origPath = process.env.PATH;
    origArgv1 = process.argv[1];

    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-service-test-"));
    tmpBin = path.join(tmpHome, "mock-bin");
    fs.mkdirSync(tmpBin, { recursive: true });
    process.env.HOME = tmpHome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env.HOME = origHome;
    process.env.PATH = origPath;
    if (origArgv1 !== undefined) {
      process.argv[1] = origArgv1;
    }
    if (fs.existsSync(tmpHome)) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("resolves getCliPath() through npm link symlinks ending in 'wet'", () => {
    const fakeDist = path.join(tmpHome, "repo", "dist");
    fs.mkdirSync(fakeDist, { recursive: true });
    const realCli = path.join(fakeDist, "cli.js");
    fs.writeFileSync(realCli, "#!/usr/bin/env node\n", "utf-8");

    const binLink = path.join(tmpBin, "wet");
    fs.symlinkSync(realCli, binLink);

    process.argv[1] = binLink;
    const resolved = getCliPath();
    expect(resolved).toBe(fs.realpathSync(realCli));
  });

  /** Makes the installer believe wet was started from a built checkout inside the sandbox */
  const pretendBuiltCli = (): string => {
    const dist = path.join(tmpHome, "repo", "dist");
    fs.mkdirSync(dist, { recursive: true });
    const cli = path.join(dist, "cli.js");
    fs.writeFileSync(cli, "#!/usr/bin/env node\n", "utf-8");
    process.argv[1] = cli;
    return fs.realpathSync(cli);
  };

  it("refuses to install a watcher that could not run", async () => {
    // Started from the sources of a checkout that was never built
    const src = path.join(tmpHome, "checkout", "src");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "cli.ts"), "", "utf-8");
    process.argv[1] = path.join(src, "cli.ts");
    await expect(installBackgroundWatcher(15)).rejects.toThrow(/compiled command line was not found .*Build wet first/);
    expect(fs.existsSync(path.join(tmpHome, ".config", "systemd", "user"))).toBe(false);

    // Once it is built, the compiled entry point is what the service runs
    const dist = path.join(tmpHome, "checkout", "dist");
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, "cli.js"), "", "utf-8");
    expect(getCliPath()).toBe(fs.realpathSync(path.join(dist, "cli.js")));
  });

  it("writes a unit that runs like the shell it was installed from", async () => {
    const cli = pretendBuiltCli();
    const mockSystemctl = path.join(tmpBin, "systemctl");
    fs.writeFileSync(mockSystemctl, "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(tmpBin, "loginctl"), '#!/bin/bash\necho "Linger=yes"\n', { mode: 0o755 });
    process.env.PATH = `${tmpBin}:${origPath ?? ""}`;
    const savedEnv = { WET_HOME: process.env.WET_HOME, CODEX_HOME: process.env.CODEX_HOME };
    process.env.WET_HOME = path.join(tmpHome, "my wet home");
    process.env.CODEX_HOME = path.join(tmpHome, "codex 100%");
    try {
      // 25 minutes do not divide the hour: a monotonic timer is used instead of a calendar one
      const result = await installBackgroundWatcher(25);
      expect(result).toMatchObject({ method: "systemd" });
      expect(result.message).toContain("every 25 minutes");
      expect(result.lingerWarning).toBeUndefined();

      const unitDir = path.join(tmpHome, ".config", "systemd", "user");
      const service = fs.readFileSync(path.join(unitDir, "wet-watch.service"), "utf-8");
      expect(service).toContain(`ExecStart=${process.execPath} ${cli} watch`);
      expect(service).toContain("Type=oneshot");
      expect(service).toContain(`Environment="PATH=${tmpBin}:`);
      expect(service).toContain(`Environment="WET_HOME=${path.join(tmpHome, "my wet home")}"`);
      // Percent signs are specifiers in unit files and must be doubled
      expect(service).toContain(`Environment="CODEX_HOME=${path.join(tmpHome, "codex 100%%")}"`);
      expect(service).not.toContain("CLAUDE_CONFIG_DIR");
      const timer = fs.readFileSync(path.join(unitDir, "wet-watch.timer"), "utf-8");
      expect(timer).toContain("OnUnitActiveSec=25m");
      expect(timer).not.toContain("OnCalendar");
      expect(timer).toContain("Persistent=true");
      expect(timer).toContain("WantedBy=timers.target");

      // Without an explicit interval the configured one is used
      await installBackgroundWatcher();
      expect(fs.readFileSync(path.join(unitDir, "wet-watch.timer"), "utf-8")).toContain("OnCalendar=*:0/15");
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("installs, detects status, and uninstalls systemd --user timer with custom interval", async () => {
    pretendBuiltCli();
    const sysLog = path.join(tmpHome, "systemctl.log");
    const mockSystemctl = path.join(tmpBin, "systemctl");
    fs.writeFileSync(
      mockSystemctl,
      `#!/bin/bash
echo "$@" >> "${sysLog}"
if [[ "$*" == *"show-environment"* ]]; then
  exit 0
elif [[ "$*" == *"is-active"* ]]; then
  if [ -f "${tmpHome}/.config/systemd/user/wet-watch.timer" ]; then
    echo "active"
    exit 0
  fi
  exit 3
fi
exit 0
`,
      { mode: 0o755 }
    );

    const mockLoginctl = path.join(tmpBin, "loginctl");
    fs.writeFileSync(
      mockLoginctl,
      `#!/bin/bash
echo "Linger=no"
exit 0
`,
      { mode: 0o755 }
    );

    process.env.PATH = `${tmpBin}:${origPath ?? ""}`;

    expect(await isSystemdUserAvailable()).toBe(true);

    const installRes = await installBackgroundWatcher(10);
    expect(installRes.method).toBe("systemd");
    expect(installRes.message).toContain("every 10 minutes");
    expect(installRes.lingerWarning).toContain("loginctl enable-linger");

    const timerPath = path.join(tmpHome, ".config", "systemd", "user", "wet-watch.timer");
    const servicePath = path.join(tmpHome, ".config", "systemd", "user", "wet-watch.service");
    expect(fs.existsSync(timerPath)).toBe(true);
    expect(fs.existsSync(servicePath)).toBe(true);

    const timerContent = fs.readFileSync(timerPath, "utf-8");
    expect(timerContent).toContain("OnCalendar=*:0/10");

    const status = await getWatcherStatus();
    expect(status.installed).toBe(true);
    expect(status.method).toBe("systemd");
    expect(status.active).toBe(true);

    const uninstallRes = await uninstallBackgroundWatcher();
    expect(uninstallRes.success).toBe(true);
    expect(fs.existsSync(timerPath)).toBe(false);
    expect(fs.existsSync(servicePath)).toBe(false);
  });

  it("falls back to crontab cleanly while preserving existing cron entries", async () => {
    const cli = pretendBuiltCli();
    // Make systemctl unavailable
    const mockSystemctl = path.join(tmpBin, "systemctl");
    fs.writeFileSync(mockSystemctl, "#!/bin/bash\nexit 1\n", { mode: 0o755 });

    const cronStore = path.join(tmpHome, "mock-crontab.txt");
    fs.writeFileSync(cronStore, "0 3 * * * /usr/bin/backup.sh\n", "utf-8");

    const mockCrontab = path.join(tmpBin, "crontab");
    fs.writeFileSync(
      mockCrontab,
      `#!/bin/bash
if [[ "$1" == "-l" ]]; then
  cat "${cronStore}"
  exit 0
elif [[ "$1" == "-" ]]; then
  cat > "${cronStore}"
  exit 0
fi
exit 1
`,
      { mode: 0o755 }
    );

    process.env.PATH = `${tmpBin}:${origPath ?? ""}`;

    const installRes = await installBackgroundWatcher(15);
    expect(installRes.method).toBe("cron");
    expect(installRes.message).toContain("crontab");

    const installedCron = fs.readFileSync(cronStore, "utf-8");
    expect(installedCron).toContain("/usr/bin/backup.sh");
    expect(installedCron).toContain("# wet-watch");
    expect(installedCron).toContain("*/15 * * * *");
    expect(installedCron).toContain(`"${process.execPath}" "${cli}" watch >> `);
    expect(installedCron).toMatch(/ PATH='[^']+' /);
    // Installing twice replaces the entry instead of adding a second one
    await installBackgroundWatcher(30);
    const reinstalled = fs.readFileSync(cronStore, "utf-8");
    expect(reinstalled.match(/# wet-watch/g)).toHaveLength(1);
    expect(reinstalled).toContain("*/30 * * * *");

    const status = await getWatcherStatus();
    expect(status.installed).toBe(true);
    expect(status.method).toBe("cron");

    await uninstallBackgroundWatcher();
    const afterCron = fs.readFileSync(cronStore, "utf-8");
    expect(afterCron).toContain("/usr/bin/backup.sh");
    expect(afterCron).not.toContain("# wet-watch");
  });
});
