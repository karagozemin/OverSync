import { describe, it, expect } from "vitest";
import {
  CURSOR_VERSION,
  decodeHistoryCursor,
  encodeHistoryCursor,
  validateHistoryCursor
} from "../src/server/routes/cursor-utils.js";

const USER = "0x1111111111111111111111111111111111111111";
const OTHER_USER = "0x2222222222222222222222222222222222222222";
const PUBLIC_ID = "a".repeat(32);
const OTHER_PUBLIC_ID = "b".repeat(32);

const keyset = {
  createdAt: 1_700_000_000,
  publicId: PUBLIC_ID,
  user: USER,
  network: "testnet" as const
};
const snapshotKeyset = { ...keyset, snapshotId: 42 };

const scope = { user: USER, network: "testnet" as const };

/** Builds a raw token with a hand-rolled payload, bypassing the encoder. */
function token(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

describe("encodeHistoryCursor", () => {
  it("round-trips through decode without losing the keyset", () => {
    const encoded = encodeHistoryCursor(keyset);
    expect(decodeHistoryCursor(encoded)).toEqual(keyset);
  });

  it("emits a URL-safe token with no padding or reserved characters", () => {
    const encoded = encodeHistoryCursor(keyset);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encodeURIComponent(encoded)).toBe(encoded);
  });

  it("normalises the user so casing differences do not change the token", () => {
    const lower = encodeHistoryCursor(keyset);
    const mixed = encodeHistoryCursor({ ...keyset, user: "0x1111111111111111111111111111111111111111".toUpperCase().replace("0X", "0x") });
    expect(mixed).toBe(lower);
  });

  it("distinguishes networks", () => {
    expect(encodeHistoryCursor({ ...keyset, network: "mainnet" })).not.toBe(
      encodeHistoryCursor(keyset)
    );
  });

  it("round-trips the snapshot boundary in the current cursor version", () => {
    const encoded = encodeHistoryCursor(snapshotKeyset);
    expect(decodeHistoryCursor(encoded)).toEqual(snapshotKeyset);
  });
});

describe("decodeHistoryCursor", () => {
  it("rejects an empty string", () => {
    expect(decodeHistoryCursor("")).toBeNull();
  });

  it("rejects a non-string", () => {
    expect(decodeHistoryCursor(undefined)).toBeNull();
    expect(decodeHistoryCursor(null)).toBeNull();
    expect(decodeHistoryCursor(42)).toBeNull();
  });

  it("rejects a token that is not base64url JSON", () => {
    expect(decodeHistoryCursor("not-a-cursor")).toBeNull();
  });

  it("rejects the legacy createdAt:publicId format", () => {
    // The old shape was a `::`/`:`-joined string, never a versioned object.
    const legacy = Buffer.from(`${keyset.createdAt}::${PUBLIC_ID}`, "utf8").toString("base64");
    expect(decodeHistoryCursor(legacy)).toBeNull();
  });

  it("rejects an unsupported version", () => {
    const encoded = token({ v: CURSOR_VERSION + 1, c: 1, p: PUBLIC_ID, u: USER, n: "testnet", d: null });
    expect(decodeHistoryCursor(encoded)).toBeNull();
  });

  it("rejects a current-version cursor without a valid snapshot boundary", () => {
    for (const snapshotId of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        decodeHistoryCursor(
          token({ v: CURSOR_VERSION, c: 1, p: PUBLIC_ID, u: USER, n: "testnet", s: snapshotId })
        )
      ).toBeNull();
    }
  });

  it("rejects a public id that is not 32 lowercase hex chars", () => {
    for (const bad of ["", "abc", PUBLIC_ID.toUpperCase(), "0x" + PUBLIC_ID, "g".repeat(32)]) {
      expect(decodeHistoryCursor(token({ v: CURSOR_VERSION, c: 1, p: bad, u: USER, n: "testnet", d: null }))).toBeNull();
    }
  });

  it("rejects a non-integer or negative timestamp", () => {
    for (const bad of [1.5, -1, "1700000000", null, Number.NaN]) {
      expect(decodeHistoryCursor(token({ v: CURSOR_VERSION, c: bad, p: PUBLIC_ID, u: USER, n: "testnet", d: null }))).toBeNull();
    }
  });

  it("rejects an unknown network", () => {
    expect(decodeHistoryCursor(token({ v: CURSOR_VERSION, c: 1, p: PUBLIC_ID, u: USER, n: "devnet", d: null }))).toBeNull();
  });

  it("rejects a payload with a missing user", () => {
    expect(decodeHistoryCursor(token({ v: CURSOR_VERSION, c: 1, p: PUBLIC_ID, n: "testnet", d: null }))).toBeNull();
  });

  it("round-trips each direction", () => {
    for (const direction of ["eth_to_xlm", "xlm_to_eth"] as const) {
      expect(decodeHistoryCursor(encodeHistoryCursor({ ...keyset, direction }))).toEqual({
        ...keyset,
        direction
      });
    }
  });

  it("rejects a current-version payload with a missing or unknown direction", () => {
    const payload = { v: CURSOR_VERSION, c: 1, p: PUBLIC_ID, u: USER, n: "testnet" };
    expect(decodeHistoryCursor(token({ ...payload, d: null }))).not.toBeNull();
    expect(decodeHistoryCursor(token(payload))).toBeNull();
    for (const bad of ["", "ETH_TO_XLM", "sideways", 1, ["eth_to_xlm"]]) {
      expect(decodeHistoryCursor(token({ ...payload, d: bad }))).toBeNull();
    }
  });

  it("rejects a version 1 payload that claims a direction", () => {
    const forged = token({ v: 1, c: 1, p: PUBLIC_ID, u: USER, n: "testnet", d: "eth_to_xlm" });
    expect(decodeHistoryCursor(forged)).toBeNull();
  });

  it("rejects a JSON scalar", () => {
    expect(decodeHistoryCursor(token(7))).toBeNull();
    expect(decodeHistoryCursor(token(null))).toBeNull();
  });
});

