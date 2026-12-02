// Minimal client for any OpenAI-compatible chat-completions endpoint with tool calling (OpenAI, Azure OpenAI's /openai/v1,
// GitHub Models, Ollama, LM Studio, OpenRouter ...). No SDK: one POST per model turn.
import { errorMessage } from "../core/util";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /**
   * Whatever else the provider attached to the call, kept as received. Google's Gemini 3 puts its "thought signature" here and rejects
   * the next request (HTTP 400) when the call is not sent back with it.
   */
  [extra: string]: unknown;
}

export type AssistantMessage = { role: "assistant"; content: string | null; tool_calls?: ToolCall[] };
export type ChatMessage = { role: "system" | "user"; content: string } | AssistantMessage | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface CompleteOptions {
  /** Cuts the call short: the turn this call belongs to has run out of time. */
  signal?: AbortSignal;
}

export interface LlmClient {
  complete(messages: ChatMessage[], tools: ToolSpec[], options?: CompleteOptions): Promise<AssistantMessage>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export interface LlmOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** How long one request to the model may take. */
  timeoutMs: number;
  /** Sent as `reasoning_effort` when set: Google's Gemini thinks less, and so answers sooner, with "low" or "minimal". */
  reasoningEffort?: string;
  /** A failed request is tried once more only when it failed within this time (default 4 s): an overloaded service answers slowly, and then trying again only makes the customer wait longer. */
  retryWithinMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const MAX_ATTEMPTS = 2;

// The provider's own explanation, when it gives one. Google's OpenAI-compatible endpoint wraps its errors in a list: [{"error": {...}}].
function errorDetail(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const error = isRecord(first) ? first.error : undefined;
    if (typeof error === "string") return error;
    return isRecord(error) && typeof error.message === "string" ? error.message : "";
  } catch {
    return raw.slice(0, 120);
  }
}

export class OpenAiCompatibleClient implements LlmClient {
  constructor(
    private readonly options: LlmOptions,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly retryDelayMs = 400,
  ) {}

  async complete(messages: ChatMessage[], tools: ToolSpec[], options: CompleteOptions = {}): Promise<AssistantMessage> {
    const turn = options.signal;
    const body = JSON.stringify({ model: this.options.model, messages, tools, ...(this.options.reasoningEffort ? { reasoning_effort: this.options.reasoningEffort } : {}) });
    let lastError: LlmError | undefined;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await sleep(this.retryDelayMs);
      if (turn?.aborted) throw new LlmError("the AI took too long to answer");
      const started = Date.now();
      const slow = (): boolean => Date.now() - started > (this.options.retryWithinMs ?? 4000);
      const signal = turn ? AbortSignal.any([AbortSignal.timeout(this.options.timeoutMs), turn]) : AbortSignal.timeout(this.options.timeoutMs);
      let response: Response;
      let raw: string;
      try {
        response = await this.fetchImpl(`${this.options.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}`, "api-key": this.options.apiKey } : {}),
          },
          body,
          signal,
        });
        raw = await response.text();
      } catch (error) {
        lastError = new LlmError(`cannot reach the AI service (${errorMessage(error)})`);
        if (turn?.aborted || slow()) break;
        continue;
      }
      if (!response.ok) {
        const detail = errorDetail(raw);
        lastError = new LlmError(`the AI service answered HTTP ${response.status}${detail ? `: ${detail.slice(0, 160)}` : ""}`, response.status);
        if (response.status !== 429 && response.status < 500) throw lastError;
        if (turn?.aborted || slow()) break;
        continue;
      }
      return parseCompletion(raw);
    }
    throw lastError ?? new LlmError("the AI service did not answer");
  }
}

function parseCompletion(raw: string): AssistantMessage {
  let data: { choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown } }> };
  try {
    data = JSON.parse(raw);
  } catch {
    throw new LlmError("the AI service returned something that is not JSON");
  }
  const message = data.choices?.[0]?.message;
  if (!message) throw new LlmError("the AI service returned no answer");
  const calls: ToolCall[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const [index, call] of (message.tool_calls as Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>).entries()) {
      if (typeof call?.function?.name !== "string") continue;
      const args = call.function.arguments;
      calls.push({
        ...call, // what the provider attached besides the call itself (Gemini's thought signature) goes back as it came
        id: typeof call.id === "string" && call.id ? call.id : `call_${index}`,
        type: "function",
        function: { name: call.function.name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
      });
    }
  }
  return { role: "assistant", content: typeof message.content === "string" ? message.content : null, ...(calls.length ? { tool_calls: calls } : {}) };
}
