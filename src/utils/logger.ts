import pino from "pino";
import pretty from "pino-pretty";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface LoggerOptions {
  logDir?: string;
  verbose?: boolean;
}

export type ConsoleLogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal" | "silent";

const LEVEL_VALUES: Record<ConsoleLogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Number.POSITIVE_INFINITY
};

/** The log file is moved aside once it reaches this size; one previous file is kept. */
const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024;

function envLevel(): ConsoleLogLevel | null {
  const raw = process.env.WET_LOG_LEVEL?.trim().toLowerCase();
  return raw && raw in LEVEL_VALUES ? (raw as ConsoleLogLevel) : null;
}

let consoleThreshold = LEVEL_VALUES[envLevel() ?? "info"];

/**
 * How much of the log is echoed on the terminal. The log file always receives everything.
 * Quick commands stay quiet (`warn`); long-running ones narrate what they are doing (`info`).
 * An explicit WET_LOG_LEVEL always wins.
 */
export function setConsoleLogLevel(level: ConsoleLogLevel): void {
  consoleThreshold = LEVEL_VALUES[envLevel() ?? level];
}

/** Directory of the log file: WET_LOG_DIR, or `logs/` inside wet's home. */
export function getLogDir(): string {
  if (process.env.WET_LOG_DIR?.trim()) return path.resolve(process.env.WET_LOG_DIR.trim());
  const wetHome = process.env.WET_HOME?.trim() ? path.resolve(process.env.WET_HOME.trim()) : path.join(os.homedir(), ".wet");
  return path.join(wetHome, "logs");
}

function rotateIfLarge(logFilePath: string): void {
  try {
    if (fs.statSync(logFilePath).size >= MAX_LOG_FILE_BYTES) {
      fs.renameSync(logFilePath, `${logFilePath}.1`);
    }
  } catch {
    // No log file yet
  }
}

export function initLogger(options: LoggerOptions = {}) {
  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  if (isTestEnv && !options.logDir && process.env.WET_TEST_LOGS !== "1") {
    return pino({ enabled: false });
  }
  if (options.verbose) consoleThreshold = LEVEL_VALUES.debug;

  // The terminal copy goes to stderr: stdout carries only what a command was asked to print
  // (`wet probe --json | jq` must keep working). Written synchronously, so nothing is lost when
  // a command ends with process.exit().
  const prettyStream = pretty({
    colorize: Boolean(process.stderr.isTTY) && !process.env.NO_COLOR,
    translateTime: "SYS:HH:MM:ss",
    ignore: "pid,hostname",
    singleLine: true,
    // Stack traces belong in the log file: on the terminal the message of an error is enough
    errorLikeObjectKeys: [],
    customPrettifiers: {
      err: (value) => (value && typeof value === "object" && "message" in value ? String(value.message) : String(value))
    },
    destination: 2,
    sync: true
  });
  const consoleStream = {
    write(line: string): void {
      const level = /^\{"level":(\d+)/.exec(line);
      if (!level || Number(level[1]) >= consoleThreshold) prettyStream.write(line);
    }
  };
  const streams: pino.StreamEntry[] = [{ level: "trace", stream: consoleStream }];

  try {
    const logDir = options.logDir ?? getLogDir();
    fs.mkdirSync(logDir, { recursive: true });
    const logFilePath = path.join(logDir, "wet.log");
    rotateIfLarge(logFilePath);
    streams.push({ level: "debug", stream: pino.destination({ dest: logFilePath, sync: true }) });
  } catch {
    // A log directory that cannot be written to must not stop wet from working
  }

  return pino({ level: "trace" }, pino.multistream(streams));
}

export const logger = initLogger();
