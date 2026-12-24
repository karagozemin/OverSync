import { describe, expect, it, vi } from "vitest";
import {
  TransferHistoryAbortedError,
  TransferHistoryClient,
  TransferHistoryCursorLoopError,
  TransferHistoryRequestError,
  TransferHistoryResponseError,
  TransferHistoryValidationError,
  transferHistoryQuery,
  validateTransferHistoryQuery,
  type TransferHistoryTransport
} from "../src/transfer-history/index.js";

function tx(id: string) {
  return {
    id,
    direction: "eth_to_xlm",
    status: "completed",
    hashlock: "0xabc",
    src: { chain: "ethereum", address: "0x1", asset: "ETH", amount: "10" },
    dst: { chain: "stellar", address: "G1", asset: "XLM", amount: "9" }
  };
}

function page(ids: string[], nextCursor: string | null, limit = 2) {
  return {
    transactions: ids.map(tx),
    pagination: { limit, count: ids.length, hasMore: nextCursor !== null, nextCursor }
  };
}

describe("transfer history query builder", () => {
  it("encodes parameters in the query string", () => {
    const qs = transferHistoryQuery()
      .forAddress("a+b/c=& d")
      .network("testnet")
      .limit(25)
      .cursor("cur/sor+=?")
      .toQueryString();
    const parsed = new URLSearchParams(qs);
    expect(parsed.get("address")).toBe("a+b/c=& d");
    expect(parsed.get("cursor")).toBe("cur/sor+=?");
    expect(qs).not.toContain("a+b/c");
    expect(transferHistoryQuery().forEthAddress("0x1").toUrl("https://coord.example/")).toBe(
      "https://coord.example/orders/history?eth=0x1&limit=50"
    );
  });

  it("rejects unsupported combinations before any request", async () => {
    const transport = vi.fn<TransferHistoryTransport>();
    const client = new TransferHistoryClient({ baseUrl: "https://coord.example", transport });
    await expect(client.fetchPage({})).rejects.toBeInstanceOf(TransferHistoryValidationError);
    await expect(
      client.fetchPage({ address: "0x1", stellar: "G2" })
    ).rejects.toBeInstanceOf(TransferHistoryValidationError);
    await expect(client.fetchPage({ address: "  " })).rejects.toBeInstanceOf(
      TransferHistoryValidationError
    );
    await expect(client.fetchPage({ address: "0x1", limit: 0 })).rejects.toBeInstanceOf(
      TransferHistoryValidationError
    );
    await expect(client.fetchPage({ address: "0x1", limit: 201 })).rejects.toBeInstanceOf(
      TransferHistoryValidationError
    );
    await expect(client.fetchPage({ address: "0x1", limit: 1.5 })).rejects.toBeInstanceOf(
      TransferHistoryValidationError
    );
    expect(() =>
      validateTransferHistoryQuery({ address: "0x1", network: "devnet" as never })
    ).toThrow(TransferHistoryValidationError);
    expect(() => transferHistoryQuery().limit(0)).toThrow(TransferHistoryValidationError);
    expect(transport).not.toHaveBeenCalled();
  });

  it("allows the same address repeated under two fields, keeping the first", () => {
    const built = validateTransferHistoryQuery({ eth: "0x1", address: "0x1" });
    expect(built.addressField).toBe("address");
    expect(built.limit).toBe(50);
  });
});

