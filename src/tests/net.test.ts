import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createOutboundFetch, describeProxy } from "../core/net";

const listen = (server: Server): Promise<number> => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
const close = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

test("outbound fetch: without a proxy it is Node's own fetch, and undici is not involved", () => {
  assert.equal(createOutboundFetch(undefined), globalThis.fetch);
});

test("outbound fetch: with a proxy, calls go through it, but never the ones to this computer", async () => {
  const seen: string[] = [];
  const proxy = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.end("answered by the proxy");
  });
  const origin = createServer((_req, res) => res.end("answered directly"));
  const [proxyPort, originPort] = [await listen(proxy), await listen(origin)];
  try {
    const outbound = createOutboundFetch({ httpProxy: `http://127.0.0.1:${proxyPort}` });
    const far = await outbound("http://shop-calendar.example/macros/s/x/exec?a=1");
    assert.equal(await far.text(), "answered by the proxy");
    assert.deepEqual(seen, ["GET http://shop-calendar.example/macros/s/x/exec?a=1"], "the proxy is asked for the whole address");
    const near = await outbound(`http://127.0.0.1:${originPort}/`);
    assert.equal(await near.text(), "answered directly");
    assert.equal(seen.length, 1, "the proxy was not asked about 127.0.0.1");
    const posted = await outbound("http://shop-calendar.example/post", { method: "POST", headers: { "content-type": "text/plain" }, body: "hello", redirect: "manual", signal: AbortSignal.timeout(5000) });
    assert.equal(posted.status, 200);
    assert.equal(seen.at(-1), "POST http://shop-calendar.example/post", "the options (method, body, signal) are passed on");
  } finally {
    await Promise.all([close(proxy), close(origin)]);
  }
});

test("outbound fetch: an https address is reached by asking the proxy for a tunnel (CONNECT)", async () => {
  const tunnels: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (req, socket) => {
    tunnels.push(String(req.url));
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  const proxyPort = await listen(proxy);
  try {
    const outbound = createOutboundFetch({ httpsProxy: `http://127.0.0.1:${proxyPort}` });
    await assert.rejects(outbound("https://script.google.com/macros/s/x/exec", { signal: AbortSignal.timeout(5000) }));
    assert.deepEqual(tunnels, ["script.google.com:443"]);
  } finally {
    await close(proxy);
  }
});

test("outbound fetch: describing a proxy never shows its password", () => {
  assert.equal(describeProxy({ httpsProxy: "http://user:secret-pw@proxy.corp:8080" }), "proxy.corp:8080");
  assert.equal(describeProxy({ httpProxy: "http://proxy.corp:3128" }), "proxy.corp:3128");
  assert.equal(describeProxy({}), "");
});
