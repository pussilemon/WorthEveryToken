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
        binary: projectConfig?.codex?.binary,
        defaultModel: overrideModel
      });
    }
    case "agy": {
      return new AgyAdapter({
        binary: projectConfig?.agy?.binary,
        usePty: projectConfig?.agy?.use_pty,
        extraArgs: projectConfig?.agy?.extra_args,
        wallClockTimeoutSec: projectConfig?.limits?.task_timeout_sec ?? timeoutSec
      });
    }
    case "gemini": {
      return new GeminiAdapter({
        binary: projectConfig?.gemini?.binary,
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
