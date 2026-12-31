import { createHash } from "node:crypto";
import {
  getInitialSystemMessage,
  renderSystemMessageUpdate,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type SystemMessage,
  type TextContent,
  type Tool,
  type ToolResultMessage,
} from "@earendil-works/pi-roam/v1/worker";
import { clampEffort, type ThinkingCapabilities } from "./model-catalog.ts";
import {
  isEffort,
  isVisibleAnswer,
  lastLeadingEffort,
  type Effort,
  type NativeContentBlock,
  type NativeFrame,
  type NativeMessage,
  type ReplayPlan,
  type ThinkingPlan,
  type TurnThinking,
  type WireState,
} from "./native-types.ts";

export const TOOL_PREFIX = "mcp__pi__";
export const NATIVE_REPLAY_DIAGNOSTIC = "claude-code.native-assistant.v1";
export const NATIVE_TOOL_CHANGES_BETA = "inline-tools-2026-09-15";

const DEFERRED_TOOL_PLACEHOLDER = {
  name: "__pi_deferred_placeholder__",
  description: "Reserved placeholder. Never available. Never call this.",
  input_schema: { type: "object", properties: {}, required: [] },
  defer_loading: true,
};

export interface NativeSystemInjection {
  /** Insert immediately before this zero-based assistant message, or at the request tail. */
  beforeAssistant: number | null;
  content: Array<Record<string, unknown>>;
}

export interface NativeTranscriptPlan {
  requestTools: Array<Record<string, unknown>>;
  systemInjections: NativeSystemInjection[];
}

interface ReplayCarrier {
  version: 1;
  message: NativeMessage;
  projection: AssistantProjection;
  initialSystemMessages?: unknown[];
  /** Measured effective wire effort of this answer (`null` = no effort control; absent = legacy carrier). */
  wireEffort?: Effort | null;
  /** True when this answer was measured with `thinking: { type: "disabled" }`. */
  wireDisabled?: true;
}

interface AssistantProjection {
  text: string;
  toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>;
}

