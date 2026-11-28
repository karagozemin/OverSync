import { describe, expect, it } from "vitest";
import { normalizeIp, readTrustedProxyPolicy, resolveClientIp } from "../src/server/client-ip.js";

function request(peer: string, headers: Record<string, string> = {}) {
  return { socket: { remoteAddress: peer }, headers };
}

describe("trusted proxy address resolution", () => {
  it("ignores credentials claimed by untrusted peers and rejects invalid address tokens", () => {
    const policy = readTrustedProxyPolicy({ COORDINATOR_TRUSTED_PROXY_IPS: "10.0.0.2" });
    expect(resolveClientIp(request("192.0.2.15", { "x-forwarded-for": "192.0.2.9" }), policy))
      .toBe("192.0.2.15");
    expect(resolveClientIp(request("10.0.0.2", { "x-forwarded-for": "192.0.2.9, invalid" }), policy))
      .toBe("10.0.0.2");
  });

  it("walks trusted peers from the right and stops at the first untrusted address", () => {
    const policy = readTrustedProxyPolicy({ COORDINATOR_TRUSTED_PROXY_IPS: "10.0.0.1,10.0.0.2" });
    expect(resolveClientIp(request("::ffff:10.0.0.2", {
      "x-forwarded-for": "192.0.2.9, 198.51.100.3, 10.0.0.1",
    }), policy)).toBe("198.51.100.3");
  });

  it("uses only the explicitly configured forwarding header and normalizes IPv6", () => {
    const policy = readTrustedProxyPolicy({
      COORDINATOR_TRUSTED_PROXY_IPS: "10.0.0.2",
      COORDINATOR_TRUSTED_PROXY_HEADER: "forwarded",
    });
    expect(resolveClientIp(request("10.0.0.2", {
      "x-forwarded-for": "192.0.2.9",
      forwarded: 'for="[2001:0db8:0:0:0:0:0:1]:443"',
    }), policy)).toBe("2001:db8::1");
    expect(normalizeIp("0:0:0:0:0:ffff:c000:209")).toBe("192.0.2.9");
  });
});
