import { describe, it, expect } from "vitest";
import {
  buildPublicTransferReceipt,
  type PublicTransferReceiptInput,
} from "../src/receipts/index.js";

const ETH_TX = "0x" + "a".repeat(64);
const STELLAR_TX = "b".repeat(64);
const ETH_REFUND = "0x" + "c".repeat(64);
const STELLAR_REFUND = "d".repeat(64);

function baseInput(overrides: Partial<PublicTransferReceiptInput> = {}): PublicTransferReceiptInput {
  return {
    orderId: "order-123",
    direction: "eth-to-xlm",
    status: "completed",
    amount: "1.5",
    fromToken: "ETH",
    toToken: "XLM",
    estimatedAmount: "15000",
    networkMode: "testnet",
    ethTxHash: ETH_TX,
    stellarTxHash: STELLAR_TX,
    generatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("buildPublicTransferReceipt", () => {
  it("projects an ETH to XLM transfer with confirmed references", () => {
    const receipt = buildPublicTransferReceipt(baseInput());

    expect(receipt.schemaVersion).toBe(1);
    expect(receipt.orderId).toBe("order-123");
    expect(receipt.status).toBe("completed");
    expect(receipt.network.sourceLabel).toBe("Ethereum Sepolia");
    expect(receipt.network.destinationLabel).toBe("Stellar Testnet");
    expect(receipt.source).toMatchObject({
      chain: "ethereum",
      token: "ETH",
      amount: { value: "1.5", decimals: 18, exact: true },
    });
    expect(receipt.destination).toMatchObject({
      chain: "stellar",
      token: "XLM",
      amount: { value: "15000", decimals: 7, exact: true },
    });

    expect(receipt.references.map((reference) => reference.kind)).toEqual(["lock", "claim"]);
    expect(receipt.references[0]).toMatchObject({
      label: "Lock",
      chain: "ethereum",
      hash: ETH_TX,
      explorerLabel: "Etherscan",
      explorerUrl: `https://sepolia.etherscan.io/tx/${ETH_TX}`,
      status: "confirmed",
    });
    expect(receipt.references[1]).toMatchObject({
      label: "Claim",
      chain: "stellar",
      hash: STELLAR_TX,
      explorerLabel: "Stellar Expert",
      explorerUrl: `https://stellar.expert/explorer/testnet/tx/${STELLAR_TX}`,
      status: "confirmed",
    });
    expect(receipt.incomplete).toEqual([]);
    expect(receipt.generatedAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("projects an XLM to ETH mainnet transfer in the opposite direction", () => {
    const receipt = buildPublicTransferReceipt(
      baseInput({
        direction: "xlm-to-eth",
        status: "completed",
        amount: "250.25",
        fromToken: "XLM",
        toToken: "ETH",
        estimatedAmount: "0.025",
        networkMode: "mainnet",
        ethTxHash: ETH_TX,
        stellarTxHash: STELLAR_TX,
      }),
    );

    expect(receipt.network.sourceLabel).toBe("Stellar Mainnet");
    expect(receipt.network.destinationLabel).toBe("Ethereum Mainnet");
    expect(receipt.source).toMatchObject({
      chain: "stellar",
      token: "XLM",
      amount: { value: "250.25", decimals: 7 },
    });
    expect(receipt.destination).toMatchObject({
      chain: "ethereum",
      token: "ETH",
      amount: { value: "0.025", decimals: 18 },
    });
    expect(receipt.references[0]).toMatchObject({
      kind: "lock",
      chain: "stellar",
      explorerUrl: `https://stellar.expert/explorer/public/tx/${STELLAR_TX}`,
    });
    expect(receipt.references[1]).toMatchObject({
      kind: "claim",
      chain: "ethereum",
      explorerUrl: `https://etherscan.io/tx/${ETH_TX}`,
    });
    expect(receipt.incomplete).toEqual([]);
  });

  it("keeps explicit incomplete states when references are missing", () => {
    const receipt = buildPublicTransferReceipt(
      baseInput({
        status: "pending",
        ethTxHash: null,
        stellarTxHash: undefined,
      }),
    );

    expect(receipt.status).toBe("pending");
    expect(receipt.references).toHaveLength(2);
    expect(receipt.references.every((reference) => reference.status === "missing")).toBe(true);
    expect(receipt.references.every((reference) => reference.hash === null)).toBe(true);
    expect(receipt.references.every((reference) => reference.explorerUrl === null)).toBe(true);
    expect(receipt.incomplete.map((entry) => entry.field)).toEqual([
      "lock_reference",
      "claim_reference",
    ]);
  });

  it("keeps missing references explicit in the XLM to ETH direction too", () => {
    const receipt = buildPublicTransferReceipt(
      baseInput({
        direction: "xlm-to-eth",
        status: "pending",
        amount: "250",
        fromToken: "XLM",
        toToken: "ETH",
        estimatedAmount: "0.025",
        ethTxHash: null,
        stellarTxHash: null,
      }),
    );

    expect(receipt.references[0]).toMatchObject({ kind: "lock", chain: "stellar", status: "missing" });
    expect(receipt.references[1]).toMatchObject({ kind: "claim", chain: "ethereum", status: "missing" });
    expect(receipt.incomplete.map((entry) => entry.field)).toEqual([
      "lock_reference",
      "claim_reference",
    ]);
  });

  it("marks a malformed hash as missing without echoing the raw value", () => {
    const badHash = "0xnot-a-transaction-hash";
    const receipt = buildPublicTransferReceipt(baseInput({ ethTxHash: badHash }));

    expect(receipt.references[0].status).toBe("missing");
    expect(receipt.references[0].reason).toBe("invalid_hash");
    expect(JSON.stringify(receipt)).not.toContain(badHash);
  });

  it("formats long values exactly without floating point loss", () => {
    const longEthAmount = "1234567890123456789012345678901234567890.123456789012345678";
    const longXlmAmount = "98765432109876543210.1234567";
    const receipt = buildPublicTransferReceipt(
      baseInput({
        orderId: "o".repeat(80),
        amount: longEthAmount,
        estimatedAmount: longXlmAmount,
      }),
    );

    expect(receipt.orderId).toBe("o".repeat(80));
    expect(receipt.source.amount.value).toBe(longEthAmount);
    expect(receipt.destination.amount.value).toBe(longXlmAmount);
    expect(receipt.incomplete).toEqual([]);
  });

  it("omits secrets and unrelated private fields from the projection", () => {
    const input = baseInput() as PublicTransferReceiptInput & Record<string, unknown>;
    const sensitiveValues = [
      "S" + "A".repeat(55),
      "0xdeadbeefpreimage",
      "0x1234567890abcdef1234567890abcdef12345678",
      "internal-note-for-support",
      "sk-live-should-never-appear",
      "raw-coordinator-payload",
    ];

    Object.assign(input, {
      preimage: sensitiveValues[1],
      secret: sensitiveValues[0],
      senderAddress: sensitiveValues[2],
      privateNotes: sensitiveValues[3],
      apiKey: sensitiveValues[4],
      rawResponse: sensitiveValues[5],
    });

    const receipt = buildPublicTransferReceipt(input);
    const serialized = JSON.stringify(receipt);

    for (const value of sensitiveValues) {
      expect(serialized).not.toContain(value);
    }
    for (const key of ["preimage", "secret", "senderAddress", "privateNotes", "apiKey", "rawResponse"]) {
      expect(receipt).not.toHaveProperty(key);
    }
  });

  it("refuses an order id that looks like a secret", () => {
    const secret = "S" + "A".repeat(55);
    const receipt = buildPublicTransferReceipt(baseInput({ orderId: secret }));

    expect(receipt.orderId).toBeNull();
    expect(receipt.incomplete.map((entry) => entry.field)).toContain("order_id");
    expect(JSON.stringify(receipt)).not.toContain(secret);
  });

  it("includes a labelled refund reference for refunded transfers", () => {
    const receipt = buildPublicTransferReceipt(
      baseInput({
        status: "cancelled",
        refundTxHash: ETH_REFUND,
        refundNetwork: "ethereum",
      }),
    );

    expect(receipt.status).toBe("refunded");
    expect(receipt.references.map((reference) => reference.kind)).toEqual([
      "lock",
      "claim",
      "refund",
    ]);
    expect(receipt.references[2]).toMatchObject({
      label: "Refund",
      chain: "ethereum",
      hash: ETH_REFUND,
      explorerUrl: `https://sepolia.etherscan.io/tx/${ETH_REFUND}`,
      status: "confirmed",
    });
  });

  it("uses the refund hash network when the network is not supplied", () => {
    const receipt = buildPublicTransferReceipt(
      baseInput({
        direction: "xlm-to-eth",
        status: "cancelled",
        refundTxHash: STELLAR_REFUND,
      }),
    );

    expect(receipt.references[2]).toMatchObject({
      kind: "refund",
      chain: "stellar",
      explorerUrl: `https://stellar.expert/explorer/testnet/tx/${STELLAR_REFUND}`,
    });
  });

  it("reports unformattable amounts instead of guessing", () => {
    const receipt = buildPublicTransferReceipt(
      baseInput({ amount: "not-an-amount", estimatedAmount: "-5" }),
    );

    expect(receipt.source.amount).toMatchObject({ value: "Unavailable", exact: false });
    expect(receipt.destination.amount).toMatchObject({ value: "Unavailable", exact: false });
    expect(receipt.incomplete.filter((entry) => entry.field === "amount")).toHaveLength(2);
  });
});
