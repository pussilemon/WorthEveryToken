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

  try {
    const raw = fs.readFileSync(configFile, "utf-8");
    const parsed = yaml.parse(raw);
    const config = ConfigSchema.parse(parsed ?? {});
    if (!path.isAbsolute(config.project.root)) {
      config.project.root = path.resolve(targetRoot, config.project.root);
    }
    const hasExplicitCommands = Array.isArray(parsed?.quality_gates?.commands);
    if (!hasExplicitCommands && config.quality_gates.auto_detect) {
      const detected = autoDetectQualityGates(config.project.root);
      if (detected.length > 0) {
        config.quality_gates.commands = detected;
      }
    }
    return config;
  } catch {
    const defaultConfig = ConfigSchema.parse({});
    defaultConfig.project.root = targetRoot;
    if (defaultConfig.quality_gates.auto_detect) {
      defaultConfig.quality_gates.commands = autoDetectQualityGates(targetRoot);
    }
    return defaultConfig;
  }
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

      if (scripts.typecheck) {
        gates.push({ name: "typecheck", cmd: `${pm} run typecheck` });
      }
      if (scripts.lint) {
        gates.push({ name: "lint", cmd: `${pm} run lint` });
      }
      if (scripts.test) {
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

  if (gates.length === 0) {
    const pm = fs.existsSync(path.join(projectRoot, "pnpm-lock.yaml"))
      ? "pnpm"
      : fs.existsSync(path.join(projectRoot, "yarn.lock"))
        ? "yarn"
        : "npm";
    gates.push(
      { name: "typecheck", cmd: `${pm} run typecheck` },
      { name: "lint", cmd: `${pm} run lint` },
      { name: "test", cmd: `${pm} test` }
    );
  }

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
