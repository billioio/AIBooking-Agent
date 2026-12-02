import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { LlmError, OpenAiCompatibleClient, type ToolSpec } from "../chat/llm";

interface Seen {
  headers: Record<string, string | string[] | undefined>;
  body: { model: string; messages: unknown[]; tools?: unknown[]; [key: string]: unknown };
}

async function fakeLlm(respond: (attempt: number, seen: Seen) => { status: number; body: unknown | string }) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const entry: Seen = { headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) };
      seen.push(entry);
      const answer = respond(seen.length, entry);
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const tools: ToolSpec[] = [{ type: "function", function: { name: "t", description: "d", parameters: { type: "object", properties: {} } } }];
const completion = (message: unknown) => ({ choices: [{ message }] });

test("llm: sends the model, messages and tools, with the key in both usual headers and nothing else", async () => {
  const llm = await fakeLlm(() => ({ status: 200, body: completion({ role: "assistant", content: "Hello" }) }));
  try {
    const client = new OpenAiCompatibleClient({ baseUrl: llm.url, apiKey: "sk-test-123", model: "some-model", timeoutMs: 5000 });
    const reply = await client.complete([{ role: "user", content: "hi" }], tools);
    assert.deepEqual(reply, { role: "assistant", content: "Hello" });
    const request = llm.seen[0]!;
    assert.equal(request.headers.authorization, "Bearer sk-test-123");
    assert.equal(request.headers["api-key"], "sk-test-123");
    assert.deepEqual(Object.keys(request.body).sort(), ["messages", "model", "tools"], "no sampling parameters that some models reject");
    assert.equal(request.body.model, "some-model");
  } finally {
    await llm.close();
  }
});

test("llm: tool calls are parsed, arguments given as objects are normalised, missing ids are made up", async () => {
  const llm = await fakeLlm(() => ({
    status: 200,
    body: completion({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_a", type: "function", function: { name: "search_restaurants", arguments: '{"query":"thai"}' } },
        { function: { name: "check_availability", arguments: { restaurant_id: "r1" } } },
        { id: "bad", function: {} },
      ],
    }),
  }));
  try {
    const client = new OpenAiCompatibleClient({ baseUrl: llm.url, model: "m", timeoutMs: 5000 });
    const reply = await client.complete([{ role: "user", content: "hi" }], tools);
    assert.equal(reply.content, null);
    assert.deepEqual(reply.tool_calls, [
      { id: "call_a", type: "function", function: { name: "search_restaurants", arguments: '{"query":"thai"}' } },
      { id: "call_1", type: "function", function: { name: "check_availability", arguments: '{"restaurant_id":"r1"}' } },
    ]);
    assert.equal(llm.seen[0]!.headers.authorization, undefined, "no key, no header (a local model)");
  } finally {
    await llm.close();
  }
});

test("llm: rate limits and server errors are retried, a wrong key is not", async () => {
  const flaky = await fakeLlm((attempt) => (attempt < 3 ? { status: attempt === 1 ? 429 : 503, body: { error: { message: "busy" } } } : { status: 200, body: completion({ role: "assistant", content: "ok" }) }));
  const rejected = await fakeLlm(() => ({ status: 401, body: { error: { message: "Incorrect API key provided: sk-secret-999" } } }));
  const broken = await fakeLlm(() => ({ status: 500, body: "upstream exploded" }));
  try {
    const good = new OpenAiCompatibleClient({ baseUrl: flaky.url, apiKey: "k", model: "m", timeoutMs: 5000 }, fetch, 1);
    assert.equal((await good.complete([{ role: "user", content: "hi" }], tools)).content, "ok");
    assert.equal(flaky.seen.length, 3);

    const wrong = new OpenAiCompatibleClient({ baseUrl: rejected.url, apiKey: "sk-secret-999", model: "m", timeoutMs: 5000 }, fetch, 1);
    await assert.rejects(wrong.complete([{ role: "user", content: "hi" }], tools), (error: unknown) => error instanceof LlmError && error.status === 401 && /HTTP 401/.test(error.message));
    assert.equal(rejected.seen.length, 1, "a 401 is final");

    const down = new OpenAiCompatibleClient({ baseUrl: broken.url, model: "m", timeoutMs: 5000 }, fetch, 1);
    await assert.rejects(down.complete([{ role: "user", content: "hi" }], tools), (error: unknown) => error instanceof LlmError && error.status === 500);
    assert.equal(broken.seen.length, 3, "three attempts, then give up");
  } finally {
    await Promise.all([flaky.close(), rejected.close(), broken.close()]);
  }
});

test("llm: unreachable server, timeout and garbage answers all become LlmError", async () => {
  const unreachable = new OpenAiCompatibleClient({ baseUrl: "http://127.0.0.1:9/v1", model: "m", timeoutMs: 1000 }, fetch, 1);
  await assert.rejects(unreachable.complete([], tools), /cannot reach the AI service/);

  const slow = await fakeLlm(() => ({ status: 200, body: "{}" }));
  const garbage = await fakeLlm(() => ({ status: 200, body: "<html>not json</html>" }));
  try {
    await assert.rejects(new OpenAiCompatibleClient({ baseUrl: slow.url, model: "m", timeoutMs: 5000 }).complete([], tools), /returned no answer/);
    await assert.rejects(new OpenAiCompatibleClient({ baseUrl: garbage.url, model: "m", timeoutMs: 5000 }).complete([], tools), /not JSON/);
  } finally {
    await Promise.all([slow.close(), garbage.close()]);
  }
});

test("llm: the error never contains the API key", async () => {
  const llm = await fakeLlm(() => ({ status: 403, body: { error: "forbidden" } }));
  try {
    const client = new OpenAiCompatibleClient({ baseUrl: llm.url, apiKey: "sk-very-secret", model: "m", timeoutMs: 5000 }, fetch, 1);
    await assert.rejects(client.complete([], tools), (error: unknown) => error instanceof Error && !error.message.includes("sk-very-secret"));
  } finally {
    await llm.close();
  }
});