describe("transfer history client", () => {
  it("fetches and validates a page through the injected transport", async () => {
    const transport: TransferHistoryTransport = async ({ url, method }) => {
      expect(method).toBe("GET");
      expect(url).toContain("/orders/history?stellar=G1&network=mainnet&limit=2");
      return { status: 200, body: page(["a", "b"], "next") };
    };
    const client = new TransferHistoryClient({ baseUrl: "https://coord.example", transport });
    const result = await client.fetchPage(
      transferHistoryQuery().forStellarAddress("G1").network("mainnet").limit(2)
    );
    expect(result.transactions.map((t) => t.id)).toEqual(["a", "b"]);
    expect(result.pagination.nextCursor).toBe("next");
  });

  it("maps a rejected request to a typed error carrying the server code", async () => {
    const client = new TransferHistoryClient({
      baseUrl: "https://coord.example",
      transport: async () => ({
        status: 400,
        body: { error: "network_mismatch", message: "This coordinator serves testnet, not mainnet" }
      })
    });
    const err = await client
      .fetchPage({ address: "0x1", network: "mainnet" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransferHistoryRequestError);
    expect((err as TransferHistoryRequestError).status).toBe(400);
    expect((err as TransferHistoryRequestError).serverError).toBe("network_mismatch");
  });

  it("rejects invalid responses", async () => {
    const bodies: unknown[] = [
      null,
      { transactions: "nope", pagination: {} },
      { transactions: [{ id: "a" }], pagination: { limit: 50, count: 1, hasMore: false, nextCursor: null } },
      { transactions: [], pagination: { limit: 50, count: 1, hasMore: false, nextCursor: null } },
      { transactions: [], pagination: { limit: 50, count: 0, hasMore: true, nextCursor: null } },
      { transactions: [], pagination: { limit: 50, count: 0, hasMore: false, nextCursor: "x" } },
      // limit mismatch with the request (default 50)
      page([], null, 2)
    ];
    for (const body of bodies) {
      const client = new TransferHistoryClient({
        baseUrl: "https://coord.example",
        transport: async () => ({ status: 200, body })
      });
      await expect(client.fetchPage({ address: "0x1" })).rejects.toBeInstanceOf(
        TransferHistoryResponseError
      );
    }
  });

  it("iterates pages until hasMore is false", async () => {
    const pages = [page(["a", "b"], "c1"), page(["c"], null)];
    let call = 0;
    const client = new TransferHistoryClient({
      baseUrl: "https://coord.example",
      transport: async () => ({ status: 200, body: pages[call++] })
    });
    const ids: string[] = [];
    for await (const t of client.iterateTransactions({ address: "0x1", limit: 2 })) ids.push(t.id);
    expect(ids).toEqual(["a", "b", "c"]);
    expect(call).toBe(2);
  });

  it("detects a repeated cursor instead of looping", async () => {
    const client = new TransferHistoryClient({
      baseUrl: "https://coord.example",
      transport: async () => ({ status: 200, body: page(["a", "b"], "same") })
    });
    const iterate = async () => {
      for await (const _page of client.iteratePages({ address: "0x1", limit: 2 })) {
        // drain
      }
    };
    await expect(iterate()).rejects.toBeInstanceOf(TransferHistoryCursorLoopError);
  });

  it("is bounded by maxPages and validates it", async () => {
    let call = 0;
    const client = new TransferHistoryClient({
      baseUrl: "https://coord.example",
      transport: async () => ({ status: 200, body: page([`t${call}`], `c${++call}`) })
    });
    let seen = 0;
    for await (const _page of client.iteratePages({ address: "0x1", limit: 2 }, { maxPages: 3 })) {
      seen++;
    }
    expect(seen).toBe(3);
    const bad = async () => {
      for await (const _page of client.iteratePages({ address: "0x1" }, { maxPages: 0 })) {
        // drain
      }
    };
    await expect(bad()).rejects.toBeInstanceOf(TransferHistoryValidationError);
  });

  it("honours cancellation before and between requests", async () => {
    const transport = vi.fn<TransferHistoryTransport>(async () => ({
      status: 200,
      body: page(["a", "b"], "c1")
    }));
    const client = new TransferHistoryClient({ baseUrl: "https://coord.example", transport });

    const pre = new AbortController();
    pre.abort();
    await expect(
      client.fetchPage({ address: "0x1" }, { signal: pre.signal })
    ).rejects.toBeInstanceOf(TransferHistoryAbortedError);
    expect(transport).not.toHaveBeenCalled();

    const mid = new AbortController();
    const iterate = async () => {
      for await (const _page of client.iteratePages(
        { address: "0x1", limit: 2 },
        { signal: mid.signal }
      )) {
        mid.abort();
      }
    };
    await expect(iterate()).rejects.toBeInstanceOf(TransferHistoryAbortedError);
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
