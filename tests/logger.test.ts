import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getLogDir, initLogger, setConsoleLogLevel } from "../src/utils/logger.js";
import { removeDir } from "./helpers.js";

describe("logging", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const entries = (file = path.join(dir, "wet.log")) =>
    fs
      .readFileSync(file, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { level: number; msg: string; [key: string]: unknown });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-logger-"));
    for (const key of ["WET_LOG_DIR", "WET_HOME", "WET_LOG_LEVEL"]) saved[key] = process.env[key];
    // Nothing on the test runner's terminal
    setConsoleLogLevel("silent");
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setConsoleLogLevel("info");
    removeDir(dir);
  });

  it("writes everything to the log file, whatever the terminal shows", () => {
    const logger = initLogger({ logDir: dir });
    logger.debug({ taskId: "T-001" }, "a detail");
    logger.info("progress");
    logger.warn({ err: new Error("boom") }, "a problem");
    logger.trace("too fine to keep");

    const written = entries();
    expect(written.map((e) => [e.level, e.msg])).toEqual([
      [20, "a detail"],
      [30, "progress"],
      [40, "a problem"]
    ]);
    expect(written[0]).toMatchObject({ taskId: "T-001" });
    // The file keeps the whole error, stack included
    expect(written[2]!.err).toMatchObject({ type: "Error", message: "boom" });
    expect(String((written[2]!.err as { stack: string }).stack)).toContain("logger.test.ts");
  });

  it("appends to an existing log and sets a large one aside", () => {
    const logFile = path.join(dir, "wet.log");
    fs.writeFileSync(logFile, `${JSON.stringify({ level: 30, msg: "from an earlier run" })}\n`);
    initLogger({ logDir: dir }).info("from this run");
    expect(entries().map((e) => e.msg)).toEqual(["from an earlier run", "from this run"]);
    expect(fs.existsSync(`${logFile}.1`)).toBe(false);

    // Five megabytes later the file is moved aside (one previous file is kept, the older one is replaced)
    fs.writeFileSync(`${logFile}.1`, "an even older log\n");
    fs.writeFileSync(logFile, `${"x".repeat(5 * 1024 * 1024)}\n`);
    initLogger({ logDir: dir }).info("fresh file");
    expect(entries().map((e) => e.msg)).toEqual(["fresh file"]);
    expect(fs.statSync(`${logFile}.1`).size).toBeGreaterThan(5 * 1024 * 1024);
  });

  it("keeps working when the log directory cannot be used", () => {
    const blocked = path.join(dir, "not-a-directory");
    fs.writeFileSync(blocked, "a file where the directory should be");
    const logger = initLogger({ logDir: blocked });
    expect(() => logger.info("still alive")).not.toThrow();
    expect(fs.readFileSync(blocked, "utf-8")).toBe("a file where the directory should be");
  });

  it("stays silent inside the test suite unless a directory is given", () => {
    const logger = initLogger();
    logger.error("nothing happens");
    expect(logger.isLevelEnabled("fatal")).toBe(false);
  });

  it("finds its directory from the environment", () => {
    delete process.env.WET_LOG_DIR;
    delete process.env.WET_HOME;
    expect(getLogDir()).toBe(path.join(os.homedir(), ".wet", "logs"));
    process.env.WET_HOME = path.join(dir, "home");
    expect(getLogDir()).toBe(path.join(dir, "home", "logs"));
    process.env.WET_LOG_DIR = path.join(dir, "elsewhere");
    expect(getLogDir()).toBe(path.join(dir, "elsewhere"));
  });
});
