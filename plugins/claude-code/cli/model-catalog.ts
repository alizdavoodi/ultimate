import type { Model } from "@earendil-works/pi-roam/v1";
import { EFFORT_LEVELS, isEffort, type Effort } from "./native-types.ts";

export const PROVIDER_ID = "claude-code";
export const API_ID = "claude-code-stream-json";

export type ClaudeCodeModel = Model<typeof API_ID>;

export interface DiscoveredClaudeModel {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: Effort[];
  supportsAdaptiveThinking?: boolean;
  supportsThinkingOff?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
}

export interface ThinkingCapabilities {
  readonly adaptive: boolean;
  readonly disabled: boolean;
  readonly effort: boolean;
  readonly unspecified: boolean;
  readonly markers: boolean;
  readonly resolvedId?: string;
  readonly levels?: readonly Effort[];
}

interface AnthropicCompatFlags {
  supportsMidConvoEffort?: boolean;
  supportsMidConvoToolChanges?: boolean;
  forceAdaptiveThinking?: boolean;
}

// pi-ai's Anthropic definitions, given by whoever loaded that provider (`setAnthropicModels`).
const BUILTIN_ANTHROPIC_MODELS: Record<string, Model<"anthropic-messages">> = {};

export function setAnthropicModels(models: readonly Model<"anthropic-messages">[]): void {
  for (const model of models) BUILTIN_ANTHROPIC_MODELS[model.id] = model;
  // The API refuses `thinking: disabled` for it from Claude Code, which pi-ai's definition doesn't say.
  const sonnet = BUILTIN_ANTHROPIC_MODELS["claude-sonnet-5"];
  if (sonnet) BUILTIN_ANTHROPIC_MODELS[sonnet.id] = { ...sonnet, thinkingLevelMap: { ...sonnet.thinkingLevelMap, off: null } };
  for (const info of FALLBACK_DISCOVERY) modelFromDiscovery(info);
}
const NATIVE_ROUTE_BY_ID = new Map<string, string>();
const NATIVE_TOOL_CHANGES_BY_ID = new Map<string, boolean>();
const THINKING_CAPABILITIES_BY_ID = new Map<string, ThinkingCapabilities>();

const FALLBACK_DISCOVERY: DiscoveredClaudeModel[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-5[1m]",
    displayName: "Default (recommended)",
    description: "Opus 5.5 with 1M context · Best for everyday, complex tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsAutoMode: true,
  },
  {
    value: "opus[1m]",
    resolvedModel: "claude-opus-5-5[1m]",
    displayName: "Opus (1M context)",
    description: "Opus 5.5 with 1M context · Best for everyday, complex tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsAutoMode: true,
  },
  {
    value: "claude-fable-5-1[1m]",
    resolvedModel: "claude-fable-5-1",
    displayName: "Fable",
    description: "Fable 5.1 · Most capable for the hardest and longest-running tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5",
    displayName: "Sonnet",
    description: "Sonnet 5 · Efficient for routine tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
  },
  {
    value: "haiku",
    resolvedModel: "claude-haiku-4-5-20251001",
    displayName: "Haiku",
    description: "Haiku 4.5 · Fastest for quick answers",
  },
];

const ALIASES: Record<string, string> = {
  sonnet: "claude-sonnet-5",
  haiku: "claude-haiku-4-5-20251001",
  "claude-haiku-4-5": "claude-haiku-4-5-20251001",
  opus: "claude-opus-5-5",
  fable: "claude-fable-5-1",
};

function withoutContextSuffix(model: string): string {
  return model.replace(/\[1m\]$/u, "");
}

export function canonicalModelId(info: DiscoveredClaudeModel): string {
  if (info.value === "default") return "default";
  return withoutContextSuffix(info.resolvedModel || ALIASES[withoutContextSuffix(info.value)] || info.value);
}

function rankOrderedLevels(levels: readonly Effort[] | undefined): readonly Effort[] | undefined {
  if (!levels?.length) return undefined;
  const present = new Set(levels.filter(isEffort));
  const ordered = EFFORT_LEVELS.filter((level) => present.has(level));
  return ordered.length > 0 ? ordered : undefined;
}

