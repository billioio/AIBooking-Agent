// Minimal client for any OpenAI-compatible chat-completions endpoint with tool calling (OpenAI, Azure OpenAI's /openai/v1,
// GitHub Models, Ollama, LM Studio, OpenRouter ...). No SDK: one POST per model turn.
import { errorMessage } from "../core/util";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type AssistantMessage = { role: "assistant"; content: string | null; tool_calls?: ToolCall[] };
export type ChatMessage = { role: "system" | "user"; content: string } | AssistantMessage | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmClient {
  complete(messages: ChatMessage[], tools: ToolSpec[]): Promise<AssistantMessage>;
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
  timeoutMs: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class OpenAiCompatibleClient implements LlmClient {
  constructor(
    private readonly options: LlmOptions,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly retryDelayMs = 500,
  ) {}

  async complete(messages: ChatMessage[], tools: ToolSpec[]): Promise<AssistantMessage> {
    const body = JSON.stringify({ model: this.options.model, messages, tools });
    let lastError: LlmError | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await sleep(this.retryDelayMs * 3 ** (attempt - 1));
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.options.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}`, "api-key": this.options.apiKey } : {}),
          },
          body,
          signal: AbortSignal.timeout(this.options.timeoutMs),
        });
      } catch (error) {
        lastError = new LlmError(`cannot reach the AI service (${errorMessage(error)})`);
        continue;
      }
      const raw = await response.text();
      if (!response.ok) {
        let detail = "";
        try {
          const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string };
          detail = typeof parsed.error === "string" ? parsed.error : typeof parsed.error?.message === "string" ? parsed.error.message : "";
        } catch {
          detail = raw.slice(0, 120);
        }
        lastError = new LlmError(`the AI service answered HTTP ${response.status}${detail ? `: ${detail.slice(0, 160)}` : ""}`, response.status);
        if (response.status === 429 || response.status >= 500) continue;
        throw lastError;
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
        id: typeof call.id === "string" && call.id ? call.id : `call_${index}`,
        type: "function",
        function: { name: call.function.name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
      });
    }
  }
  return { role: "assistant", content: typeof message.content === "string" ? message.content : null, ...(calls.length ? { tool_calls: calls } : {}) };
}
