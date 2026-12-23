import * as p from "@clack/prompts";
import { discoverAgyModels, splitAgyModelId } from "../adapters/agy-adapter.js";
import type { UsageSnapshot } from "../adapters/agent-adapter.js";
import { getAdapter } from "../adapters/registry.js";
import type { WetConfig, WetGlobalConfig } from "../config/schema.js";
import { classifyTopology, poolForModel } from "../scheduler/quota-topology.js";

type Effort = WetGlobalConfig["reasoning_effort"];

const EFFORTS: Array<{ value: Effort; label: string }> = [
  { value: "max", label: "max (best results, burns quota fastest)" },
  { value: "xhigh", label: "xhigh" },
  { value: "high", label: "high" },
  { value: "medium", label: "medium" },
  { value: "low", label: "low" }
];

interface Machine {
  globalConfig: WetGlobalConfig;
  projectConfig?: WetConfig;
  usage?: UsageSnapshot | null;
}

/** The models the provider's CLI knows. agy names each one once per effort: here they are listed without it. */
async function listModels({ globalConfig, projectConfig }: Machine): Promise<string[]> {
  if (globalConfig.provider === "claude") return ["opus", "sonnet", "haiku"];
  if (globalConfig.provider !== "agy") return [];
  const ids = await discoverAgyModels(projectConfig?.agy?.binary);
  return [...new Set(ids.map((id) => splitAgyModelId(id).base))];
}

/** Which quota pays for a model, when the provider has one per group of models. */
function quotaHint(model: string, usage: UsageSnapshot | null | undefined): string | undefined {
  if (!usage) return undefined;
  const topology = classifyTopology(usage.buckets);
  if (topology.type !== "MULTI_BUCKET_CASCADE") return undefined;
  const primary = poolForModel(topology, model)?.primary;
  if (!primary) return undefined;
  const state = primary.resetAt === null && primary.usedPct === 0 ? "not used yet" : `${Math.round(primary.usedPct)}% used`;
  return `quota of ${primary.group ?? primary.model}, ${state}`;
}

/** Asks for the model. Null when it was cancelled. */
export async function chooseModel(machine: Machine): Promise<string | null> {
  const { globalConfig, usage } = machine;
  const current = globalConfig.model_override;
  const s = p.spinner();
  s.start(`Looking for the models of ${globalConfig.provider}...`);
  const models = await listModels(machine);
  s.stop(models.length > 0 ? `Found ${models.length} models.` : "This CLI does not list its models: type a model name or keep 'auto'.");

  const chosen =
    models.length > 0
      ? await p.select({
          message: "Which model?",
          options: [
            { value: "auto", label: "auto", hint: "always the provider's best model that has quota left" },
            ...models.map((model) => ({ value: model, label: model, hint: quotaHint(model, usage) })),
            ...(current !== "auto" && !models.includes(current) ? [{ value: current, label: current, hint: "the current one" }] : [])
          ],
          initialValue: current,
          maxItems: 12
        })
      : await p.text({
          message: "Model name ('auto' lets the CLI use its default):",
          initialValue: current,
          validate: (value) => (typeof value === "string" && value.trim().length > 0 ? undefined : "Enter a model name or 'auto'")
        });
  return p.isCancel(chosen) ? null : String(chosen).trim();
}

/** Asks for the reasoning effort. Null when it was cancelled. */
export async function chooseEffort(current: Effort): Promise<Effort | null> {
  const effort = await p.select({ message: "Reasoning effort for audits and tasks:", options: EFFORTS, initialValue: current });
  return p.isCancel(effort) ? null : effort;
}

/** The step of the first setup: the best there is with one Enter, or a choice. Null when it was cancelled. */
export async function chooseModelAndEffort(
  machine: Machine & { step: string }
): Promise<Pick<WetGlobalConfig, "model_override" | "reasoning_effort"> | null> {
  const { globalConfig, projectConfig, step } = machine;
  const best = { model_override: "auto", reasoning_effort: "max" as const };
  const isBest = globalConfig.model_override === best.model_override && globalConfig.reasoning_effort === best.reasoning_effort;
  const top = getAdapter(globalConfig.provider, { ...globalConfig, ...best }, projectConfig).getTopModelProfile({ ...globalConfig, ...best }).model;
  const choice = await p.select({
    message: `${step} — Which model does the work?`,
    options: [
      ...(isBest ? [] : [{ value: "keep", label: `Keep ${globalConfig.model_override}, effort ${globalConfig.reasoning_effort}` }]),
      { value: "best", label: "The best one, at its highest effort", hint: `recommended${top && !["auto", "default"].includes(top) ? `: ${top}` : ""}` },
      { value: "choose", label: "Let me choose", hint: "model and reasoning effort" }
    ],
    initialValue: isBest ? "best" : "keep"
  });
  if (p.isCancel(choice)) return null;
  if (choice === "best") return best;
  if (choice === "keep") return { model_override: globalConfig.model_override, reasoning_effort: globalConfig.reasoning_effort };
  const model_override = await chooseModel(machine);
  if (model_override === null) return null;
  const reasoning_effort = await chooseEffort(globalConfig.reasoning_effort);
  return reasoning_effort === null ? null : { model_override, reasoning_effort };
}
