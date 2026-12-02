// Outgoing calls (Google, the AI model) from a computer that reaches the internet through a company proxy.
// Node's own fetch ignores HTTPS_PROXY and just times out on a network that only lets the proxy through; undici's fetch with an
// EnvHttpProxyAgent tunnels through the proxy. Without a proxy nothing changes: Node's own fetch is used and undici is never loaded.
import type { ProxyConfig } from "./config";

/** Calls to this computer itself never go through a proxy, whatever NO_PROXY says (the tests and a local AI model talk to localhost). */
const LOOPBACK = "127.0.0.1,localhost,[::1]";

type Send = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>;

export function createOutboundFetch(proxy: ProxyConfig | undefined): typeof fetch {
  if (!proxy) return globalThis.fetch;
  let ready: Promise<Send> | undefined;
  const load = async (): Promise<Send> => {
    const { EnvHttpProxyAgent, fetch: proxied } = await import("undici");
    // An empty string, not undefined, says "no proxy for this scheme": undefined would make undici read the environment itself.
    const dispatcher = new EnvHttpProxyAgent({ httpProxy: proxy.httpProxy ?? "", httpsProxy: proxy.httpsProxy ?? "", noProxy: [proxy.noProxy, LOOPBACK].filter(Boolean).join(",") });
    return (input, init) => proxied(input as never, { ...init, dispatcher } as never) as unknown as Promise<Response>;
  };
  return (input, init) => (ready ??= load()).then((send) => send(input, init));
}

/** "proxy.example.com:8080": where the proxy is, without the password its address may carry. */
export function describeProxy(proxy: ProxyConfig): string {
  const address = proxy.httpsProxy ?? proxy.httpProxy;
  try {
    return address ? new URL(address).host : "";
  } catch {
    return "a proxy";
  }
}
