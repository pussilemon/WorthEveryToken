import fs from "node:fs";
import path from "node:path";
import type { ProviderId } from "../config/schema.js";
import { getGlobalWetDir } from "../config/global-store.js";
import { logger } from "../utils/logger.js";
import { writeFileAtomic } from "../utils/fs.js";

export interface CalibrationEntry {
  weeklyPctPer5hWave: number;
  primaryPctPerSubWindow?: number;
  primaryPctPerHour?: number;
  avgActiveMinutesPerWave?: number;
  source: "observed" | "preset";
  samples: number;
  lastUpdated: string;
}

export interface CalibrationData {
  rates: Record<string, CalibrationEntry>;
}

export const BUILTIN_PRESETS: Record<string, number> = {
  "claude-pro-20": 13,
  claude_pro: 13,
  "claude-max-100": 12,
  "codex-plus-20": 10,
  "agy-pro": 12,
  "gemini": 14,
  "claude": 12,
  "codex": 10,
  "agy": 12,
  "custom": 10,
  "default": 10
};

/**
 * Where a rate is stored: the provider, or provider/model for a provider with one quota per model
 * group (agy: gemini and claude), whose groups burn at different rates.
 */
export function calibrationKey(provider: ProviderId, model?: string | null): string {
  return model ? `${provider}/${model.toLowerCase()}` : provider;
}

export class CalibrationEngine {
  private readonly calibrationPath: string;

  constructor(customWetDir?: string) {
    const dir = customWetDir ?? getGlobalWetDir();
    this.calibrationPath = path.join(dir, "calibration.json");
  }

  public loadCalibration(): CalibrationData {
    if (!fs.existsSync(this.calibrationPath)) {
      return { rates: {} };
    }
    try {
      const raw = fs.readFileSync(this.calibrationPath, "utf-8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || typeof parsed.rates !== "object") {
        return { rates: {} };
      }
      const cleanRates: Record<string, CalibrationEntry> = {};
      for (const [k, v] of Object.entries(parsed.rates as Record<string, any>)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        if (v && typeof v.weeklyPctPer5hWave === "number" && Number.isFinite(v.weeklyPctPer5hWave) && v.weeklyPctPer5hWave > 0) {
          cleanRates[k] = v as CalibrationEntry;
        }
      }
      return { rates: cleanRates };
    } catch (err) {
      logger.debug({ err }, "Could not read calibration.json, using defaults");
      return { rates: {} };
    }
  }

  public saveCalibration(data: CalibrationData): void {
    try {
      writeFileAtomic(this.calibrationPath, JSON.stringify(data, null, 2));
    } catch (err) {
      logger.warn({ err }, "Failed to write calibration.json");
    }
  }

  /**
   * How many points of the primary (cycle) quota one full sub-window burns. Measured on this
   * machine when possible, otherwise a conservative preset for the provider / plan.
   */
  public getRateForProvider(
    provider: ProviderId,
    tier = "auto",
    model?: string | null
  ): { rate: number; source: "observed" | "preset"; pctPerHour?: number; samples: number } {
    const entry = this.loadCalibration().rates[calibrationKey(provider, model)];
    // How fast the agent really burns is measured on its own, even before the window ratio is known
    const pctPerHour =
      entry && typeof entry.primaryPctPerHour === "number" && entry.primaryPctPerHour > 0 ? { pctPerHour: entry.primaryPctPerHour } : {};
    if (entry && entry.source === "observed") {
      return { rate: entry.weeklyPctPer5hWave, source: "observed", samples: entry.samples, ...pctPerHour };
    }

    const preset =
      (tier !== "auto" ? BUILTIN_PRESETS[tier] : undefined) ?? BUILTIN_PRESETS[provider] ?? BUILTIN_PRESETS["default"]!;
    return { rate: preset, source: "preset", samples: 0, ...pctPerHour };
  }