function sanitizeSurrogates(text: string): string {
  return text.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function nativeToolUseId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

/**
 * Like pi-ai's transformMessages: skip aborted or errored assistant turns and
 * their results, and answer any tool call left without a result.
 */
function pairToolCalls(messages: Message[]): Message[] {
  const output: Message[] = [];
  const pending = new Map<string, string>();
  const close = () => {
    for (const [id, name] of pending) {
      output.push({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        content: [{ type: "text", text: "No result provided" }],
        isError: true,
        timestamp: Date.now(),
      });
    }
    pending.clear();
  };
  for (const message of messages) {
    if (message.role === "toolResult") {
      if (pending.delete(message.toolCallId)) output.push(message);
      continue;
    }
    if (message.role !== "system") close();
    if (message.role === "assistant") {
      if (message.stopReason === "error" || message.stopReason === "aborted") continue;
      for (const block of message.content) if (block.type === "toolCall") pending.set(block.id, block.name);
    }
    output.push(message);
  }
  close();
  return output;
}

// Use the same short name in the inventory and replay, independent of tool order.
function wireToolName(name: string): string {
  if (/^[A-Za-z0-9_-]{1,50}$/u.test(name)) return name;
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${name.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 41)}_${digest}`;
}

function withoutContextSuffix(model: string): string {
  return model.replace(/\[1m\]$/u, "");
}

export function prepareMessages(messages: Message[], model: Model<any>, resolvedId?: string): Message[] {
  const toolCallIds = new Map<string, string>();
  // Some providers count their calls anew in each answer. Claude Code drops a call whose ID the history had before.
  const taken = new Set<string>();
  const take = (message: AssistantMessage) => {
    for (const block of message.content) if (block.type === "toolCall") taken.add(block.id);
    return message;
  };
  return pairToolCalls(messages).map((message) => {
    if (message.role === "toolResult") {
      const id = toolCallIds.get(message.toolCallId);
      return id && id !== message.toolCallId ? { ...message, toolCallId: id } : message;
    }
    if (message.role !== "assistant") return message;
    toolCallIds.clear();
    const driftedDefault =
      model.id === "default" &&
      resolvedId !== undefined &&
      typeof message.responseModel === "string" &&
      message.responseModel !== "" &&
      withoutContextSuffix(message.responseModel) !== resolvedId;
    if (
      message.provider === model.provider &&
      message.api === model.api &&
      message.model === model.id &&
      !driftedDefault
    ) {
      return take(message);
    }
    // Reserve original IDs first so a normalized call cannot take a later
    // sibling's valid ID. Result order need not match call order.
    const used = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
    let suffix = 0;
    function distinctToolUseId(raw: string): string {
      const mapped = toolCallIds.get(raw);
      if (mapped !== undefined) return mapped;
      const base = nativeToolUseId(raw);
      let id = base;
      while (taken.has(id) || (id !== raw && used.has(id))) {
        const tail = `_${++suffix}`;
        id = base.slice(0, 64 - tail.length) + tail;
      }
      used.add(id);
      toolCallIds.set(raw, id);
      return id;
    }
    return take({
      ...message,
      diagnostics: message.diagnostics?.filter((item) => item.type !== NATIVE_REPLAY_DIAGNOSTIC),
      content: message.content.flatMap((block): AssistantMessage["content"] => {
        // Like pi-ai, drop thinking from other models: signatures only validate
        // for their own model, and replaying it as text reads as visible reply.
        if (block.type === "thinking") return [];
        if (block.type === "text") return [{ type: "text", text: block.text }];
        const id = distinctToolUseId(block.id);
        const { thoughtSignature, ...toolCall } = block;
        return [{ ...toolCall, id }];
      }),
    });
  });
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function assistantProjection(message: AssistantMessage): AssistantProjection {
  const text = message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  const toolCalls = message.content
    .filter((block) => block.type === "toolCall")
    .map((block) => ({ id: block.id, name: block.name, input: clone(block.arguments) as Record<string, unknown> }));
  return { text, toolCalls };
}

function isReplayCarrier(value: unknown): value is ReplayCarrier {
  if (!value || typeof value !== "object") return false;
  const carrier = value as Partial<ReplayCarrier>;
  return carrier.version === 1 && !!carrier.message && !!carrier.projection;
}

function replayCarrier(message: AssistantMessage): ReplayCarrier | undefined {
  const diagnostic = message.diagnostics?.find((item) => item.type === NATIVE_REPLAY_DIAGNOSTIC);
  const candidate = diagnostic?.details?.carrier;
  return isReplayCarrier(candidate) ? candidate : undefined;
}

function trustedCarrier(message: AssistantMessage): ReplayCarrier | undefined {
  const carrier = replayCarrier(message);
  return carrier && projectionsEqual(assistantProjection(message), carrier.projection) ? carrier : undefined;
}

function validateInitialSystemMessages(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const record = item as Record<string, unknown>;
    if (record.role !== "system") return undefined;
    if (typeof record.content !== "string" && !Array.isArray(record.content)) return undefined;
  }
  return clone(value);
}

function projectionsEqual(left: AssistantProjection, right: AssistantProjection): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function imageBlock(block: ImageContent): Record<string, unknown> {
  return {
    type: "image",
    source: { type: "base64", media_type: block.mimeType, data: block.data },
  };
}

function userContent(content: string | (TextContent | ImageContent)[]): unknown[] {
  // Claude Code drops blank text blocks from user messages, so one kept here
  // would have no counterpart in its request.
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: sanitizeSurrogates(content) }] : [];
  return content
    .filter((block) => block.type !== "text" || block.text.trim())
    .map((block) =>
      block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
    );
}

function toolResultContent(message: ToolResultMessage): string | unknown[] {
  const hasImages = message.content.some((block) => block.type === "image");
  // Claude Code flattens an error tool result to one text string and drops its
  // images, so Pi's blocks would no longer line up with the request it sends.
  if (!hasImages || message.isError) {
    return sanitizeSurrogates(
      message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n"),
    );
  }
  return message.content.map((block) =>
    block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
  );
}

function canonicalAssistantContent(message: AssistantMessage): NativeContentBlock[] {
  const blocks: NativeContentBlock[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text.trim()) {
      blocks.push({ type: "text", text: sanitizeSurrogates(block.text) });
    } else if (block.type === "thinking" && block.thinking.trim() && block.thinkingSignature) {
      if (block.redacted) {
        blocks.push({ type: "redacted_thinking", data: block.thinkingSignature });
      } else {
        blocks.push({
          type: "thinking",
          thinking: sanitizeSurrogates(block.thinking),
          signature: block.thinkingSignature,
        });
      }
    } else if (block.type === "toolCall") {
      blocks.push({
        type: "tool_use",
        id: block.id,
        name: `${TOOL_PREFIX}${wireToolName(block.name)}`,
        input: clone(block.arguments) as Record<string, unknown>,
      });
    }
  }
  return blocks;
}

/**
 * Claude Code leaves an answer that shows nothing (only thinking, blank text or its own placeholder) out of a replayed
 * history and joins the user messages around it, so Pi's history must too. Which ones it leaves out depends on its
 * version; one that Pi never sends lines up with each.
 */
function assistantContent(message: AssistantMessage): NativeContentBlock[] {
  const blocks = nativeAssistantContent(message);
  return isVisibleAnswer(blocks) ? blocks : [];
}

function nativeAssistantContent(message: AssistantMessage): NativeContentBlock[] {
  const trusted = trustedCarrier(message);
  if (trusted) return clone(trusted.message.content);

  // A changed projection must not restore stale signed thinking. For messages
  // produced by this provider without a carrier (for example an old session),
  // canonical signed blocks are still the best available replay.
  if (replayCarrier(message)) {
    return canonicalAssistantContent({
      ...message,
      content: message.content.filter((block) => block.type !== "thinking"),
    });
  }
  return canonicalAssistantContent(message);
}

export function prepareFrames(messages: Message[]): { frames: NativeFrame[]; replay: ReplayPlan } {
  const frames: NativeFrame[] = [];
  const levels: Array<Effort | undefined> = [];
  let initialSystemMessages: unknown[] | undefined;
  let lastDisabled = false;

  for (const message of messages) {
    if (message.role === "system") continue;

    let role: "user" | "assistant";
    let blocks: unknown[];
    let model: string | undefined;

    if (message.role === "user") {
      role = "user";
      blocks = userContent(message.content);
    } else if (message.role === "assistant") {
      role = "assistant";
      blocks = assistantContent(message);
      // Claude Code strips signed thinking from replayed turns whose model it can't confirm.
      // Prefer the model that answered: aliases like "default" can't be confirmed and may move.
      model = message.responseModel ?? message.model;
    } else {
      role = "user";
      blocks = [
        {
          type: "tool_result",
          tool_use_id: message.toolCallId,
          content: toolResultContent(message),
          is_error: message.isError,
        },
      ];
    }

    if (blocks.length === 0) continue;
    if (role === "assistant" && message.role === "assistant") {
      const carrier = trustedCarrier(message);
      if (carrier) {
        if (carrier.initialSystemMessages !== undefined) {
          const valid = validateInitialSystemMessages(carrier.initialSystemMessages);
          if (valid !== undefined) initialSystemMessages = valid;
        }
        if (carrier.wireEffort !== undefined) {
          if (carrier.wireEffort !== null && !isEffort(carrier.wireEffort)) {
            throw new Error(
              "Claude Code history contains an invalid saved effort level. Compact the session or start a new one.",
            );
          }
          levels.push(carrier.wireEffort ?? undefined);
          lastDisabled = carrier.wireDisabled === true;
        } else {
          // Legacy carrier written before wireEffort existed: infer its actual effort from its own saved leading block.
          levels.push(lastLeadingEffort(carrier.initialSystemMessages));
          lastDisabled = false;
        }
      } else {
        levels.push(undefined);
        lastDisabled = false;
      }
    }

    const previous = frames.at(-1);
    if (role === "user" && previous?.type === "user") {
      previous.message.content.push(...blocks);
    } else {
      frames.push({ type: role, message: { role, content: blocks, ...(model && { model }) } });
    }
  }

  const final = frames.at(-1);
  if (!final || final.type !== "user" || final.message.content.length === 0) {
    throw new Error("Claude Code history must end in a non-empty user or tool-result message");
  }

  for (let index = 0; index < frames.length - 1; index++) {
    if (frames[index]?.type === "user") frames[index]!.shouldQuery = false;
  }

  const hasNewInput = (blocks: unknown[]) =>
    blocks.some(
      (block) =>
        !block ||
        typeof block !== "object" ||
        Array.isArray(block) ||
        (block as Record<string, unknown>).type !== "tool_result",
    );

  const toolsOnly = !hasNewInput(final.message.content);
  let topLevelOnlyChain = false;
  if (toolsOnly) {
    let chainStartAssistant: number | null = null;
    let seenNewInput = false;
    let assistantIdx = 0;
    for (const frame of frames) {
      if (frame.type === "user") {
        if (hasNewInput(frame.message.content)) seenNewInput = true;
      } else {
        if (seenNewInput) {
          chainStartAssistant = assistantIdx;
          seenNewInput = false;
        }
        assistantIdx += 1;
      }
    }
    topLevelOnlyChain =
      chainStartAssistant === null ||
      (lastLeadingEffort(initialSystemMessages) === undefined &&
        levels.slice(0, chainStartAssistant + 1).every((level) => level === undefined));
  }
  return {
    frames,
    replay: {
      ...(initialSystemMessages !== undefined && { initialSystemMessages }),
      levels,
      toolsOnly,
      ...(topLevelOnlyChain && { topLevelOnlyChain: true }),
      lastDisabled,
    },
  };
}

function withoutNullVariant(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutNullVariant);
  if (!schema || typeof schema !== "object") return schema;

  const input = schema as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) output[key] = withoutNullVariant(value);

  if (Array.isArray(output.type) && output.type.includes("null")) {
    const remaining = output.type.filter((value) => value !== "null");
    output.type = remaining.length === 1 ? remaining[0] : remaining;
  }

  if (Array.isArray(output.anyOf)) {
    const nonNull = output.anyOf.filter(
      (branch) => !(branch && typeof branch === "object" && (branch as Record<string, unknown>).type === "null"),
    );
    if (nonNull.length === 1 && nonNull.length !== output.anyOf.length) {
      const replacement = nonNull[0];
      delete output.anyOf;
      if (replacement && typeof replacement === "object") Object.assign(output, replacement);
    }
  }
  return output;
}

export function normalizeInputSchema(schema: unknown): Record<string, unknown> {
  const normalized = withoutNullVariant(schema) as Record<string, unknown>;
  for (const key of ["oneOf", "allOf", "anyOf"]) delete normalized[key];
  if (!normalized.type) normalized.type = "object";
  if (normalized.type === "object" && (!normalized.properties || typeof normalized.properties !== "object")) {
    normalized.properties = {};
  }
  return normalized;
}

export interface ToolManifestEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function prepareTools(tools: Tool[]): {
  manifest: ToolManifestEntry[];
  nativeTools: Array<Record<string, unknown>>;
  /** Claude Code wire name (without `TOOL_PREFIX`) to the Pi tool name. */
  piNames: Map<string, string>;
} {
  const piNames = new Map<string, string>();
  const manifest: ToolManifestEntry[] = [];
  const nativeTools: Array<Record<string, unknown>> = [];

  for (const tool of tools) {
    const wireName = wireToolName(tool.name);
    if (piNames.has(wireName)) throw new Error(`Duplicate Claude Code tool name: ${wireName}`);
    piNames.set(wireName, tool.name);
    const schema = normalizeInputSchema(tool.parameters);
    manifest.push({ name: wireName, description: tool.description, inputSchema: schema });
    nativeTools.push({
      name: `${TOOL_PREFIX}${wireName}`,
      description: tool.description,
      input_schema: schema,
    });
  }
  return { manifest, nativeTools, piNames };
}

function nativeSystemBlocks(message: SystemMessage): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  const text = renderSystemMessageUpdate(message);
  if (text) blocks.push({ type: "text", text: sanitizeSurrogates(text) });
  // A tool comes with its definition: one under a name already there replaces it, and needs no removal.
  const added = message.toolsAdded ?? [];
  const redefined = new Set(added.map((tool) => tool.name));
  for (const tool of message.toolsRemoved ?? []) {
    if (redefined.has(tool.name)) continue;
    blocks.push({
      type: "tool_removal",
      tool: { type: "tool_reference", name: `${TOOL_PREFIX}${wireToolName(tool.name)}` },
    });
  }
  for (const definition of prepareTools(added).nativeTools) {
    blocks.push({ type: "tool_addition", tool: { type: "tool_definition", definition } });
  }
  return blocks;
}

/**
 * Build Anthropic's cache-preserving native representation of transcript tool changes.
 * The request's tool list holds the initial tools and the placeholder and never changes; later tools, redefinitions
 * included, arrive at their message. The placeholder keeps deferred-tool prompt scaffolding stable from the start.
 */
export function prepareNativeTranscript(
  messages: Message[],
  supported: boolean,
): NativeTranscriptPlan | undefined {
  const initial = getInitialSystemMessage(messages);
  const initialTools = initial?.toolsAdded ?? [];
  if (!supported || initialTools.length === 0) return undefined;

  const initialNative = prepareTools(initialTools).nativeTools;
  initialNative.at(-1)!.cache_control = { type: "ephemeral", ttl: "1h" };

  const systemInjections: NativeSystemInjection[] = [];
  let pending: Array<Array<Record<string, unknown>>> = [];
  let assistantOrdinal = 0;
  const flush = (beforeAssistant: number | null) => {
    for (const content of pending) systemInjections.push({ beforeAssistant, content });
    pending = [];
  };

  for (let index = 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "system") {
      const blocks = nativeSystemBlocks(message);
      if (blocks.length) pending.push(blocks);
    } else if (message.role === "assistant" && assistantContent(message).length > 0) {
      flush(assistantOrdinal);
      assistantOrdinal += 1;
    }
  }
  flush(null);

  return {
    requestTools: [...initialNative, structuredClone(DEFERRED_TOOL_PLACEHOLDER)],
    systemInjections,
  };
}

function normalizeRequestedEffort(
  model: Model<any>,
  reasoning: NonNullable<SimpleStreamOptions["reasoning"]>,
  levels?: readonly Effort[],
): Effort {
  const mapped = (model.thinkingLevelMap as Record<string, unknown> | undefined)?.[reasoning];
  let desired: Effort;
  if (isEffort(mapped)) {
    desired = mapped;
  } else if (reasoning === "minimal") {
    desired = "low";
  } else if (isEffort(reasoning)) {
    desired = reasoning;
  } else {
    throw new Error(`Unsupported Claude Code thinking level: ${String(reasoning)}`);
  }
  return clampEffort(desired, levels);
}

/** Resolve the desired thinking and effort plan for a request before applying tool-turn deferral. */
export function resolveThinking(
  model: Model<any>,
  capabilities: ThinkingCapabilities,
  options?: SimpleStreamOptions,
): { plan: ThinkingPlan; requested?: Effort | "off" } {
  if (!options?.reasoning) {
    if (capabilities.disabled) return { plan: { kind: "disabled" }, requested: "off" };
    if (capabilities.effort) {
      const lowest = clampEffort("low", capabilities.levels);
      return {
        plan: {
          kind: "effort",
          target: lowest,
          base: lowest,
          adaptive: capabilities.adaptive,
          markers: capabilities.markers,
        },
        requested: lowest,
      };
    }
    return { plan: { kind: "unmanaged", adaptive: capabilities.adaptive } };
  }

  if (capabilities.effort) {
    const target = normalizeRequestedEffort(model, options.reasoning, capabilities.levels);
    const base = clampEffort("low", capabilities.levels);
    return {
      plan: {
        kind: "effort",
        target,
        base,
        adaptive: capabilities.adaptive,
        markers: capabilities.markers,
      },
      requested: target,
    };
  }

  const candidate = capabilities.unspecified
    ? normalizeRequestedEffort(model, options.reasoning, capabilities.levels)
    : undefined;
  return {
    plan: {
      kind: "unmanaged",
      adaptive: capabilities.adaptive,
      ...(candidate !== undefined && { candidate }),
    },
    ...(candidate !== undefined && { requested: candidate }),
  };
}

/** Plan thinking and effort for a turn, deferring mid-tool-chain changes to the next user turn with new input. */
export function planTurn(
  model: Model<any>,
  capabilities: ThinkingCapabilities,
  options: SimpleStreamOptions | undefined,
  replay: ReplayPlan,
): TurnThinking {
  const resolved = resolveThinking(model, capabilities, options);
  if (!replay.toolsOnly) {
    return { plan: resolved.plan, requested: resolved.requested, deferred: false };
  }

  // Anthropic's per-message effort starts at a user turn with new input; a turn holding only `tool_result`
  // blocks does not count as new input, so preserve the in-force effort/mode across tool hops.
  if (replay.lastDisabled && capabilities.disabled) {
    const deferred = resolved.requested !== "off" && resolved.requested !== undefined;
    return { plan: { kind: "disabled" }, requested: resolved.requested, deferred };
  }

  const previous =
    replay.levels.at(-1) ??
    replay.levels.findLast(isEffort) ??
    lastLeadingEffort(replay.initialSystemMessages);

  if (previous !== undefined) {
    if (capabilities.effort) {
      const target = clampEffort(previous, capabilities.levels);
      const base = clampEffort("low", capabilities.levels);
      return {
        plan: {
          kind: "effort",
          target,
          base,
          adaptive: capabilities.adaptive,
          markers: capabilities.markers,
        },
        requested: resolved.requested,
        deferred: resolved.requested !== target,
        ...(replay.topLevelOnlyChain && { topLevelOnly: true }),
      };
    }
    if (capabilities.unspecified && options?.reasoning) {
      return {
        plan: { kind: "unmanaged", adaptive: capabilities.adaptive, candidate: previous },
        requested: resolved.requested,
        deferred: resolved.requested !== previous,
        ...(replay.topLevelOnlyChain && { topLevelOnly: true }),
      };
    }
  } else if (
    resolved.plan.kind === "effort" ||
    (resolved.plan.kind === "unmanaged" && resolved.plan.candidate !== undefined)
  ) {
    // Unknown predecessor on a pure tool-result turn: avoid inventing a mid-tool marker.
    return { plan: resolved.plan, requested: resolved.requested, deferred: false, topLevelOnly: true };
  }

  return { plan: resolved.plan, requested: resolved.requested, deferred: false };
}

export function buildExtraBody(
  nativeTools: Array<Record<string, unknown>>,
  plan: ThinkingPlan,
  options?: SimpleStreamOptions,
): Record<string, unknown> {
  const body: Record<string, unknown> = { tools: nativeTools };
  if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens;

  if (plan.kind === "disabled") {
    body.thinking = { type: "disabled" };
    // Native clear-thinking edits are invalid when thinking is disabled.
    body.context_management = { edits: [] };
  } else if (plan.kind === "effort") {
    if (plan.adaptive) body.thinking = { type: "adaptive", display: "summarized" };
    // Constant base effort keeps launch settings and warm processes stable across effort changes;
    // the relay sets the actual effort on the outgoing request (marker or top-level).
    body.output_config = { effort: plan.base };
  } else if (plan.adaptive) {
    body.thinking = { type: "adaptive", display: "summarized" };
  }
  return body;
}

export function makeReplayDiagnostic(
  message: NativeMessage,
  output: AssistantMessage,
  wire?: WireState,
) {
  return {
    type: NATIVE_REPLAY_DIAGNOSTIC,
    timestamp: Date.now(),
    details: {
      carrier: {
        version: 1,
        message: clone(message),
        projection: assistantProjection(output),
        ...(wire !== undefined && {
          initialSystemMessages: clone(wire.initialSystemMessages),
          wireEffort: wire.effective ?? null,
          ...(wire.disabled && { wireDisabled: true as const }),
        }),
      },
    },
  };
}