/** Clamp an effort level to the model's supported list using pi-ai's rank rule (first at or above, else highest below). */
export function clampEffort(requested: Effort, levels?: readonly Effort[]): Effort {
  if (!levels || levels.length === 0 || levels.includes(requested)) return requested;
  const targetRank = EFFORT_LEVELS.indexOf(requested);
  const atOrAbove = EFFORT_LEVELS.slice(targetRank).find((level) => levels.includes(level));
  if (atOrAbove) return atOrAbove;
  const below = EFFORT_LEVELS.slice(0, targetRank).reverse().find((level) => levels.includes(level));
  return below ?? levels[0]!;
}

/** The newest model pi-ai knows of `id`'s family (`claude-opus-…`): what a newer one most likely has. */
function newestOfFamily(id: string): Model<"anthropic-messages"> | undefined {
  const family = /^claude-[a-z]+-/u.exec(id)?.[0];
  if (!family) return undefined;
  return Object.values(BUILTIN_ANTHROPIC_MODELS)
    .filter((model) => model.id.startsWith(family))
    .sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }))[0];
}

/** "Claude Opus 5.6" for `claude-opus-5-6`, as pi-ai names its models. */
function nameOf(id: string): string {
  const [, family = "", version = ""] = /^claude-([a-z]+)-(\d+(?:-\d{1,2}(?!\d))?)/u.exec(id) ?? [];
  return family ? `Claude ${family[0]!.toUpperCase()}${family.slice(1)} ${version.replace("-", ".")}` : id;
}

function applyThinkingCapabilities(
  model: ClaudeCodeModel,
  info: DiscoveredClaudeModel,
  caps: ThinkingCapabilities,
): ClaudeCodeModel {
  const reasoning = model.reasoning || caps.adaptive || caps.effort;
  const baseMap = model.thinkingLevelMap ? { ...model.thinkingLevelMap } : undefined;
  let thinkingLevelMap: Record<string, string | null> | undefined = baseMap ? { ...baseMap } : undefined;

  if (caps.effort && caps.levels) {
    const map: Record<string, string | null> = thinkingLevelMap ? { ...thinkingLevelMap } : {};
    for (const level of EFFORT_LEVELS) {
      map[level] = caps.levels.includes(level) ? level : null;
    }
    const baseDisabledMinimal = baseMap?.minimal === null;
    map.minimal = caps.levels.includes("low") && !baseDisabledMinimal ? "low" : null;
    thinkingLevelMap = map;
  }

  if (reasoning) {
    if (!caps.disabled) {
      thinkingLevelMap = { ...thinkingLevelMap, off: null };
    } else if (info.supportsThinkingOff === true && thinkingLevelMap && "off" in thinkingLevelMap) {
      const { off: _off, ...rest } = thinkingLevelMap;
      thinkingLevelMap = Object.keys(rest).length > 0 ? rest : undefined;
    }
  }

  return {
    ...model,
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap: thinkingLevelMap as ClaudeCodeModel["thinkingLevelMap"] } : {}),
  };
}

function fallbackModel(info: DiscoveredClaudeModel, id: string): ClaudeCodeModel {
  return {
    id,
    name: `${info.displayName} (Claude Code)`,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://claude-code",
    reasoning: info.supportsAdaptiveThinking === true || info.supportsEffort === true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: /\b1M context\b/iu.test(info.description) ? 1_000_000 : 200_000,
    maxTokens: 64_000,
  };
}

function fromBuiltin(info: DiscoveredClaudeModel, id: string, builtin: Model<"anthropic-messages">): ClaudeCodeModel {
  const {
    api: _api,
    provider: _provider,
    baseUrl: _baseUrl,
    compat: _compat,
    promptCache: _promptCache,
    ...metadata
  } = builtin;
  return {
    ...metadata,
    id,
    name: id === "default" ? `Default (${builtin.name})` : builtin.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://claude-code",
  };
}

