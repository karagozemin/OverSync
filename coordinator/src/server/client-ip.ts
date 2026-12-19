import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";

type ForwardingHeader = "x-forwarded-for" | "forwarded";

export interface TrustedProxyPolicy {
  readonly peers: ReadonlySet<string>;
  readonly header: ForwardingHeader;
}

export function normalizeIp(raw: string): string | undefined {
  let value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(value);
  value = bracketed?.[1] ?? withPort?.[1] ?? value;

  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6 || value.includes("%")) return undefined;

  // The URL parser canonicalizes IPv6 compression as well as hexadecimal case.
  const normalized = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(normalized);
  if (!mapped) return normalized;
  const highWord = mapped[1];
  const lowWord = mapped[2];
  if (highWord === undefined || lowWord === undefined) return normalized;
  const high = Number.parseInt(highWord, 16);
  const low = Number.parseInt(lowWord, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function readTrustedProxyPolicy(env: NodeJS.ProcessEnv = process.env): TrustedProxyPolicy {
  const header = env.COORDINATOR_TRUSTED_PROXY_HEADER?.trim().toLowerCase() || "x-forwarded-for";
  if (header !== "x-forwarded-for" && header !== "forwarded") {
    throw new Error("COORDINATOR_TRUSTED_PROXY_HEADER must be x-forwarded-for or forwarded");
  }
  const peers = new Set<string>();
  for (const entry of (env.COORDINATOR_TRUSTED_PROXY_IPS ?? "").split(",")) {
    if (!entry.trim()) continue;
    const ip = normalizeIp(entry);
    if (!ip) throw new Error("Invalid IP in COORDINATOR_TRUSTED_PROXY_IPS");
    peers.add(ip);
  }
  return { peers, header };
}

function forwardedAddress(entry: string): string | undefined {
  const fields = entry.split(";").filter((field) => /^\s*for\s*=/i.test(field));
  if (fields.length !== 1) return undefined;
  const field = fields[0];
  return field === undefined ? undefined : field.slice(field.indexOf("=") + 1);
}

export function resolveClientIp(
  req: { headers: IncomingHttpHeaders; socket: { remoteAddress?: string } },
  policy?: TrustedProxyPolicy,
): string {
  const peer = normalizeIp(req.socket.remoteAddress ?? "");
  if (!peer || !policy?.peers.has(peer)) return peer ?? "unknown";

  const value = req.headers[policy.header];
  if (typeof value !== "string") return peer;
  const chain = value.split(",");
  if (chain.length > 32) return peer;

  let selected = peer;
  for (let i = chain.length - 1; i >= 0 && policy.peers.has(selected); i--) {
    const entry = chain[i];
    if (entry === undefined) break;
    const observed = policy.header === "forwarded" ? forwardedAddress(entry) : entry;
    const address = observed === undefined ? undefined : normalizeIp(observed);
    if (!address) break;
    selected = address;
  }
  return selected;
}
