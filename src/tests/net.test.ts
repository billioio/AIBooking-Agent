import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { test } from "node:test";
import { createOutboundFetch, describeProxy } from "../core/net";

const listen = (server: Server): Promise<number> => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
const close = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

/** A proxy that behaves like a company one: it answers CONNECT and then carries the bytes, here to `target` whatever address was asked for. */
function tunnellingProxy(target: number, asked: string[]): Server {
  const proxy = createServer();
  proxy.on("connect", (req, client, head) => {
    asked.push(String(req.url));
    const upstream = connect(target, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  return proxy;
}

test("outbound fetch: without a proxy it is Node's own fetch, and undici is not involved", () => {
  assert.equal(createOutboundFetch(undefined), globalThis.fetch);
});

test("outbound fetch: with a proxy, calls go through it, but never the ones to this computer", async () => {
  const requests: string[] = [];
  const origin = createServer((req, res) => {
    const body: Buffer[] = [];
    req.on("data", (chunk: Buffer) => body.push(chunk));
    req.on("end", () => {
      requests.push(`${req.method} ${req.url} host=${req.headers.host} body=${Buffer.concat(body).toString()}`);
      res.end("answered");
    });
  });
  const originPort = await listen(origin);
  const tunnels: string[] = [];
  const proxy = tunnellingProxy(originPort, tunnels);
  const proxyPort = await listen(proxy);
  try {
    const outbound = createOutboundFetch({ httpProxy: `http://127.0.0.1:${proxyPort}` });
    const far = await outbound("http://shop-calendar.example/macros/s/x/exec?a=1", { signal: AbortSignal.timeout(5000) });
    assert.equal(await far.text(), "answered");
    assert.deepEqual(tunnels, ["shop-calendar.example:80"], "the proxy was asked to reach the address");
    assert.equal(requests[0], "GET /macros/s/x/exec?a=1 host=shop-calendar.example body=");

    const near = await outbound(`http://127.0.0.1:${originPort}/direct`, { signal: AbortSignal.timeout(5000) });
    assert.equal(await near.text(), "answered");
    assert.equal(tunnels.length, 1, "the proxy was not asked about 127.0.0.1");
    assert.equal(requests[1], `GET /direct host=127.0.0.1:${originPort} body=`);

    const posted = await outbound("http://shop-calendar.example/post", { method: "POST", headers: { "content-type": "text/plain" }, body: "hello", redirect: "manual", signal: AbortSignal.timeout(5000) });
    assert.equal(posted.status, 200);
    assert.equal(requests[2], "POST /post host=shop-calendar.example body=hello", "method, body and the other options are passed on");
  } finally {
    await Promise.all([close(proxy), close(origin)]);
  }
});

test("outbound fetch: an https address is reached by asking the proxy for a tunnel, and a refusal is an error", async () => {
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
