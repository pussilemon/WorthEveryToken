import type { ProviderId, WetConfig, WetGlobalConfig } from "../config/schema.js";
import type { AgentAdapter } from "./agent-adapter.js";
import { ClaudeAdapter } from "./claude-adapter.js";
import { CodexAdapter } from "./codex-adapter.js";
import { AgyAdapter } from "./agy-adapter.js";
import { GeminiAdapter } from "./gemini-adapter.js";
import { CustomAdapter } from "./custom-adapter.js";

export function getAdapter(
  provider: ProviderId,
  config?: WetGlobalConfig,
  projectConfig?: WetConfig
): AgentAdapter {
  const overrideModel =
    config?.model_override && config.model_override !== "auto" ? config.model_override : undefined;
  const timeoutSec = config?.execution?.task_timeout_sec;

  switch (provider) {
    case "claude": {
      return new ClaudeAdapter({
        binary: projectConfig?.claude?.binary,
        defaultModel: overrideModel ?? projectConfig?.claude?.model,
        auditModel: overrideModel ?? projectConfig?.claude?.audit_model
      });
    }
    case "codex": {
      return new CodexAdapter({
        defaultModel: overrideModel
      });
    }
    case "agy": {
      return new AgyAdapter({
        binary: projectConfig?.agy?.binary,
        usePty: projectConfig?.agy?.use_pty,
        disableSlowMcp: projectConfig?.agy?.disable_slow_mcp,
        extraArgs: projectConfig?.agy?.extra_args,
        wallClockTimeoutSec: projectConfig?.limits?.agy_wall_clock_timeout_sec ?? timeoutSec,
        silenceWatchdogSec: projectConfig?.limits?.agy_silence_watchdog_sec ?? config?.execution?.silence_watchdog_sec
      });
    }
    case "gemini": {
      return new GeminiAdapter({
        defaultModel: overrideModel,
        timeoutSec
      });
    }
    case "custom": {
      return new CustomAdapter(config?.custom_provider);
    }
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unsupported provider: ${_exhaustive}`);
    }
  }
}