  /**
   * Feeds how fast the agent burned the cycle quota during a wave: `pctAfter - pctBefore` points in
   * `activeHours` of work. Only the hourly rate changes; the window ratio is measured passively.
   */
  public recordHourlyBurn(params: {
    provider: ProviderId;
    model?: string | null;
    pctBefore: number;
    pctAfter: number;
    activeHours: number;
    emaAlpha?: number;
  }): number | null {
    const delta = params.pctAfter - params.pctBefore;
    // Too short or too little to say anything
    if (!(params.activeHours >= 0.3) || !(delta >= 1)) return null;
    const observed = delta / params.activeHours;
    if (!Number.isFinite(observed) || observed > 100) return null;

    const alpha = params.emaAlpha ?? 0.4;
    const key = calibrationKey(params.provider, params.model);
    const calib = this.loadCalibration();
    const existing = calib.rates[key];
    const previous = existing?.primaryPctPerHour;
    const pctPerHour = Number((previous ? alpha * observed + (1 - alpha) * previous : observed).toFixed(2));
    calib.rates[key] = existing
      ? { ...existing, primaryPctPerHour: pctPerHour, lastUpdated: new Date().toISOString() }
      : {
          // No window ratio measured yet: the preset stands in for it and stays marked as a preset
          weeklyPctPer5hWave: BUILTIN_PRESETS[params.provider] ?? BUILTIN_PRESETS["default"]!,
          primaryPctPerHour: pctPerHour,
          source: "preset",
          samples: 0,
          lastUpdated: new Date().toISOString()
        };
    this.saveCalibration(calib);
    logger.info({ key, observed, pctPerHour }, "Updated the measured hourly burn");
    return pctPerHour;
  }

  /**
   * Feeds one measurement into the moving average: `primaryDeltaPct` points of the primary quota
   * were burned while `subWindowDeltaPct` percent of the sub-window was consumed (100 = a whole
   * window, the default for callers that measured a complete wave).
   */
  public recordObservedWave(params: {
    provider: ProviderId;
    /** The model pool measured, for a provider with one quota per model group */
    model?: string | null;
    weeklyPctBefore: number;
    weeklyPctAfter: number;
    subWindowDeltaPct?: number;
    activeHours?: number;
    emaAlpha?: number;
  }): number | null {
    const { provider, weeklyPctBefore, weeklyPctAfter } = params;
    const alpha = params.emaAlpha ?? 0.4;
    const primaryDelta = weeklyPctAfter - weeklyPctBefore;
    const subDelta = params.subWindowDeltaPct ?? 100;
    if (!(subDelta > 0)) return null;
    const delta = primaryDelta / (subDelta / 100);

    // Discard anomalous or unmeasurable deltas (<= 0.5% or > 60% per window)
    if (!Number.isFinite(delta) || delta <= 0.5 || delta > 60) {
      logger.debug(
        { delta, weeklyPctBefore, weeklyPctAfter, subDelta },
        "Observed delta out of sane calibration bounds (<=0.5% or >60%), ignoring."
      );
      return null;
    }

    const key = calibrationKey(provider, params.model);
    const calib = this.loadCalibration();
    const existing = calib.rates[key];
    const hasObserved = existing && existing.source === "observed";

    const newRate = Number((hasObserved ? alpha * delta + (1 - alpha) * existing.weeklyPctPer5hWave : delta).toFixed(2));
    const samples = hasObserved ? existing.samples + 1 : 1;

    let pctPerHour = existing?.primaryPctPerHour;
    if (params.activeHours && params.activeHours >= 0.3 && primaryDelta >= 1) {
      const observedPerHour = primaryDelta / params.activeHours;
      pctPerHour = Number((pctPerHour ? alpha * observedPerHour + (1 - alpha) * pctPerHour : observedPerHour).toFixed(2));
    }

    calib.rates[key] = {
      weeklyPctPer5hWave: newRate,
      ...(pctPerHour ? { primaryPctPerHour: pctPerHour } : {}),
      source: "observed",
      samples,
      lastUpdated: new Date().toISOString()
    };

    this.saveCalibration(calib);
    logger.info({ key, delta, newRate, samples }, "Updated EMA rate calibration for provider");

    return newRate;
  }
}
