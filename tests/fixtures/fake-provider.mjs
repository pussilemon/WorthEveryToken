#!/usr/bin/env node
// A scriptable stand-in for an AI coding CLI, used by the end-to-end tests.
// It keeps a quota that is consumed by every run, answers audits from a script and edits files
// in the worktree it is started in. State lives in the JSON file named by FAKE_PROVIDER_STATE.
import fs from "node:fs";
import path from "node:path";

const statePath = process.env.FAKE_PROVIDER_STATE;
if (!statePath) {
  console.error("FAKE_PROVIDER_STATE is not set");
  process.exit(2);
}
const [mode, prompt = ""] = process.argv.slice(2);
const now = Date.now();

const load = () => JSON.parse(fs.readFileSync(statePath, "utf-8"));
const save = (state) => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

function formatIn(ms) {
  const totalMin = Math.max(1, Math.round(ms / 60_000));
  return `${Math.floor(totalMin / 1440)}d ${Math.floor((totalMin % 1440) / 60)}h ${totalMin % 60}m`;
}

function rollWindows(state) {
  if (state.subResetAtMs && now >= state.subResetAtMs) {
    state.subUsedPct = 0;
    state.subResetAtMs = now + (state.windowMinutes ?? 300) * 60_000;
  }
}

function burn(state) {
  state.subUsedPct = Math.min(100, state.subUsedPct + (state.burn?.sub ?? 0));
  state.weeklyUsedPct = Math.min(100, state.weeklyUsedPct + (state.burn?.weekly ?? 0));
}

function rateLimited(state) {
  if (state.weeklyUsedPct >= 100) {
    return `Error: weekly limit reached. Resets in ${formatIn(state.weeklyResetAtMs - now)}`;
  }
  if (state.subUsedPct >= 100) {
    return `Error: 5-hour limit reached. Resets in ${formatIn(state.subResetAtMs - now)}`;
  }
  return null;
}

const state = load();
rollWindows(state);

if (mode === "--version") {
  console.log("fake-provider 1.0.0");
  process.exit(0);
}

if (mode === "usage") {
  if (state.usageUnavailable) {
    console.log("usage is not available");
  } else {
    console.log(`5-hour limit: ${state.subUsedPct}% used · Resets in ${formatIn(state.subResetAtMs - now)}`);
    console.log(`Weekly limit: ${state.weeklyUsedPct}% used · Resets in ${formatIn(state.weeklyResetAtMs - now)}`);
  }
  save(state);
  process.exit(0);
}

state.runs = state.runs ?? [];
const limit = rateLimited(state);
if (limit) {
  state.runs.push({ mode, at: now, result: "rate_limited" });
  save(state);
  console.error(limit);
  process.exit(1);
}

if (mode === "audit") {
  const index = state.auditCalls ?? 0;
  state.auditCalls = index + 1;
  const answer = (state.audits ?? [])[index] ?? { tasks: [], suggestions: [] };
  const lens = (prompt.match(/## This pass: ([^\n(]+)/) ?? [])[1]?.trim() ?? "?";
  state.runs.push({ mode, at: now, lens, cwd: process.cwd() });
  burn(state);
  save(state);
  if (answer === "garbage") {
    console.log("I looked at the project and it seems fine to me.");
    process.exit(0);
  }
  console.log("Audit finished.");
  console.log(`<WET_BACKLOG_JSON>\n${JSON.stringify(answer, null, 2)}\n</WET_BACKLOG_JSON>`);
  console.log(`<WET_FIX_PLAN_MD>\n${(answer.tasks ?? []).map((t) => `- ${t.title}`).join("\n")}\n</WET_FIX_PLAN_MD>`);
  console.log('<WET_EXIT_SIGNAL status="DONE"/>');
  process.exit(0);
}

if (mode === "exec") {
  const isRepair = prompt.startsWith("A quality gate failed");
  const taskId = (prompt.match(/\*\*ID:\*\*\s*(T-\d+)/) ?? prompt.match(/applying task (T-\d+)/) ?? [])[1] ?? "T-000";
  const title = (prompt.match(/\*\*Title:\*\*\s*([^\n]+)/) ?? [])[1]?.trim() ?? "";
  const targets = ((prompt.match(/\*\*Target Files:\*\*\s*([^\n]+)/) ?? [])[1] ?? "")
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
  const behaviors = state.behaviors ?? {};
  const behavior = isRepair ? (behaviors[`${taskId}:repair`] ?? "fix") : (behaviors[title] ?? behaviors[taskId] ?? "edit");
  state.runs.push({ mode: isRepair ? "repair" : "exec", at: now, taskId, behavior, cwd: process.cwd(), pid: process.pid });
  burn(state);
  save(state);

  const write = (file, content) => {
    const full = path.join(process.cwd(), file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  const append = (file, line) => {
    const full = path.join(process.cwd(), file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.appendFileSync(full, line);
  };
  const done = (files, summary) => {
    console.log(`<WET_DIGEST>\n${JSON.stringify({ files_changed: files, summary, tests_added: 1, risks: [] })}\n</WET_DIGEST>`);
    console.log('<WET_EXIT_SIGNAL status="DONE"/>');
    process.exit(0);
  };

  if (isRepair) {
    if (behavior === "fix") {
      // Put the broken module back in working order
      write("src/math.js", "exports.add = (a, b) => a + b;\n// repaired by fake provider\n");
      console.log('<WET_EXIT_SIGNAL status="DONE"/>');
      process.exit(0);
    }
    console.log("I could not find the cause.");
    console.log('<WET_EXIT_SIGNAL status="DONE"/>');
    process.exit(0);
  }

  switch (behavior) {
    case "blocked":
      console.log('<WET_EXIT_SIGNAL status="BLOCKED" reason="False positive: the code is already correct"/>');
      process.exit(0);
      break;
    case "fail":
      console.error("Something went wrong inside the agent");
      process.exit(1);
      break;
    case "break-tests":
      write("src/math.js", "exports.add = () => 0;\n");
      done(["src/math.js"], "Changed add()");
      break;
    case "no-marker":
      for (const file of targets) append(file, `// improved by ${taskId}\n`);
      console.log("All done, I changed the files.");
      process.exit(0);
      break;
    case "no-changes":
      done([], "Nothing to change");
      break;
    case "slow":
      // A task that takes a while: gives a test the time to act while the wave is running
      await new Promise((resolve) => setTimeout(resolve, state.slowMs ?? 3000));
      for (const file of targets) append(file, `// improved by ${taskId}\n`);
      done(targets, `Applied ${taskId}`);
      break;
    case "pause":
    case "disarm": {
      // The user runs `wet pause` / `wet disarm` in another terminal while this task is running
      for (const file of targets) append(file, `// improved by ${taskId}\n`);
      const machineStatePath = path.join(process.env.WET_HOME, "state.json");
      const machineState = JSON.parse(fs.readFileSync(machineStatePath, "utf-8"));
      if (behavior === "pause") machineState.activeProject.status = "paused";
      else machineState.activeProject = null;
      fs.writeFileSync(machineStatePath, JSON.stringify(machineState, null, 2));
      done(targets, `Applied ${taskId}`);
      break;
    }
    default:
      for (const file of targets) append(file, `// improved by ${taskId}\n`);
      done(targets, `Applied ${taskId}`);
  }
}

console.error(`Unknown mode: ${mode}`);
process.exit(2);
