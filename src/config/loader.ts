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

/** Choices made in the menu: private to this machine, hidden from Git, stronger than `wet.config.yaml`. */
export function getLocalConfigPath(repoRoot: string): string {
  return path.join(getWetDir(repoRoot), "config.yaml");
}

type RawConfig = Record<string, any>;

/** Reads one configuration file ({} when there is none). A mistake in it is reported with the name of the file. */
function readConfigFile(file: string): RawConfig {
  if (!fs.existsSync(file)) return {};
  let parsed: any;
  try {
    parsed = yaml.parse(fs.readFileSync(file, "utf-8"));
  } catch (err: any) {
    throw new Error(`Cannot read ${file}: ${err?.message ?? String(err)}`);
  }
  // An invalid project config is an error, not a reason to run with defaults nobody asked for
  const result = ConfigSchema.safeParse(parsed ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Invalid ${file}: ${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "unknown error"}`);
  }
  return parsed ?? {};
}

const isSection = (value: unknown): value is RawConfig => typeof value === "object" && value !== null && !Array.isArray(value);

/** `over` wins key by key; a list is replaced as a whole. */
function mergeConfig(base: RawConfig, over: RawConfig): RawConfig {
  const merged = { ...base };
  for (const [key, value] of Object.entries(over)) {
    merged[key] = isSection(value) && isSection(merged[key]) ? mergeConfig(merged[key], value) : value;
  }
  return merged;
}

/**
 * The configuration of a repository: `wet.config.yaml`, then what was chosen in the menu
 * (`.wet/config.yaml`), then the defaults. Accepts the repository or the path of its file.
 */
export function loadConfig(configPathOrDir = "wet.config.yaml"): WetConfig {
  const resolved = path.resolve(configPathOrDir);
  const isDirectory = fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory() ?? false;
  const targetRoot = isDirectory ? resolved : path.dirname(resolved);

  const shared = readConfigFile(isDirectory ? path.join(resolved, "wet.config.yaml") : resolved);
  const local = readConfigFile(getLocalConfigPath(targetRoot));
  const merged = mergeConfig(shared, local);
  // A private choice may protect more than the project's file does, never less
  const protectedPaths = [...(shared.project?.protected_paths ?? []), ...(local.project?.protected_paths ?? [])];
  if (protectedPaths.length > 0) merged.project = { ...merged.project, protected_paths: [...new Set(protectedPaths)] };

  const config = ConfigSchema.parse(merged);
  if (!path.isAbsolute(config.project.root)) {
    config.project.root = path.resolve(targetRoot, config.project.root);
  }
  if (config.quality_gates.commands.length === 0 && config.quality_gates.auto_detect) {
    config.quality_gates.commands = autoDetectQualityGates(config.project.root);
  }
  return config;
}

/** What was chosen in the menu for this repository ({} when nothing was). */
export function loadLocalConfig(repoRoot: string): RawConfig {
  return readConfigFile(getLocalConfigPath(repoRoot));
}

/** Changes the private configuration of a repository. The keys that are not named stay as they are. */
export function saveLocalConfig(repoRoot: string, change: RawConfig): void {
  const file = getLocalConfigPath(repoRoot);
  const merged = mergeConfig(loadLocalConfig(repoRoot), change);
  ConfigSchema.parse(merged);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header =
    "# What was chosen in the menu of `wet` for this repository, on this machine only.\n" +
    "# It takes the place of the same keys of wet.config.yaml (protected_paths are added to them).\n";
  writeFileAtomic(file, header + yaml.stringify(merged));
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
