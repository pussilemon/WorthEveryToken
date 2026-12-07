import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { CalibrationEngine, BUILTIN_PRESETS } from "../src/scheduler/calibration-engine.js";
import { removeDir } from "./helpers.js";

describe("CalibrationEngine", () => {
  let dir: string;
  let engine: CalibrationEngine;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-calib-test-"));
    engine = new CalibrationEngine(dir);
  });
  afterEach(() => removeDir(dir));

  it("starts from a preset for the plan, then the provider, then a generic default", () => {
    expect(engine.getRateForProvider("claude", "claude_pro")).toEqual({ rate: 13, source: "preset", samples: 0 });
    expect(engine.getRateForProvider("claude", "claude-max-100")).toEqual({ rate: 12, source: "preset", samples: 0 });
    expect(engine.getRateForProvider("claude", "some-unknown-plan").rate).toBe(BUILTIN_PRESETS["claude"]);
    expect(engine.getRateForProvider("agy").rate).toBe(12);
    expect(engine.getRateForProvider("gemini").rate).toBe(14);
    expect(engine.getRateForProvider("custom", "auto")).toEqual({ rate: 10, source: "preset", samples: 0 });
  });

  it("replaces the preset with the first measurement and then averages", () => {
    expect(engine.recordObservedWave({ provider: "agy", weeklyPctBefore: 10, weeklyPctAfter: 20 })).toBe(10);
    expect(engine.getRateForProvider("agy", "agy-pro")).toEqual({ rate: 10, source: "observed", samples: 1 });

    // EMA with alpha 0.4: 0.4 * 20 + 0.6 * 10
    expect(engine.recordObservedWave({ provider: "agy", weeklyPctBefore: 20, weeklyPctAfter: 40 })).toBe(14);
    expect(engine.getRateForProvider("agy")).toEqual({ rate: 14, source: "observed", samples: 2 });

    expect(engine.recordObservedWave({ provider: "agy", weeklyPctBefore: 0, weeklyPctAfter: 14, emaAlpha: 1 })).toBe(14);
    // Other providers are unaffected
    expect(engine.getRateForProvider("claude").source).toBe("preset");
  });

  it("scales a partial window up to a whole one", () => {
    // 6.5 points of the week for half a window: a full window is worth 13
    expect(engine.recordObservedWave({ provider: "claude", weeklyPctBefore: 10, weeklyPctAfter: 16.5, subWindowDeltaPct: 50 })).toBe(13);
    expect(engine.recordObservedWave({ provider: "codex", weeklyPctBefore: 10, weeklyPctAfter: 12, subWindowDeltaPct: 0 })).toBeNull();
    expect(engine.recordObservedWave({ provider: "codex", weeklyPctBefore: 10, weeklyPctAfter: 12, subWindowDeltaPct: -5 })).toBeNull();
  });

  it("discards measurements that cannot be right", () => {
    expect(engine.recordObservedWave({ provider: "claude", weeklyPctBefore: 10, weeklyPctAfter: 10.3 })).toBeNull();
    expect(engine.recordObservedWave({ provider: "claude", weeklyPctBefore: 10, weeklyPctAfter: 5 })).toBeNull();
    expect(engine.recordObservedWave({ provider: "claude", weeklyPctBefore: 10, weeklyPctAfter: 80 })).toBeNull();
    expect(engine.recordObservedWave({ provider: "claude", weeklyPctBefore: Number.NaN, weeklyPctAfter: 20 })).toBeNull();
    expect(engine.getRateForProvider("claude").source).toBe("preset");
    expect(fs.existsSync(path.join(dir, "calibration.json"))).toBe(false);
  });

  it("learns the hourly burn of a continuous session for plans without a rolling window", () => {
    engine.recordObservedWave({ provider: "custom", weeklyPctBefore: 10, weeklyPctAfter: 30, activeHours: 4 });
    expect(engine.getRateForProvider("custom")).toMatchObject({ source: "observed", pctPerHour: 5 });
    // Too short or too small to tell anything about the hourly rate
    engine.recordObservedWave({ provider: "gemini", weeklyPctBefore: 10, weeklyPctAfter: 20, activeHours: 0.1 });
    expect(engine.getRateForProvider("gemini").pctPerHour).toBeUndefined();
  });

  it("survives a corrupted or hostile calibration file", () => {
    const file = path.join(dir, "calibration.json");
    fs.writeFileSync(file, "{ not json", "utf-8");
    expect(engine.getRateForProvider("claude").source).toBe("preset");

    fs.writeFileSync(file, JSON.stringify({ rates: "nope" }), "utf-8");
    expect(engine.loadCalibration()).toEqual({ rates: {} });

    fs.writeFileSync(
      file,
      JSON.stringify({
        rates: {
          __proto__: { weeklyPctPer5hWave: 50, source: "observed", samples: 1 },
          claude: { weeklyPctPer5hWave: -3, source: "observed", samples: 1 },
          agy: { weeklyPctPer5hWave: "NaN", source: "observed", samples: 1 },
          codex: { weeklyPctPer5hWave: 11, source: "observed", samples: 4, lastUpdated: "2026-12-01T00:00:00.000Z" }
        }
      }),
      "utf-8"
    );
    expect(Object.keys(engine.loadCalibration().rates)).toEqual(["codex"]);
    expect(engine.getRateForProvider("claude").source).toBe("preset");
    expect(engine.getRateForProvider("codex")).toEqual({ rate: 11, source: "observed", samples: 4 });

    // A new measurement repairs the file
    engine.recordObservedWave({ provider: "claude", weeklyPctBefore: 0, weeklyPctAfter: 12 });
    expect(JSON.parse(fs.readFileSync(file, "utf-8")).rates.claude.weeklyPctPer5hWave).toBe(12);
  });
});