function capabilitiesFromBuiltin(
  builtin: Model<"anthropic-messages"> | undefined,
  info?: DiscoveredClaudeModel,
): ThinkingCapabilities {
  const compat = builtin?.compat as AnthropicCompatFlags | undefined;
  const markers = compat?.supportsMidConvoEffort === true;
  const levels = rankOrderedLevels(info?.supportedEffortLevels);
  const adaptive = info?.supportsAdaptiveThinking ?? (markers || compat?.forceAdaptiveThinking === true);
  const unspecified = info === undefined ? true : info.supportsEffort === undefined;
  const effort = info?.supportsEffort ?? (levels !== undefined || adaptive || markers);
  // Explicit discovery `supportsThinkingOff` wins; otherwise marker-capable and unknown adaptive models forbid `off`.
  const disabled =
    info?.supportsThinkingOff ??
    (markers ? false : builtin ? builtin.thinkingLevelMap?.off !== null : !adaptive);
  const resolvedId = info?.resolvedModel ? withoutContextSuffix(info.resolvedModel) : undefined;
  return {
    adaptive,
    disabled,
    effort,
    unspecified,
    markers,
    ...(resolvedId !== undefined && { resolvedId }),
    ...(levels !== undefined && { levels }),
  };
}

/** Convert a Claude Code catalog row into Pi's built-in Anthropic naming and pricing. */
export function modelFromDiscovery(info: DiscoveredClaudeModel): ClaudeCodeModel {
  const id = canonicalModelId(info);
  const builtinId = id === "default" ? withoutContextSuffix(info.resolvedModel || "") : id;
  const known = BUILTIN_ANTHROPIC_MODELS[builtinId];
  // A model newer than pi-ai's list has its family's limits, prices and abilities until pi-ai knows it. An older one, which
  // pi-ai dropped, has not.
  const newest = known ? undefined : newestOfFamily(builtinId);
  const sibling = newest && builtinId.localeCompare(newest.id, "en", { numeric: true }) > 0 ? newest : undefined;
  const builtin = known ?? (sibling && { ...sibling, name: nameOf(builtinId) });
  const compat = builtin?.compat as AnthropicCompatFlags | undefined;
  const caps = capabilitiesFromBuiltin(builtin, info);
  NATIVE_ROUTE_BY_ID.set(id, info.value);
  NATIVE_TOOL_CHANGES_BY_ID.set(id, compat?.supportsMidConvoToolChanges === true);
  THINKING_CAPABILITIES_BY_ID.set(id, caps);
  return applyThinkingCapabilities(builtin ? fromBuiltin(info, id, builtin) : fallbackModel(info, id), info, caps);
}

export function nativeModel(model: string): string {
  const direct = NATIVE_ROUTE_BY_ID.get(model);
  if (direct) return direct;
  if (model === "default") return model;
  const canonical = canonicalRoute(model);
  return model.endsWith("[1m]") ? `${canonical}[1m]` : canonical;
}

function canonicalRoute(model: string): string {
  const withoutSuffix = withoutContextSuffix(model);
  return ALIASES[withoutSuffix] ?? withoutSuffix;
}

/** Snapshot of thinking and effort capabilities for `model`, safe to hold across awaits. */
export function thinkingCapabilities(model: string): ThinkingCapabilities {
  const canonical = canonicalRoute(model);
  const direct = THINKING_CAPABILITIES_BY_ID.get(model) ?? THINKING_CAPABILITIES_BY_ID.get(canonical);
  if (direct) return { ...direct, ...(direct.levels && { levels: [...direct.levels] }) };
  const builtin = BUILTIN_ANTHROPIC_MODELS[canonical];
  if (builtin) return capabilitiesFromBuiltin(builtin);
  // Unknown model without discovery metadata: assume adaptive + effort without claiming marker support.
  return { adaptive: true, disabled: false, effort: true, unspecified: true, markers: false };
}

/** Whether Claude Code reports adaptive thinking for this model. Unknown models are assumed to support it. */
export function supportsAdaptiveThinking(model: string): boolean {
  return thinkingCapabilities(model).adaptive;
}

/** Whether the API accepts `thinking: { type: "disabled" }` for this model. */
export function supportsDisabledThinking(model: string): boolean {
  return thinkingCapabilities(model).disabled;
}

/** Whether Anthropic currently accepts native mid-conversation tool blocks for this route. */
export function supportsNativeToolChanges(model: string): boolean {
  const canonical = canonicalRoute(model);
  return (
    NATIVE_TOOL_CHANGES_BY_ID.get(model) ??
    NATIVE_TOOL_CHANGES_BY_ID.get(canonical) ??
    BUILTIN_ANTHROPIC_MODELS[canonical]?.compat?.supportsMidConvoToolChanges === true
  );
}
