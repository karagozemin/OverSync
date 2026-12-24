import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  parseEventLogs
} from "viem";
import { HTLC_ESCROW_ABI } from "./abi.js";
import * as Errors from "../errors/index.js";
const { OverSyncError, OverSyncErrorCode, normalizeError, normalizeProviderReadError } = Errors;
import { assertValidSecretFormat } from "../secrets/index.js";

export { HTLC_ESCROW_ABI } from "./abi.js";

export interface EthereumHTLCClientOptions {
  /** Address of the deployed HTLCEscrow contract. */
  address: Address;
  publicClient: PublicClient;
  /** Optional wallet client. Read-only operations don't need it. */
  walletClient?: WalletClient;
}

export interface CreateOrderInput {
  beneficiary: Address;
  refundAddress: Address;
  /** address(0) for native ETH, ERC20 address otherwise. */
  token: Address;
  /** Amount in atomic units (wei for ETH, token decimals otherwise). */
  amount: bigint;
  safetyDeposit: bigint;
  /** 32-byte digest from hashOrderPreimage(nextOrderId, preimage). */
  hashlock: Hex;
  /** Timelock duration in seconds (added to block.timestamp). */
  timelockSeconds: bigint;
}

export interface OrderData {
  sender: Address;
  beneficiary: Address;
  refundAddress: Address;
  token: Address;
  amount: bigint;
  safetyDeposit: bigint;
  hashlock: Hex;
  timelock: bigint;
  createdAt: bigint;
  finalisedAt: bigint;
  status: 0 | 1 | 2;
  preimageKeccak: Hex;
}

/**
 * Type-safe wrapper around the OverSync `HTLCEscrow` contract.
 *
 * The class intentionally avoids hiding viem — both `publicClient` and
 * `walletClient` are passed in directly so callers can plug in any
 * wallet (MetaMask, WalletConnect, headless private key, etc).
 */
export class EthereumHTLCClient {
  public readonly address: Address;
  private readonly publicClient: PublicClient;
  private readonly walletClient?: WalletClient;

  constructor(opts: EthereumHTLCClientOptions) {
    this.address = opts.address;
    this.publicClient = opts.publicClient;
    this.walletClient = opts.walletClient;
  }

  private requireWallet(): WalletClient {
    if (!this.walletClient) {
      throw new OverSyncError("This operation requires a wallet client (signer).", OverSyncErrorCode.VALIDATION_FAILED);
    }
    return this.walletClient;
  }

  async createOrder(input: CreateOrderInput): Promise<{ txHash: Hex; orderId: bigint }> {
    try {
      const wallet = this.requireWallet();
      assertValidSecretFormat(input.hashlock, "hashlock");
      const account = wallet.account;
      if (!account) {
        throw new OverSyncError("walletClient.account is required to send transactions", OverSyncErrorCode.VALIDATION_FAILED);
      }
      const value =
        input.token === "0x0000000000000000000000000000000000000000"
          ? input.amount + input.safetyDeposit
          : input.safetyDeposit;

      const { request, result } = await this.publicClient.simulateContract({
        address: this.address,
        abi: HTLC_ESCROW_ABI,
        functionName: "createOrder",
        args: [
          input.beneficiary,
          input.refundAddress,
          input.token,
          input.amount,
          input.safetyDeposit,
          input.hashlock,
          input.timelockSeconds
        ],
        account: account.address,
        value
      });

      const txHash = await wallet.writeContract(request);
      return { txHash, orderId: result as bigint };
    } catch (err) {
      throw normalizeError(err);
    }
  }

  async claimOrder(orderId: bigint, preimage: Hex): Promise<Hex> {
    try {
      const wallet = this.requireWallet();
      assertValidSecretFormat(preimage, "preimage");
      if (!wallet.account) {
        throw new OverSyncError("walletClient.account is required", OverSyncErrorCode.VALIDATION_FAILED);
      }
      const { request } = await this.publicClient.simulateContract({
        address: this.address,
        abi: HTLC_ESCROW_ABI,
        functionName: "claimOrder",
        args: [orderId, preimage],
        account: wallet.account.address
      });
      return await wallet.writeContract(request);
    } catch (err) {
      throw normalizeError(err);
    }
  }

  async refundOrder(orderId: bigint): Promise<Hex> {
    try {
      const wallet = this.requireWallet();
      if (!wallet.account) {
        throw new OverSyncError("walletClient.account is required", OverSyncErrorCode.VALIDATION_FAILED);
      }
      const { request } = await this.publicClient.simulateContract({
        address: this.address,
        abi: HTLC_ESCROW_ABI,
        functionName: "refundOrder",
        args: [orderId],
        account: wallet.account.address
      });
      return await wallet.writeContract(request);
    } catch (err) {
      throw normalizeError(err);
    }
  }

  async getOrder(orderId: bigint): Promise<OrderData> {
    try {
      const result = (await this.publicClient.readContract({
        address: this.address,
        abi: HTLC_ESCROW_ABI,
        functionName: "getOrder",
        args: [orderId]
      })) as OrderData;
      return result;
    } catch (err) {
      throw normalizeProviderReadError(err);
    }
  }

  /**
   * Helper to extract the `orderId` from a `createOrder` tx receipt.
   */
  async waitForOrderCreation(txHash: Hex): Promise<bigint> {
    try {
      const receipt = await this.publicClient.waitForTransactionReceipt({ hash: txHash });
      const events = parseEventLogs({
        abi: HTLC_ESCROW_ABI,
        eventName: "OrderCreated",
        logs: receipt.logs
      });
      const first = events[0];
      if (!first) {
        throw new OverSyncError("OrderCreated event not found in receipt", OverSyncErrorCode.VALIDATION_FAILED);
      }
      return first.args.orderId as bigint;
    } catch (err) {
      throw normalizeError(err);
    }
  }
}