describe("validateHistoryCursor", () => {
  it("accepts a cursor issued for the same user and network", () => {
    const result = validateHistoryCursor(encodeHistoryCursor(snapshotKeyset), scope);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.cursor).toEqual(snapshotKeyset);
    }
  });

  it("rejects a cursor minted for another user", () => {
    const foreign = encodeHistoryCursor({ ...keyset, user: OTHER_USER });
    const result = validateHistoryCursor(foreign, scope);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("user_mismatch");
  });

  it("rejects a cursor minted on another network", () => {
    const mainnet = encodeHistoryCursor({ ...keyset, network: "mainnet" });
    const result = validateHistoryCursor(mainnet, scope);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("network_mismatch");
  });

  it("only accepts a cursor under the direction filter it was minted with", () => {
    const filters = [undefined, "eth_to_xlm", "xlm_to_eth"] as const;
    for (const minted of filters) {
      for (const requested of filters) {
        const result = validateHistoryCursor(
          encodeHistoryCursor({ ...keyset, direction: minted }),
          { ...scope, direction: requested }
        );
        expect(result.ok, `${minted} -> ${requested}`).toBe(minted === requested);
        if (!result.ok) expect(result.reason).toBe("direction_mismatch");
      }
    }
  });

  it("accepts a legacy version 1 cursor only for an unfiltered request", () => {
    const legacy = token({ v: 1, c: keyset.createdAt, p: PUBLIC_ID, u: USER, n: "testnet" });

    const unfiltered = validateHistoryCursor(legacy, scope);
    expect(unfiltered.ok).toBe(true);
    if (unfiltered.ok) expect(unfiltered.cursor).toEqual(keyset);

    const filtered = validateHistoryCursor(legacy, { ...scope, direction: "eth_to_xlm" });
    expect(filtered.ok).toBe(false);
    if (!filtered.ok) expect(filtered.reason).toBe("direction_mismatch");
  });

  it("compares the user case-insensitively", () => {
    const upper = encodeHistoryCursor({ ...keyset, user: `0x${PUBLIC_ID.slice(0, 40).toUpperCase()}` });
    // Different user entirely, just written in uppercase.
    const result = validateHistoryCursor(upper, { user: `0x${PUBLIC_ID.slice(0, 40).toUpperCase()}`, network: "testnet" });
    expect(result.ok).toBe(true);
  });

  it("rejects garbage as malformed rather than as a user mismatch", () => {
    const result = validateHistoryCursor("nonsense", scope);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("malformed");
  });

  it("carries a message suitable for surfacing to the user", () => {
    const result = validateHistoryCursor("nonsense", scope);
    if (!result.ok) expect(result.message).toMatch(/cursor/i);
  });
});

describe("cursor date range binding", () => {
  it("round-trips a cursor with a date range", () => {
    const ranged = { ...keyset, from: 1_699_000_000, to: 1_700_000_000 };
    expect(decodeHistoryCursor(encodeHistoryCursor(ranged))).toEqual(ranged);
  });

  it("rejects a cursor whose range differs from the request", () => {
    const ranged = encodeHistoryCursor({ ...keyset, from: 1, to: 2 });
    const result = validateHistoryCursor(ranged, { ...scope, from: 2, to: 3 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("filter_mismatch");
  });

  it("rejects a bounded cursor on an unbounded request", () => {
    const ranged = encodeHistoryCursor({ ...keyset, from: 1, to: 2 });
    const result = validateHistoryCursor(ranged, scope);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("filter_mismatch");
  });

  it("rejects a cursor with a non-integer bound", () => {
    const bad = token({ v: CURSOR_VERSION, c: 1, p: PUBLIC_ID, u: USER, n: "testnet", f: 1.5 });
    expect(decodeHistoryCursor(bad)).toBeNull();
  });
});
