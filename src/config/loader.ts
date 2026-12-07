import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "yaml";
import { ConfigSchema, type WetConfig, type Backlog, BacklogSchema, type QualityGateCommand } from "./schema.js";
import { writeFileAtomic } from "../utils/fs.js";
import { logger } from "../utils/logger.js";

export function getWetDir(repoRoot: string): string {
  return path.resolve(repoRoot, ".wet");
}

export function loadConfig(configPathOrDir = "wet.config.yaml"): WetConfig {
  const resolved = path.resolve(configPathOrDir);
  let configFile = resolved;
  let targetRoot = path.dirname(resolved);

  if (fs.existsSync(resolved)) {
    try {
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) {
        targetRoot = resolved;
        configFile = path.join(resolved, "wet.config.yaml");
      }
    } catch {
      // Ignore
    }
  }

  if (!fs.existsSync(configFile)) {
    const defaultConfig = ConfigSchema.parse({});
    defaultConfig.project.root = targetRoot;
    if (defaultConfig.quality_gates.auto_detect) {
      defaultConfig.quality_gates.commands = autoDetectQualityGates(targetRoot);
    }
    return defaultConfig;
  }

  let parsed: any;
  try {
    parsed = yaml.parse(fs.readFileSync(configFile, "utf-8"));
  } catch (err: any) {
    throw new Error(`Cannot read ${configFile}: ${err?.message ?? String(err)}`);
  }
  // An invalid project config is an error, not a reason to run with defaults nobody asked for
  const result = ConfigSchema.safeParse(parsed ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(
      `Invalid ${configFile}: ${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "unknown error"}`
    );
  }
  const config = result.data;
  if (!path.isAbsolute(config.project.root)) {
    config.project.root = path.resolve(targetRoot, config.project.root);
  }
  const hasExplicitCommands = Array.isArray(parsed?.quality_gates?.commands) && parsed.quality_gates.commands.length > 0;
  if (!hasExplicitCommands && config.quality_gates.auto_detect) {
    config.quality_gates.commands = autoDetectQualityGates(config.project.root);
  }
  return config;
}

export function autoDetectQualityGates(projectRoot: string): QualityGateCommand[] {
  const gates: QualityGateCommand[] = [];

  // 1. Node / TypeScript (package.json)
  const pkgPath = path.join(projectRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      const scripts = pkg.scripts || {};
      const pm = fs.existsSync(path.join(projectRoot, "pnpm-lock.yaml"))
        ? "pnpm"
        : fs.existsSync(path.join(projectRoot, "yarn.lock"))
          ? "yarn"
          : "npm";

      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };

      if (scripts.typecheck) {
        gates.push({ name: "typecheck", cmd: `${pm} run typecheck` });
      } else if (deps.typescript && fs.existsSync(path.join(projectRoot, "tsconfig.json"))) {
        gates.push({ name: "typecheck", cmd: "npx --no-install tsc --noEmit" });
      }
      if (scripts.lint) {
        gates.push({ name: "lint", cmd: `${pm} run lint` });
      }
      // `npm init` leaves a placeholder test script that always fails
      if (typeof scripts.test === "string" && !/no test specified/i.test(scripts.test)) {
        gates.push({ name: "test", cmd: `${pm} test` });
      }
    } catch {
      // Ignore JSON parse errors
    }
  }

  // 2. Python (pyproject.toml)
  const pyprojectPath = path.join(projectRoot, "pyproject.toml");
  if (gates.length === 0 && fs.existsSync(pyprojectPath)) {
    const resolvePyTool = (tool: string): string => {
      for (const venvDir of [".venv", "venv"]) {
        const candidate = path.join(projectRoot, venvDir, "bin", tool);
        if (fs.existsSync(candidate)) {
          return path.posix.join(venvDir, "bin", tool);
        }
      }
      return tool;
    };
    gates.push({ name: "lint", cmd: `${resolvePyTool("ruff")} check .` });
    gates.push({ name: "typecheck", cmd: `${resolvePyTool("mypy")} .` });
    gates.push({ name: "test", cmd: resolvePyTool("pytest") });
  }

  // 3. Go (go.mod)
  const goModPath = path.join(projectRoot, "go.mod");
  if (gates.length === 0 && fs.existsSync(goModPath)) {
    gates.push({ name: "vet", cmd: "go vet ./..." });
    gates.push({ name: "test", cmd: "go test ./..." });
  }

  // 4. Rust (Cargo.toml)
  const cargoTomlPath = path.join(projectRoot, "Cargo.toml");
  if (gates.length === 0 && fs.existsSync(cargoTomlPath)) {
    gates.push({ name: "check", cmd: "cargo check" });
    gates.push({ name: "test", cmd: "cargo test" });
  }

  // No recognised toolchain: no gates. Inventing commands that cannot exist would only make every
  // task fail; the baseline check at the start of a wave also drops gates that fail on untouched code.
  return gates;
}

export function resolvePromptPath(templatePath: string): string {
  if (fs.existsSync(templatePath)) {
    return templatePath;
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const pkgPromptPath = path.resolve(currentDir, "../../", templatePath);
  if (fs.existsSync(pkgPromptPath)) {
    return pkgPromptPath;
  }
  return templatePath;
}

export function compilePrompt(templatePath: string, variables: Record<string, string>): string {
  const resolvedPath = resolvePromptPath(templatePath);
  const content = fs.readFileSync(resolvedPath, "utf-8");
  return content.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key: string) => {
    return Object.prototype.hasOwnProperty.call(variables, key) ? variables[key]! : match;
  });
}

export function saveBacklog(backlogPath: string, backlog: Backlog): void {
  writeFileAtomic(backlogPath, JSON.stringify(backlog, null, 2));
}

/**
 * Moves an unreadable backlog out of the way instead of overwriting it, so nothing is lost.
 * Returns the new location (or null when there was nothing to move).
 */
export function quarantineBacklog(backlogPath: string): string | null {
  if (!fs.existsSync(backlogPath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(path.dirname(backlogPath), `tasks-invalid-${stamp}.json`);
  try {
    fs.renameSync(backlogPath, target);
    return target;
  } catch {
    return null;
  }
}

/** Archives the backlog of a finished cycle so the next cycle starts with a fresh audit. */
export function archiveBacklog(repoRoot: string): string | null {
  const wetDir = getWetDir(repoRoot);
  const tasksPath = path.join(wetDir, "tasks.json");
  if (!fs.existsSync(tasksPath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const archivePath = path.join(wetDir, `tasks-completed-${stamp}.json`);
  fs.renameSync(tasksPath, archivePath);
  return archivePath;
}

export function loadBacklog(backlogPath: string): Backlog | null {
  if (!fs.existsSync(backlogPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(backlogPath, "utf-8");
    const parsed = JSON.parse(raw);
    return BacklogSchema.parse(parsed);
  } catch (err) {
    logger.warn({ backlogPath, err }, "Failed to load or validate backlog JSON");
    return null;
  }
}
