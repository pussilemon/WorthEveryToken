import pino from "pino";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface LoggerOptions {
  logDir?: string;
  verbose?: boolean;
}

export function initLogger(options: LoggerOptions = {}) {
  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  if (isTestEnv && !options.logDir && process.env.WET_TEST_LOGS !== "1") {
    return pino({ enabled: false });
  }

  const logDir = options.logDir ?? process.env.WET_LOG_DIR ?? path.join(os.homedir(), ".wet", "logs");
  const verbose = options.verbose ?? false;
  const level = verbose ? "debug" : (process.env.WET_LOG_LEVEL ?? "info");

  try {
    fs.mkdirSync(logDir, { recursive: true });
  } catch {
    // Ignore error if directory already exists
  }

  const logFilePath = path.join(logDir, "wet.log");

  return pino({
    level,
    transport: {
      targets: [
        {
          target: "pino-pretty",
          options: {
            colorize: true,
            translateTime: "HH:MM:ss Z",
            ignore: "pid,hostname"
          },
          level
        },
        {
          target: "pino/file",
          options: { destination: logFilePath, mkdir: true },
          level: "debug"
        }
      ]
    }
  });
}

export const logger = initLogger();
