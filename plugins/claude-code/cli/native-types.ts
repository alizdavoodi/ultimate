import type { RateLimitInfo } from "./billing.ts";

export type JsonRecord = Record<string, unknown>;

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export function isEffort(value: unknown): value is Effort {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/** Last valid per-message effort in a leading system message array, if any. */
export function lastLeadingEffort(messages: unknown[] | undefined): Effort | undefined {
  if (!Array.isArray(messages)) return undefined;
  let found: Effort | undefined;
  for (const item of messages) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.role !== "system") continue;
    const config = record.output_config;
    if (config && typeof config === "object" && !Array.isArray(config)) {
      const effort = (config as Record<string, unknown>).effort;
      if (isEffort(effort)) found = effort;
    }
  }
  return found;
}

export type ThinkingPlan =
  | { kind: "disabled" }
  | { kind: "unmanaged"; adaptive: boolean; candidate?: Effort }
  | { kind: "effort"; target: Effort; base: Effort; adaptive: boolean; markers: boolean };

export interface ReplayPlan {
  /** Observed leading system messages (`[]` means observed empty; `undefined` means not observed). */
  initialSystemMessages?: unknown[];
  /** One effective effort slot per visible prepared assistant frame (`undefined` = unknown). */
  levels: Array<Effort | undefined>;
  /** True when the final canonical user frame holds only `tool_result` blocks (no new user input). */
  toolsOnly: boolean;
  /** True when the current tool-result chain started without any leading or prior per-message effort. */
  topLevelOnlyChain?: boolean;
  /** True when the immediately preceding visible assistant was measured with thinking disabled. */
  lastDisabled: boolean;
}

export interface TurnThinking {
  plan: ThinkingPlan;
  requested?: Effort | "off";
  deferred: boolean;
  /** True when a pure tool-result turn has no known prior effort/marker and must use top-level only. */
  topLevelOnly?: boolean;
}

export interface WireState {
  initialSystemMessages: unknown[];
  effective?: Effort;
  disabled?: true;
  mode: "marker" | "top" | "disabled" | "unmanaged";
  deferred?: true;
}

export interface NativeUsage extends JsonRecord {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: {
    ephemeral_1h_input_tokens?: number;
    [key: string]: unknown;
  };
  output_tokens_details?: {
    thinking_tokens?: number;
    [key: string]: unknown;
  };
}

export interface NativeMessage extends JsonRecord {
  id?: string;
  model?: string;
  role: "assistant";
  content: NativeContentBlock[];
  usage?: NativeUsage;
  stop_reason?: string | null;
  stop_sequence?: string | null;
  /** Transformations Anthropic applied to input thinking blocks (e.g. `thinking_dropped`). */
  input_transformations?: JsonRecord[];
}

export type NativeContentBlock =
  | { type: "text"; text: string; [key: string]: unknown }
  | { type: "thinking"; thinking: string; signature?: string; [key: string]: unknown }
  | { type: "redacted_thinking"; data: string; [key: string]: unknown }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; [key: string]: unknown };

/** Whether an answer shows anything: a tool call, or text that isn't blank and isn't Claude Code's placeholder. */
export function isVisibleAnswer(blocks: NativeContentBlock[]): boolean {
  return blocks.some(
    (block) => block.type === "tool_use" || (block.type === "text" && !["", "(no content)"].includes(block.text.trim())),
  );
}

export interface NativeFrame {
  type: "user" | "assistant";
  message: {
    role: "user" | "assistant";
    content: unknown[];
    model?: string;
  };
  shouldQuery?: false;
}

export interface NativeResult extends JsonRecord {
  type: "result";
  subtype?: string;
  is_error?: boolean;
  num_turns?: number;
  usage?: NativeUsage;
  total_cost_usd?: number;
  modelUsage?: Record<string, unknown>;
}

export type NativeOutputEvent =
  | { type: "assistant"; message: NativeMessage; error?: unknown }
  | NativeResult
  | { type: "stream_event"; event: AnthropicStreamEvent }
  | { type: "rate_limit_event"; rate_limit_info?: RateLimitInfo }
  | { type: "control_response"; response: JsonRecord };

export type AnthropicStreamEvent =
  | { type: "message_start"; message: NativeMessage }
  | { type: "content_block_start"; index: number; content_block: NativeContentBlock }
  | {
      type: "content_block_delta";
      index: number;
      delta:
        | { type: "text_delta"; text: string }
        | { type: "thinking_delta"; thinking: string }
        | { type: "signature_delta"; signature: string }
        | { type: "input_json_delta"; partial_json: string };
    }
  | { type: "content_block_stop"; index: number }
  | {
      type: "message_delta";
      delta: { stop_reason?: string | null; stop_sequence?: string | null; [key: string]: unknown };
      usage?: Partial<NativeUsage>;
      input_transformations?: JsonRecord[];
    }
  | { type: "message_stop" }
  | { type: "error"; error?: { type?: string; message?: string } };
