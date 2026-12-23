import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import yaml from "yaml";
import { loadConfig, getWetDir, autoDetectQualityGates, compilePrompt, loadBacklog, resolvePromptPath,
  quarantineBacklog,
  archiveBacklog,
  getLocalConfigPath,
  loadLocalConfig,
  saveLocalConfig
} from "../src/config/loader.js";

describe("ConfigLoader & Path Resolution (Anti-EISDIR & cwd Independence)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-config-test-"));
  });

  afterEach(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("should safely load config when passing a directory without wet.config.yaml (no EISDIR)", () => {
    // Calling loadConfig directly on a directory
    const config = loadConfig(tmpDir);

    expect(config).toBeDefined();
    expect(config.project.root).toBe(path.resolve(tmpDir));
    expect(config.project.base_branch).toBe("auto");
    // Nothing to detect in an empty directory: no invented commands
    expect(config.quality_gates.commands).toEqual([]);
  });

  it("should load wet.config.yaml inside directory when passing directory path", () => {
    const configFilePath = path.join(tmpDir, "wet.config.yaml");
    const customConfig = {
      project: {
        root: ".",
        base_branch: "develop"
      },
      limits: {
        max_total_tasks: 42
      }
    };
    fs.writeFileSync(configFilePath, yaml.stringify(customConfig), "utf-8");

    const config = loadConfig(tmpDir);

    expect(config).toBeDefined();
    expect(config.project.root).toBe(path.resolve(tmpDir));
    expect(config.project.base_branch).toBe("develop");
    expect(config.limits.max_total_tasks).toBe(42);
  });

  it("puts what was chosen in the menu over the project's file, without touching it", () => {
    const shared = path.join(tmpDir, "wet.config.yaml");
    const text = "project:\n  base_branch: develop\n  protected_paths: [legal.html]\nwork:\n  focus: [bugs, tests]\n  instructions: Shared note\nquality_gates:\n  commands:\n    - { name: test, cmd: make test }\n";
    fs.writeFileSync(shared, text);
    expect(loadConfig(tmpDir).work).toEqual({ focus: ["bugs", "tests"], autonomy: "safe", paths: [], instructions: "Shared note" });

    saveLocalConfig(tmpDir, { work: { focus: ["design"], autonomy: "bold" }, project: { protected_paths: ["secrets/", "legal.html"] } });
    const config = loadConfig(tmpDir);
    expect(config.work).toEqual({ focus: ["design"], autonomy: "bold", paths: [], instructions: "Shared note" });
    // Protection only grows; what was not chosen stays as the project wants it
    expect(config.project).toMatchObject({ base_branch: "develop", protected_paths: ["legal.html", "secrets/"] });
    expect(config.quality_gates.commands).toEqual([{ name: "test", cmd: "make test" }]);
    expect(fs.readFileSync(shared, "utf-8")).toBe(text);

    // The next choice changes only what it names
    saveLocalConfig(tmpDir, { work: { autonomy: "report" } });
    expect(loadLocalConfig(tmpDir)).toEqual({ work: { focus: ["design"], autonomy: "report" }, project: { protected_paths: ["secrets/", "legal.html"] } });
    expect(loadConfig(shared).work.autonomy).toBe("report");
  });

  it("names the file a mistake is in", () => {
    fs.mkdirSync(path.join(tmpDir, ".wet"));
    fs.writeFileSync(getLocalConfigPath(tmpDir), "work:\n  autonomy: yolo\n");
    expect(() => loadConfig(tmpDir)).toThrow(`Invalid ${getLocalConfigPath(tmpDir)}: work.autonomy`);
    expect(() => saveLocalConfig(tmpDir, { work: { autonomy: "safe" } })).toThrow("work.autonomy");
    fs.writeFileSync(getLocalConfigPath(tmpDir), "");
    fs.writeFileSync(path.join(tmpDir, "wet.config.yaml"), "work:\n  focus: colours\n");
    expect(() => loadConfig(tmpDir)).toThrow(`Invalid ${path.join(tmpDir, "wet.config.yaml")}: work.focus`);
  });

  it("should preserve absolute project.root if specified in wet.config.yaml", () => {
    const customRoot = path.join(os.tmpdir(), "some-custom-absolute-root");
    const configFilePath = path.join(tmpDir, "wet.config.yaml");
    const customConfig = {
      project: {
        root: customRoot
      }
    };
    fs.writeFileSync(configFilePath, yaml.stringify(customConfig), "utf-8");

    const config = loadConfig(tmpDir);
    expect(config.project.root).toBe(customRoot);
  });

  it("should correctly resolve getWetDir to absolute path inside repoRoot regardless of cwd", () => {
    const resolvedWetDir = getWetDir(tmpDir);
    expect(resolvedWetDir).toBe(path.resolve(tmpDir, ".wet"));
    expect(path.isAbsolute(resolvedWetDir)).toBe(true);
  });

  it("should auto-detect Python quality gates when pyproject.toml is present and wet.config.yaml is absent", () => {
    fs.writeFileSync(path.join(tmpDir, "pyproject.toml"), '[project]\nname = "my-python-app"\n', "utf-8");

    const config = loadConfig(tmpDir);
    expect(config.quality_gates.commands).toEqual([
      { name: "lint", cmd: "ruff check ." },
      { name: "typecheck", cmd: "mypy ." },
      { name: "test", cmd: "pytest" }
    ]);
  });

  it("should auto-detect Go and Rust quality gates and prefer local .venv Python binaries when present", () => {
    const goDir = path.join(tmpDir, "go-proj");
    fs.mkdirSync(goDir, { recursive: true });
    fs.writeFileSync(path.join(goDir, "go.mod"), "module example.com/app\n", "utf-8");
    expect(autoDetectQualityGates(goDir)).toEqual([
      { name: "vet", cmd: "go vet ./..." },
      { name: "test", cmd: "go test ./..." }
    ]);

    const rustDir = path.join(tmpDir, "rust-proj");
    fs.mkdirSync(rustDir, { recursive: true });
    fs.writeFileSync(path.join(rustDir, "Cargo.toml"), '[package]\nname = "app"\n', "utf-8");
    expect(autoDetectQualityGates(rustDir)).toEqual([
      { name: "check", cmd: "cargo check" },
      { name: "test", cmd: "cargo test" }
    ]);

    const pyVenvDir = path.join(tmpDir, "py-venv");
    fs.mkdirSync(path.join(pyVenvDir, ".venv", "bin"), { recursive: true });
    fs.writeFileSync(path.join(pyVenvDir, "pyproject.toml"), '[project]\nname = "py"\n', "utf-8");
    fs.writeFileSync(path.join(pyVenvDir, ".venv", "bin", "pytest"), "#!/bin/sh\n", { mode: 0o755 });
    expect(autoDetectQualityGates(pyVenvDir).find((g) => g.name === "test")?.cmd).toBe(".venv/bin/pytest");
  });

  it("should safely compile prompts containing $& / $$ without corruption and handle corrupt tasks.json", () => {
    const tplPath = path.join(tmpDir, "tpl.md");
    fs.writeFileSync(tplPath, "Diff:\n{{GIT_DIFF}}\nId: {{TASK_ID}}", "utf-8");
    const compiled = compilePrompt(tplPath, {
      GIT_DIFF: "+ const price = '$$100' + '$&' + '{{TASK_ID}}';",
      TASK_ID: "T-007"
    });
    expect(compiled).toContain("$$100");
    expect(compiled).toContain("$&");
    expect(compiled).toContain("{{TASK_ID}}"); // single-pass guarantees GIT_DIFF value isn't re-substituted
    expect(compiled).toContain("Id: T-007");

    const corruptBacklogPath = path.join(tmpDir, "tasks.json");
    fs.writeFileSync(corruptBacklogPath, "{ invalid json truncated...", "utf-8");
    expect(loadBacklog(corruptBacklogPath)).toBeNull();
  });

  it("preserves explicit quality_gates.commands in wet.config.yaml even when auto_detect is omitted", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "app", scripts: { test: "vitest run", typecheck: "tsc --noEmit" } }),
      "utf-8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "wet.config.yaml"),
      yaml.stringify({
        quality_gates: {
          commands: [{ name: "custom-check", cmd: "echo explicit-gate" }]
        }
      }),
      "utf-8"
    );

    const cfg = loadConfig(tmpDir);
    expect(cfg.quality_gates.commands).toEqual([{ name: "custom-check", cmd: "echo explicit-gate" }]);
  });

  it("resolves package prompts even when process.cwd() points outside the repository", () => {
    const prevCwd = process.cwd();
    try {
      process.chdir(tmpDir);
      const resolved = resolvePromptPath("prompts/phase2-execute.md");
      expect(fs.existsSync(resolved)).toBe(true);
      expect(resolved).toContain(path.join("prompts", "phase2-execute.md"));
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("refuses an invalid or unreadable wet.config.yaml instead of silently using defaults", () => {
    const configFile = path.join(tmpDir, "wet.config.yaml");
    fs.writeFileSync(configFile, yaml.stringify({ limits: { max_total_tasks: "many" } }), "utf-8");
    expect(() => loadConfig(tmpDir)).toThrow(/Invalid .*wet\.config\.yaml: limits\.max_total_tasks/);

    fs.writeFileSync(configFile, "project: [unclosed", "utf-8");
    expect(() => loadConfig(tmpDir)).toThrow(/Cannot read .*wet\.config\.yaml/);

    // An empty file is a valid "all defaults" configuration
    fs.writeFileSync(configFile, "", "utf-8");
    expect(loadConfig(tmpDir).project.audit_branch_prefix).toBe("ai-weekend-audit");
  });

  it("detects only the Node checks that really exist", () => {
    const write = (pkg: unknown, extra: Record<string, string> = {}) => {
      const dir = fs.mkdtempSync(path.join(tmpDir, "node-"));
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg), "utf-8");
      for (const [name, content] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), content, "utf-8");
      return dir;
    };

    // The placeholder left by `npm init` always fails: not a gate
    expect(autoDetectQualityGates(write({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }))).toEqual([]);
    expect(autoDetectQualityGates(write({ name: "no-scripts" }))).toEqual([]);

    expect(
      autoDetectQualityGates(write({ scripts: { test: "vitest run", lint: "eslint .", typecheck: "tsc --noEmit" } }, { "pnpm-lock.yaml": "" }))
    ).toEqual([
      { name: "typecheck", cmd: "pnpm run typecheck" },
      { name: "lint", cmd: "pnpm run lint" },
      { name: "test", cmd: "pnpm test" }
    ]);

    // TypeScript without a typecheck script is still type-checked
    expect(
      autoDetectQualityGates(write({ devDependencies: { typescript: "^5" }, scripts: { test: "jest" } }, { "tsconfig.json": "{}", "yarn.lock": "" }))
    ).toEqual([
      { name: "typecheck", cmd: "npx --no-install tsc --noEmit" },
      { name: "test", cmd: "yarn test" }
    ]);
    expect(autoDetectQualityGates(write("not an object" as unknown))).toEqual([]);
  });

  it("sets an unreadable backlog aside and archives the backlog of a finished cycle", () => {
    const wetDir = path.join(tmpDir, ".wet");
    fs.mkdirSync(wetDir, { recursive: true });
    const tasksPath = path.join(wetDir, "tasks.json");

    expect(quarantineBacklog(tasksPath)).toBeNull();
    expect(archiveBacklog(tmpDir)).toBeNull();

    fs.writeFileSync(tasksPath, "{ broken", "utf-8");
    const moved = quarantineBacklog(tasksPath)!;
    expect(path.basename(moved)).toMatch(/^tasks-invalid-.*\.json$/);
    expect(fs.existsSync(tasksPath)).toBe(false);
    expect(fs.readFileSync(moved, "utf-8")).toBe("{ broken");

    fs.writeFileSync(tasksPath, JSON.stringify({ generated_at: new Date().toISOString(), base_branch: "main", audit_branch: "b", tasks: [] }), "utf-8");
    // Backlogs written before suggestions existed still load, with the new fields defaulted
    expect(loadBacklog(tasksPath)).toMatchObject({ suggestions: [], audit_passes: 1, empty_audit_streak: 0, gates_baseline: [] });
    const archived = archiveBacklog(tmpDir)!;
    expect(path.basename(archived)).toMatch(/^tasks-completed-.*\.json$/);
    expect(fs.existsSync(tasksPath)).toBe(false);
  });
});
