import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareReadinessCommand,
  compareReadinessReports,
  parseReadinessReport
} from "../src/commands/readiness-compare.js";

type Status = "ok" | "warn" | "fail";
const SECRET_DETAIL = "URL=https://user:hunter2@rpc.example.com/key-abc123";

function report(
  checks: Array<[string, Status]>,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    network: "testnet",
    ready: checks.every(([, s]) => s !== "fail"),
    evm: { address: "0x1111111111111111111111111111111111111111", chainId: 1 },
    stellar: { publicKey: "GSECRETPUBLICKEY" },
    checks: checks.map(([id, status]) => ({ id, label: `label ${id}`, status, detail: SECRET_DETAIL })),
    ...extra
  };
}

describe("readiness-compare", () => {
  let dir: string;
  let out: string[];
  let err: string[];
  const io = () => ({ out: (l: string) => out.push(l), err: (l: string) => err.push(l) });

  const write = (name: string, content: unknown): string => {
    const path = join(dir, name);
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
    return path;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "readiness-compare-"));
    out = [];
    err = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("matches by id regardless of order", () => {
    const a = parseReadinessReport(report([["a", "ok"], ["b", "fail"], ["c", "warn"]]), "baseline");
    const b = parseReadinessReport(report([["c", "warn"], ["b", "ok"], ["a", "ok"]]), "candidate");
    const r = compareReadinessReports(a, b);
    expect(r.regressions).toEqual([]);
    expect(r.improvements).toEqual([{ id: "b", from: "fail", to: "ok" }]);
    expect(r.unchanged).toBe(2);
    expect(r.hasRegression).toBe(false);
  });

  it("finds a regression masked by an improvement and an unchanged ready flag", () => {
    const base = report([["evm-rpc", "ok"], ["coordinator-url", "warn"], ["x", "ok"]]);
    const cand = report([["evm-rpc", "warn"], ["coordinator-url", "ok"], ["x", "ok"]]);
    expect(base.ready).toBe(cand.ready);
    const r = compareReadinessReports(parseReadinessReport(base, "baseline"), parseReadinessReport(cand, "candidate"));
    expect(r.regressions).toEqual([{ id: "evm-rpc", from: "ok", to: "warn" }]);
    expect(r.improvements).toEqual([{ id: "coordinator-url", from: "warn", to: "ok" }]);
    expect(r.hasRegression).toBe(true);
  });

  it("classifies added and missing checks", () => {
    const r = compareReadinessReports(
      parseReadinessReport(report([["a", "ok"], ["gone", "fail"]]), "baseline"),
      parseReadinessReport(report([["a", "ok"], ["new", "warn"]]), "candidate")
    );
    expect(r.missing).toEqual([{ id: "gone", status: "fail" }]);
    expect(r.added).toEqual([{ id: "new", status: "warn" }]);
    expect(r.hasRegression).toBe(false);
  });

  it("rejects mixed networks", () => {
    const a = write("a.json", report([["a", "ok"]]));
    const b = write("b.json", report([["a", "ok"]], { network: "mainnet" }));
    expect(compareReadinessCommand(a, b, {}, io())).toBe(2);
    expect(err.join("\n")).toContain("network mismatch");
    expect(out).toEqual([]);
  });

  it.each([
    ["not json", "{nope"],
    ["array", []],
    ["bad network", report([["a", "ok"]], { network: "devnet" })],
    ["bad ready", report([["a", "ok"]], { ready: "yes" })],
    ["checks not array", report([], { checks: {} })],
    ["bad status", { ...report([]), checks: [{ id: "a", status: "great" }] }],
    ["missing id", { ...report([]), checks: [{ status: "ok" }] }],
    ["id with url", { ...report([]), checks: [{ id: "https://u:p@host/x", status: "ok" }] }],
    ["uppercase id", { ...report([]), checks: [{ id: "Evm-Rpc", status: "ok" }] }],
    ["duplicate id", { ...report([]), checks: [{ id: "a", status: "ok" }, { id: "a", status: "fail" }] }],
    ["non-object check", { ...report([]), checks: ["a"] }]
  ])("exits 2 on invalid file: %s", (_name, content) => {
    const bad = write("bad.json", content as unknown);
    const good = write("good.json", report([["a", "ok"]]));
    expect(compareReadinessCommand(bad, good, {}, io())).toBe(2);
    expect(compareReadinessCommand(good, bad, {}, io())).toBe(2);
    expect(err.length).toBe(2);
  });

  it("exits 2 for a missing file and an oversized file", () => {
    const good = write("good.json", report([["a", "ok"]]));
    expect(compareReadinessCommand(join(dir, "nope.json"), good, {}, io())).toBe(2);
    const big = write("big.json", " ".repeat(1024 * 1024 + 1));
    expect(compareReadinessCommand(big, good, {}, io())).toBe(2);
  });

  it("returns 0 on regression by default and 1 with failOnRegression", () => {
    const a = write("a.json", report([["a", "ok"]]));
    const b = write("b.json", report([["a", "fail"]]));
    expect(compareReadinessCommand(a, b, {}, io())).toBe(0);
    expect(compareReadinessCommand(a, b, { failOnRegression: true }, io())).toBe(1);
    expect(compareReadinessCommand(b, a, { failOnRegression: true }, io())).toBe(0);
  });

  it("emits JSON with only ids, statuses and counts", () => {
    const a = write("a.json", report([["a", "ok"], ["b", "ok"]]));
    const b = write("b.json", report([["a", "fail"], ["c", "ok"]]));
    expect(compareReadinessCommand(a, b, { json: true }, io())).toBe(0);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed).toEqual({
      network: "testnet",
      baselineReady: true,
      candidateReady: false,
      regressions: [{ id: "a", from: "ok", to: "fail" }],
      improvements: [],
      added: [{ id: "c", status: "ok" }],
      missing: [{ id: "b", status: "ok" }],
      unchanged: 0,
      hasRegression: true
    });
  });

  it("never prints connection details, addresses or labels (text and JSON)", () => {
    const a = write("a.json", report([["a", "ok"]]));
    const b = write("b.json", report([["a", "fail"], ["z", "warn"]]));
    for (const json of [false, true]) {
      out = [];
      compareReadinessCommand(a, b, { json }, io());
      const text = out.join("\n");
      for (const leak of ["hunter2", "rpc.example.com", "key-abc123", "0x1111", "GSECRET", "label a"]) {
        expect(text).not.toContain(leak);
      }
    }
  });

  it("text output lists each category", () => {
    const a = write("a.json", report([["r", "ok"], ["i", "fail"], ["m", "ok"]]));
    const b = write("b.json", report([["r", "warn"], ["i", "ok"], ["n", "ok"]]));
    compareReadinessCommand(a, b, {}, io());
    const text = out.join("\n");
    expect(text).toContain("r: ok -> warn");
    expect(text).toContain("i: fail -> ok");
    expect(text).toContain("n: ok");
    expect(text).toContain("m: was ok");
  });

  it("runs without environment credentials or live probes", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) {
      if (/RESOLVER_|RPC|COORDINATOR|NETWORK_MODE/.test(k)) delete process.env[k];
    }
    try {
      const a = write("a.json", report([["a", "ok"]]));
      expect(compareReadinessCommand(a, a, {}, io())).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      process.env = saved;
      fetchSpy.mockRestore();
    }
  });
});
