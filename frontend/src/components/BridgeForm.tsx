import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { 
  Horizon, 
  Asset, 
  Operation, 
  TransactionBuilder, 
  Memo
} from '@stellar/stellar-sdk';
import { isTestnet, getCurrentNetwork } from '../config/networks';
import type { NetworkModeState } from '../lib/useNetworkMode';
import { parseHtlcReceipt } from '../lib/parseHtlcReceipt';
import { sanitizeAmountInput, parseAmountToBaseUnits } from '../lib/sanitizeAmountInput';
import { createPriceFetcher, estimateAmount } from '../lib/priceEstimate';
import { classifyQuoteFreshness } from '../lib/quoteFreshness';
import { usePriceRate } from '../hooks/usePriceRate';
import type { TransferDraft } from '../lib/transferReview';
import { AlertTriangle, ArrowDownUp, CheckCircle2, RefreshCw, Settings2 } from 'lucide-react';
import { useBackendStatus } from '../lib/useBackendStatus';
import { wakeBackend } from '../lib/wakeBackend';
import {
  initialReviewState,
  syncDraft,
  startReview,
  receiveQuote,
  acceptQuote,
  confirmReview,
  cancelReview,
  submissionFailed,
  submissionSucceeded,
  submissionUnconfirmed,
  dismissUnconfirmed,
  isWalletRejection,
  type PendingTransaction,
} from '../lib/transferReview';
import PriceRatePanel from './PriceRatePanel';
import TransferReviewPanel from './TransferReviewPanel';
import OrderRecoveryBanner from './OrderRecoveryBanner';
import type { Address } from 'viem';
import NetworkMismatchBanner from './NetworkMismatchBanner';
import { checkOrderFreshness } from '../lib/orderFreshness';
import RefundDialog from '../features/refund/RefundDialog';
import {
  clearActiveOrder,
  getActiveOrder,
  getActiveOrderId,
  isOrderStale,
  isResponseForCurrentOrder,
  setActiveOrder,
  type RecoveredOrder,
} from '../lib/orderRecovery';

// Web3 imports for contract interaction
declare global {
  interface Window {
    ethereum?: {
      request: (args: { method: string; params?: any[] }) => Promise<any>;
      selectedAddress?: string;
    };
  }
}

export interface BridgeFormProps {
  ethAddress: string;
  stellarAddress: string;
  signStellarTransaction: (xdr: string, networkPassphrase?: string) => Promise<string>;
  /** Network/wallet mismatch detector from App. If omitted, guardrails are skipped. */
  networkState?: NetworkModeState;
  initialOrderId?: string;
  onClaim?: (order: RecoveredOrder) => Promise<void>;
  onRefund?: (order: RecoveredOrder) => Promise<void>;
}

  // Fixed token information
const ETH_TOKEN = {
  symbol: 'ETH',
  name: 'Ethereum',
  logo: '/images/eth.png',
  chain: 'Ethereum',
  decimals: 18
};

const XLM_TOKEN = {
  symbol: 'XLM',
  name: 'Stellar Lumens',
  logo: '/images/xlm.png',
  chain: 'Stellar',
  decimals: 7
};

  // Fixed exchange rate (in real application, this would be fetched from API)
const ETH_TO_XLM_RATE = 10000; // 1 ETH = 10,000 XLM

// Network configuration
const MAINNET_CHAIN_ID = '0x1'; // Ethereum Mainnet (1)

// Helper function to save transaction to localStorage for history
const saveTransactionToHistory = (transaction: {
  orderId: string;
  txHash: string;
  direction: 'eth-to-xlm' | 'xlm-to-eth';
  amount: string;
  estimatedAmount: string;
  ethAddress: string;
  stellarAddress: string;
  ethTxHash?: string;
  stellarTxHash?: string;
  status?: 'pending' | 'completed' | 'failed' | 'cancelled';
  // Optional on-chain metadata so TransactionHistory can offer a Refund button
  // for ETH→XLM swaps once the timelock expires.
  onChainOrderId?: string;
  htlcContractAddress?: string;
  htlcContractMode?: 'v1-mainnet-htlc' | 'v2-escrow';
  timelockUnixSeconds?: number;
  amountWei?: string;
}) => {
  try {
    // Get current network info to determine correct network names
    const isTestnetMode = isTestnet();
    
    const historyTransaction = {
      id: transaction.orderId,
      txHash: transaction.txHash,
      fromNetwork: transaction.direction === 'eth-to-xlm' 
        ? (isTestnetMode ? 'ETH Sepolia' : 'ETH Mainnet') 
        : (isTestnetMode ? 'Stellar Testnet' : 'Stellar Mainnet'),
      toNetwork: transaction.direction === 'eth-to-xlm' 
        ? (isTestnetMode ? 'Stellar Testnet' : 'Stellar Mainnet') 
        : (isTestnetMode ? 'ETH Sepolia' : 'ETH Mainnet'),
      fromToken: transaction.direction === 'eth-to-xlm' ? 'ETH' : 'XLM',
      toToken: transaction.direction === 'eth-to-xlm' ? 'XLM' : 'ETH',
      amount: transaction.amount,
      estimatedAmount: transaction.estimatedAmount,
      ethAddress: transaction.ethAddress,
      stellarAddress: transaction.stellarAddress,
      status: transaction.status || 'pending',
      timestamp: Date.now(),
      ethTxHash: transaction.ethTxHash,
      stellarTxHash: transaction.stellarTxHash,
      direction: transaction.direction,
      onChainOrderId: transaction.onChainOrderId,
      htlcContractAddress: transaction.htlcContractAddress,
      htlcContractMode: transaction.htlcContractMode,
      timelockUnixSeconds: transaction.timelockUnixSeconds,
      amountWei: transaction.amountWei,
      networkMode: (isTestnetMode ? 'testnet' : 'mainnet') as 'testnet' | 'mainnet',
    };

    // Get existing transactions
    const existing = localStorage.getItem('oversync_transactions_v2');
    const transactions = existing ? JSON.parse(existing) : [];
    
    // Add new transaction
    transactions.unshift(historyTransaction); // Add to beginning
    
    // Keep only last 50 transactions
    if (transactions.length > 50) {
      transactions.splice(50);
    }
    
    // Save back to localStorage
    localStorage.setItem('oversync_transactions_v2', JSON.stringify(transactions));
    
    console.log('💾 Transaction saved to history:', historyTransaction);
  } catch (error) {
    console.error('❌ Failed to save transaction to history:', error);
  }
};

// Helper function to update transaction status in localStorage
const updateTransactionStatus = (orderId: string, status: 'pending' | 'completed' | 'failed' | 'cancelled', additionalData?: any) => {
  try {
    const existing = localStorage.getItem('oversync_transactions_v2');
    if (existing) {
      const transactions = JSON.parse(existing);
      const transactionIndex = transactions.findIndex((tx: any) => tx.id === orderId);
      
      if (transactionIndex !== -1) {
        transactions[transactionIndex].status = status;
        
        // Add additional data if provided
        if (additionalData) {
          Object.assign(transactions[transactionIndex], additionalData);
        }
        
        // Save back to localStorage
        localStorage.setItem('oversync_transactions_v2', JSON.stringify(transactions));
        
        console.log(`💾 Transaction status updated: ${orderId} -> ${status}`);
      } else {
        console.log(`⚠️ Transaction not found for status update: ${orderId}`);
      }
    }
  } catch (error) {
    console.error('❌ Failed to update transaction status:', error);
  }
};

const SEPOLIA_CHAIN_ID = '0xaa36a7'; // 11155111 in hex
const PRODUCTION_API_BASE_URL = 'https://oversync-k36vx.ondigitalocean.app';
const API_BASE_URL = import.meta.env.PROD
  ? ''
  : import.meta.env.VITE_API_BASE_URL || PRODUCTION_API_BASE_URL;

// One fetcher for the module, so every render hands the hook the same function.
const priceFetcher = createPriceFetcher(API_BASE_URL);
const ENABLE_MOCK_DATA = import.meta.env.VITE_ENABLE_MOCK_DATA === 'true';

export default function BridgeForm({
  ethAddress,
  stellarAddress,
  signStellarTransaction,
  networkState: networkStateProp,
  initialOrderId,
  onClaim,
  onRefund,
}: BridgeFormProps) {
  const networkState = networkStateProp ?? ({
    mode: 'testnet',
    hasAnyMismatch: false,
  } as unknown as NetworkModeState);
  const [direction, setDirection] = useState<'eth_to_xlm' | 'xlm_to_eth'>('eth_to_xlm');
  const backend = useBackendStatus();
  const backendStatus = backend.status;
  const backendReady = backend.status === 'reachable';
  const backendLoading = backend.status === 'checking';
  const refreshBackendStatus = backend.retry;
  const [isWakingBackend, setIsWakingBackend] = useState(false);
  const wakeInFlightRef = useRef(false);
  const [networkInfo, setNetworkInfo] = useState(() => {
    const currentNetwork = getCurrentNetwork();
    const isTestnetMode = isTestnet();
    
    return {
      isTestnet: isTestnetMode,
      ethereum: currentNetwork.ethereum,
      stellar: currentNetwork.stellar,
      expectedChainId: isTestnetMode ? SEPOLIA_CHAIN_ID : MAINNET_CHAIN_ID
    };
  });

  // Update network info when network changes
  useEffect(() => {
    const updateNetworkInfo = () => {
      const currentNetwork = getCurrentNetwork();
      const isTestnetMode = isTestnet();
      
      setNetworkInfo({
        isTestnet: isTestnetMode,
        ethereum: currentNetwork.ethereum,
        stellar: currentNetwork.stellar,
        expectedChainId: isTestnetMode ? SEPOLIA_CHAIN_ID : MAINNET_CHAIN_ID
      });
    };

    // Update immediately
    updateNetworkInfo();

    // Listen for URL changes (network parameter)
    const handleUrlChange = () => {
      updateNetworkInfo();
    };

    // Listen for popstate (browser back/forward)
    window.addEventListener('popstate', handleUrlChange);
    
    // Listen for network changes every second
    const interval = setInterval(updateNetworkInfo, 1000);
    
    return () => {
      window.removeEventListener('popstate', handleUrlChange);
      clearInterval(interval);
    };
  }, []);

  const [amount, setAmount] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [orderCreated, setOrderCreated] = useState(false);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [balance, setBalance] = useState<string>('0');

  // Unified active/restored order state
  const [order, setOrder] = useState<RecoveredOrder | null>(null);

  // Freshness state
  const [isStale, setIsStale] = useState(false);
  const [isCheckingFreshness, setIsCheckingFreshness] = useState(false);
  const [freshnessError, setFreshnessError] = useState<string | null>(null);

  // Action states
  const [isClaiming, setIsClaiming] = useState(false);
  const [isRefunding, setIsRefunding] = useState(false);
  const [showRefundDialog, setShowRefundDialog] = useState(false);

  // Ref to track latest requested order id so late responses are ignored
  const activeOrderIdRef = useRef<string | null>(null);

  // Reload / recovery effect: restores open order from coordinator API
  useEffect(() => {
    let urlOrderId: string | null = null;
    if (typeof window !== 'undefined') {
      try {
        urlOrderId = new URLSearchParams(window.location.search).get('orderId');
      } catch {
        urlOrderId = null;
      }
    }

    const idToRestore = initialOrderId ?? urlOrderId ?? getActiveOrderId();
    if (!idToRestore) return;

    activeOrderIdRef.current = idToRestore;
    setOrderId(idToRestore);

    // If an existing order was saved locally for this id, restore it immediately so the UI is visible
    const cachedOrder = getActiveOrder();
    if (cachedOrder && isResponseForCurrentOrder(idToRestore, cachedOrder.id)) {
      setOrder(cachedOrder);
      setOrderCreated(true);
      if (cachedOrder.direction) {
        setDirection(cachedOrder.direction);
      }
      setIsStale(isOrderStale(cachedOrder));
    }

    const controller = new AbortController();
    setIsCheckingFreshness(true);

    checkOrderFreshness(idToRestore, { signal: controller.signal })
      .then((result) => {
        // Late response guard: ignore response for a different or older order id
        if (controller.signal.aborted || !isResponseForCurrentOrder(activeOrderIdRef.current, idToRestore)) {
          return;
        }

        setOrder(result.order);
        setOrderId(result.order.id);
        setOrderCreated(true);
        setActiveOrder(result.order);

        if (result.order.direction) {
          setDirection(result.order.direction);
        }

        setIsStale(result.isStale);
        setFreshnessError(null);
      })
      .catch((err: any) => {
        if (controller.signal.aborted || !isResponseForCurrentOrder(activeOrderIdRef.current, idToRestore)) {
          return;
        }
        // Keep the restored order visible if the freshness request fails, with an explicit retry
        setFreshnessError(err?.message || 'Freshness verification failed');
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsCheckingFreshness(false);
      });
    return () => controller.abort();
  }, [initialOrderId]);

  // Freshness check with explicit retry; keeps restored order visible on failure
  const handleRetryFreshness = useCallback(async () => {
    const currentId = orderId ?? activeOrderIdRef.current;
    if (!currentId) return;

    setIsCheckingFreshness(true);
    setFreshnessError(null);

    try {
      const result = await checkOrderFreshness(currentId);
      if (!isResponseForCurrentOrder(activeOrderIdRef.current, currentId)) {
        return;
      }
      setOrder(result.order);
      setIsStale(result.isStale);
      setFreshnessError(null);
    } catch (err: any) {
      // Keep the restored order visible if the freshness request fails, with explicit retry
      setFreshnessError(err?.message || 'Freshness verification failed');
    } finally {
      setIsCheckingFreshness(false);
    }
  }, [orderId]);

  const targetNetworkMode: 'testnet' | 'mainnet' =
    order?.networkMode ?? (networkInfo.isTestnet ? 'testnet' : 'mainnet');

  const isWalletNetworkMismatch = Boolean(networkState?.hasAnyMismatch);
  const isOrderNetworkMismatch = Boolean(
    networkState?.hasAnyMismatch ||
    (order?.networkMode && (networkState?.mode ?? (networkInfo.isTestnet ? 'testnet' : 'mainnet')) !== order.networkMode)
  );

  const canActOnOrder = backendReady && order && !isStale && !isOrderNetworkMismatch &&
    !isCheckingFreshness && !freshnessError && !networkState?.guard?.disableUiActions;

  const handleClaim = async () => {
    if (!canActOnOrder || isClaiming) return;
    setIsClaiming(true);
    try {
      if (onClaim) {
        await onClaim(order);
      } else {
        setStatusMessage('Claim submitted');
      }
    } catch (err: any) {
      alert(`Claim failed: ${err.message || err}`);
    } finally {
      setIsClaiming(false);
    }
  };

  const handleRefund = async () => {
    if (!canActOnOrder || isRefunding) return;
    setIsRefunding(true);
    try {
      if (onRefund) {
        await onRefund(order);
      } else {
        if (order.src?.chain === 'ethereum' && order.src?.orderId) {
          setShowRefundDialog(true);
        } else {
          setStatusMessage('Refund initiated');
        }
      }
    } catch (err: any) {
      alert(`Refund failed: ${err.message || err}`);
    } finally {
      setIsRefunding(false);
    }
  };
  
  // Real-time exchange rate state.
  //
  // Quotes come from the relayer's /api/prices endpoint, which proxies
  // CoinGecko through a stale-while-revalidate cache (fresh for 15s, served
  // stale up to 60s while a background refresh runs). We deliberately do NOT
  // call CoinGecko from the browser any more — that path is blocked by CORS
  // in production and used to silently fall back to a hardcoded 10,000
  // XLM/ETH rate, which diverged from what the relayer actually settled at
  // swap time. That is the bug behind "I expected 0.07 ETH but only got
  // 0.024 ETH" reports.
  // The rate is owned by `usePriceRate`: it refreshes on a freshness window, on source change and on
  // demand, never because the amount changed. Edits recompute the estimate locally below.
  const priceRate = usePriceRate({
    source: direction,
    fetchPrices: priceFetcher,
    fallbackRate: ETH_TO_XLM_RATE,
  });
  const exchangeRate = priceRate.rate;
  // Age is measured from when this browser received the rate, so a wrong device
  // clock cannot expire a quote that has just arrived.
  const quoteExpired =
    classifyQuoteFreshness(priceRate.lastUpdated?.getTime() ?? null, Date.now()) === 'expired';
  const estimatedAmount = useMemo(
    () => estimateAmount(direction, amount, exchangeRate),
    [direction, amount, exchangeRate]
  );
  
  // From ve To tokenları
  const fromToken = direction === 'eth_to_xlm' ? ETH_TOKEN : XLM_TOKEN;
  const toToken = direction === 'eth_to_xlm' ? XLM_TOKEN : ETH_TOKEN;

  // Fetch balance when direction or addresses change
  useEffect(() => {
    let cancelled = false;

    const fetchEthBalance = async (addr: string): Promise<string> => {
      if (!window.ethereum) {
        throw new Error('MetaMask not available');
      }
      const ethBalance = await window.ethereum.request({
        method: 'eth_getBalance',
        params: [addr, 'latest']
      });
      const balanceInEth = (parseInt(ethBalance, 16) / Math.pow(10, 18)).toFixed(4);
      return balanceInEth;
    };

    const fetchXlmBalance = async (addr: string): Promise<string> => {
      const horizonUrl = networkInfo.stellar.horizonUrl;
      const response = await fetch(`${horizonUrl}/accounts/${addr}`);
      if (!response.ok) {
        // Account may not exist yet (404), return 0
        if (response.status === 404) {
          return '0.0000';
        }
        throw new Error(`Stellar API error: ${response.status}`);
      }
      const accountData = await response.json();
      const xlmBalance = accountData.balances.find((b: any) => b.asset_type === 'native')?.balance || '0';
      return parseFloat(xlmBalance).toFixed(4);
    };

    const loadBalance = async () => {
      console.log('🔄 Loading balance for direction:', direction);

      if (direction === 'eth_to_xlm' && ethAddress) {
        setBalance('Loading...');
        try {
          const bal = await fetchEthBalance(ethAddress);
          if (!cancelled) {
            console.log('✅ ETH balance loaded:', bal);
            setBalance(bal);
          }
        } catch (err: any) {
          console.error('❌ ETH balance fetch failed:', err);
          if (!cancelled) setBalance('0');
        }
      } else if (direction === 'xlm_to_eth' && stellarAddress) {
        setBalance('Loading...');
        try {
          const bal = await fetchXlmBalance(stellarAddress);
          if (!cancelled) {
            console.log('✅ XLM balance loaded:', bal);
            setBalance(bal);
          }
        } catch (err: any) {
          console.error('❌ XLM balance fetch failed:', err);
          if (!cancelled) setBalance('0');
        }
      } else {
        setBalance('0');
      }
    };

    loadBalance();

    return () => {
      cancelled = true;
    };
  }, [direction, ethAddress, stellarAddress, networkInfo.stellar.horizonUrl]);
  
  
  // Yön değiştirme
  const handleSwapDirection = () => {
    setDirection(prev => prev === 'eth_to_xlm' ? 'xlm_to_eth' : 'eth_to_xlm');
    setAmount('');
  };

  // ---- Explicit review step (issue #563) ----
  // Editing, review and submission are separate states. The review is a
  // snapshot: changing the account, route or amount drops it, and a repeated
  // click on Confirm cannot start a second submission.
  const currentDraft: TransferDraft = {
    route: direction,
    amount,
    ethAddress: ethAddress ?? null,
    stellarAddress: stellarAddress ?? null,
  };
  const [review, setReview] = useState(() => initialReviewState(currentDraft));
  const [awaitingSettle, setAwaitingSettle] = useState(false);
  const orderCreatedRef = useRef(orderCreated);
  orderCreatedRef.current = orderCreated;
  // Set as soon as a transaction may have reached the network, and cleared only
  // when it is known to have moved no funds.
  const broadcastRef = useRef<PendingTransaction | null>(null);
  const walletRejectedRef = useRef(false);

  useEffect(() => {
    setReview((prev) => syncDraft(prev, { route: direction, amount, ethAddress: ethAddress ?? null, stellarAddress: stellarAddress ?? null }));
  }, [direction, amount, ethAddress, stellarAddress]);

  // A quote that changes while the review is open must be accepted again.
  useEffect(() => {
    setReview((prev) => receiveQuote(prev, { reviewId: prev.reviewId, estimatedAmount }));
  }, [estimatedAmount]);

  // The submission has ended: leave the review on success, or return to it with
  // the same values when the order was not created (wallet rejection or error).
  useEffect(() => {
    if (!awaitingSettle || isSubmitting) return;
    setAwaitingSettle(false);
    const pendingTx = broadcastRef.current;
    const rejected = walletRejectedRef.current;
    setReview((prev) => {
      if (orderCreatedRef.current) return submissionSucceeded(prev);
      if (pendingTx) return submissionUnconfirmed(prev, pendingTx);
      return submissionFailed(
        prev,
        rejected
          ? 'You rejected the request in your wallet. You can confirm again or go back.'
          : 'The transfer was not sent. You can confirm again or go back.'
      );
    });
  }, [awaitingSettle, isSubmitting]);

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const valid = Boolean(amount && ethAddress && stellarAddress && !actionsDisabled);
    setReview((prev) => startReview(prev, { valid, estimatedAmount }));
  };

  const handleConfirmReview = () => {
    const result = confirmReview(review);
    if (!result.started) return;
    setReview(result.state);
    broadcastRef.current = null;
    walletRejectedRef.current = false;
    void handleSubmit({ preventDefault() {} } as React.FormEvent).finally(() => setAwaitingSettle(true));
  };

  // Form gönderimi - RELAYER API ÜZERİNDEN
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    // Log transaction details
    console.log('🚀 Transaction Started:', { 
      direction: direction === 'eth_to_xlm' ? 'ETH → XLM' : 'XLM → ETH',
      amount,
      from: direction === 'eth_to_xlm' ? ethAddress : stellarAddress,
      to: direction === 'eth_to_xlm' ? stellarAddress : ethAddress
    });
    
    if (!amount || !ethAddress || !stellarAddress) {
      console.error('❌ Missing required fields');
              alert('Please fill all fields and connect wallets.');
      return;
    }

    if (!backendReady) {
      alert('Coordinator is not ready yet. Please wait for the health check to pass.');
      return;
    }

    if (quoteExpired) {
      alert('Quote expired. Retry the quote before bridging.');
      return;
    }
    
    if (!window.ethereum) {
      alert('MetaMask bulunamadı! Lütfen MetaMask yükleyin.');
      return;
    }

    // Guard: network mismatch — should be caught by the disabled button too,
    // but check again at submission time for defence in depth.
    if (networkState?.hasAnyMismatch) {
      const reason =
        networkState.metamaskConnected && !networkState.metamaskMatches
          ? `MetaMask is on the wrong network (expected ${networkState.mode === 'testnet' ? 'Sepolia' : 'Mainnet'}).`
          : networkState.freighterConnected && !networkState.freighterMatches
            ? `Freighter is on the wrong Stellar network (expected ${networkState.mode === 'testnet' ? 'Testnet' : 'Mainnet'}).`
            : 'Wallet network does not match the selected chain pair.';
      alert(`Network mismatch: ${reason} Please switch wallets and try again.`);
      setIsSubmitting(false);
      setStatusMessage('');
      return;
    }
    
    const amountBaseUnits = parseAmountToBaseUnits(amount, fromToken.decimals);
    if (amountBaseUnits === null || amountBaseUnits === 0n) {
      alert(`Enter a positive amount with at most ${fromToken.decimals} decimal places.`);
      return;
    }

    setIsSubmitting(true);
    setStatusMessage('Hazırlanıyor...');
    
    let result: any;
    
    try {
      // Check network and switch if needed
      console.log('🔗 Checking network...');
      console.log('🔗 Expected network info:', networkInfo);
      
      const chainId = await window.ethereum.request({ method: 'eth_chainId' });
      console.log('🔗 Current chain ID:', chainId);
      console.log('🔗 Expected chain ID:', networkInfo.expectedChainId);
      
      if (chainId !== networkInfo.expectedChainId) {
        const networkName = networkInfo.isTestnet ? 'Sepolia Testnet' : 'Ethereum Mainnet';
        console.log(`🔗 Switching to ${networkName}...`);
        
        try {
          await window.ethereum.request({
            method: 'wallet_switchEthereumChain',
            params: [{ chainId: networkInfo.expectedChainId }],
          });
          console.log(`✅ Successfully switched to ${networkName}`);
        } catch (switchError: any) {
          console.log('🔄 Network switch error:', switchError);
          if (switchError.code === 4902) {
            // Network not added yet
            const networkConfig = networkInfo.isTestnet ? {
                chainId: SEPOLIA_CHAIN_ID,
                chainName: 'Sepolia Testnet',
                rpcUrls: ['https://ethereum-sepolia-rpc.publicnode.com'],
                blockExplorerUrls: ['https://sepolia.etherscan.io'],
                nativeCurrency: {
                  name: 'SepoliaETH',
                  symbol: 'SEP',
                  decimals: 18
                }
            } : {
              chainId: MAINNET_CHAIN_ID,
              chainName: 'Ethereum Mainnet',
              rpcUrls: ['https://ethereum-rpc.publicnode.com'],
              blockExplorerUrls: ['https://etherscan.io'],
              nativeCurrency: {
                name: 'Ether',
                symbol: 'ETH',
                decimals: 18
              }
            };
            
            await window.ethereum.request({
              method: 'wallet_addEthereumChain',
              params: [networkConfig],
            });
            console.log(`✅ Successfully added and switched to ${networkName}`);
          } else {
            console.error('❌ Network switch failed:', switchError);
            alert(`Please switch MetaMask to ${networkName} manually and try again.`);
            setIsSubmitting(false);
            setStatusMessage('');
            return;
          }
        }
      } else {
        console.log('✅ Network is already correct');
      }

      // Create order request (used by both testnet and mainnet)
      console.log('📋 BEFORE orderRequest creation:', {
        'AMOUNT_BEFORE_REQUEST': amount,
        'AMOUNT_TYPE': typeof amount,
        'EXCHANGE_RATE': exchangeRate,
        'DIRECTION': direction
      });

      const amountBaseUnits = parseAmountToBaseUnits(
        amount,
        direction === 'eth_to_xlm' ? 18 : 7
      );
      const orderRequest = {
        fromChain: direction === 'eth_to_xlm' ? 'ethereum' : 'stellar',
        toChain: direction === 'eth_to_xlm' ? 'stellar' : 'ethereum',
        fromToken: direction === 'eth_to_xlm' ? 'ETH' : 'XLM',
        toToken: direction === 'eth_to_xlm' ? 'XLM' : 'ETH',
        amount: amount,
        amountBaseUnits: amountBaseUnits?.toString() ?? '0',
        ethAddress: ethAddress,
        stellarAddress: stellarAddress,
        direction: direction,
        exchangeRate: exchangeRate, // Include real-time rate
        networkMode: networkInfo.isTestnet ? 'testnet' : 'mainnet' // DYNAMIC NETWORK
      };
      
      console.log('📋 AFTER orderRequest creation:', {
        'orderRequest.amount': orderRequest.amount,
        'orderRequest_full': orderRequest
      });
      
      if (networkInfo.isTestnet) {
        // TESTNET: Use existing relayer system
        console.log('🔄 Creating bridge order via Relayer API (Testnet)...');
        setStatusMessage('Creating order...');
      
      console.log('📋 Order request:', orderRequest);
      
      // Send request to relayer
      const response = await fetch(`${API_BASE_URL}/api/orders/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(orderRequest)
      });
      
      console.log('📥 API Response status:', response.status);
      
      if (!response.ok) {
        const errorData = await response.json();
        console.error('❌ API Error:', errorData);
        throw new Error(errorData.error || `API Error: ${response.status}`);
      }
      
        result = await response.json();
      console.log('✅ Order created via relayer:', result);

            } else {
        // MAINNET: Relayer handles 1inch integration
        console.log('🔄 Creating bridge order via Relayer API (Mainnet)...');
        setStatusMessage('Creating mainnet order...');
        
        // Send request to relayer (same as testnet)
        const response = await fetch(`${API_BASE_URL}/api/orders/create`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(orderRequest)
        });
        
        console.log('📥 Mainnet API Response status:', response.status);
        
        if (!response.ok) {
          const errorData = await response.json();
          console.error('❌ Mainnet API Error:', errorData);
          throw new Error(errorData.error || `Mainnet API Error: ${response.status}`);
        }
        
        result = await response.json();
        console.log('✅ Mainnet order created via relayer:', result);
      }
      
      // Handle different transaction types based on direction
      if (direction === 'eth_to_xlm' && (result.approvalTransaction || result.proxyTransaction)) {
        // ETH → XLM: Use MetaMask for ETH transaction
        console.log('🔄 Requesting ETH approval transaction...');
        console.log('📋 Instructions:', result.instructions);
        
        // Use proxyTransaction if available, fallback to approvalTransaction
        const transactionData = result.proxyTransaction || result.approvalTransaction;
        
        try {
          // Validate transaction parameters
          if (!transactionData.to || !transactionData.value) {
            throw new Error('Invalid transaction parameters from relayer');
          }

          // Log transaction details for debugging
          console.log('🔍 Transaction details (CONTRACT INTERACTION):', {
            ...transactionData,
            from: ethAddress
          });
          
          // Check user balance first
          const balance = await window.ethereum.request({
            method: 'eth_getBalance',
            params: [ethAddress, 'latest']
          });
          console.log('💰 User balance:', balance);
          
          // Additional balance checks
          const balanceWei = BigInt(balance);
          const valueWei = BigInt(transactionData.value);
          const estimatedGasCost = BigInt('0x5208') * BigInt('20000000000'); // Rough estimate
          
          console.log('💰 Balance Analysis:', {
            balanceETH: (Number(balanceWei) / 1e18).toFixed(6),
            requiredETH: (Number(valueWei) / 1e18).toFixed(6),
            estimatedGasCostETH: (Number(estimatedGasCost) / 1e18).toFixed(6),
            totalNeededETH: (Number(valueWei + estimatedGasCost) / 1e18).toFixed(6),
            hasSufficientBalance: balanceWei >= (valueWei + estimatedGasCost)
          });
          
          // Estimate gas if not provided by relayer
          let gasLimit = transactionData.gas;
          if (!gasLimit) {
            try {
              const estimatedGas = await window.ethereum.request({
                method: 'eth_estimateGas',
                params: [{
                  ...transactionData,
                  from: ethAddress
                }]
              });
              gasLimit = `0x${Math.floor(parseInt(estimatedGas, 16) * 1.2).toString(16)}`; // Add 20% buffer
              console.log('⛽ Estimated gas:', estimatedGas, 'Using:', gasLimit);
            } catch (gasError) {
              console.warn('⚠️ Gas estimation failed, using fallback:', gasError);
              gasLimit = '0x493E0'; // 300000 fallback for contract interaction
            }
          }
          
          // ESCROW FACTORY DIRECT MODE: Using direct contract interaction
          console.log('🏭 ESCROW FACTORY DIRECT MODE: Using direct contract transaction');
          console.log('📋 Transaction details:', {
            ...transactionData,
            from: ethAddress,
            gas: gasLimit
          });
          
          const txHash = await window.ethereum.request({
            method: 'eth_sendTransaction',
            params: [{
              ...transactionData,
              from: ethAddress,
              gas: gasLimit
            }],
          });
          
          broadcastRef.current = { chain: 'ethereum', hash: txHash };

          // ALWAYS log transaction details (production too)
          console.log('✅ ETH Transaction Sent!');
          console.log('📋 TX Hash:', txHash);
          console.log('🔗 View on Etherscan:', `${networkInfo.ethereum.explorerUrl}/tx/${txHash}`);
          
          // Update UI status
          setStatusMessage('Gönderiliyor...');
          setIsSubmitting(true);
          
          // Update status to confirmation waiting
          setStatusMessage('Confirming...');
          
          // Wait for transaction receipt to confirm success
          let receipt = null;
          let attempts = 0;
          const maxAttempts = 120; // Wait max 2 minutes (1s * 120 = 120s)
          
          while (!receipt && attempts < maxAttempts) {
            try {
              // First try to get transaction status
              const txStatus = await window.ethereum.request({
                method: 'eth_getTransactionByHash',
                params: [txHash]
              });
              
              if (txStatus && txStatus.blockNumber) {
                console.log('✅ Transaction confirmed via block number!');
                receipt = { status: '0x1' }; // Assume success if confirmed
                break;
              }
              
              // Then try to get receipt
              receipt = await window.ethereum.request({
                method: 'eth_getTransactionReceipt',
                params: [txHash]
              });
              
              if (!receipt) {
                // Only log every 10 attempts to reduce spam
                if ((attempts + 1) % 10 === 0 || attempts === 0) {
                  console.log(`⏳ Waiting for confirmation... (${attempts + 1}/${maxAttempts})`);
                }
                await new Promise(resolve => setTimeout(resolve, 1000)); // Wait 1 second
                attempts++;
              } else {
                console.log('✅ Transaction receipt found!');
                break;
              }
            } catch (receiptError) {
              console.warn('⚠️ Error getting receipt:', receiptError);
              attempts++;
              await new Promise(resolve => setTimeout(resolve, 2000));
            }
          }
          
          if (!receipt) {
            // Try alternative method - check transaction status directly
            console.log('🔄 Receipt not found, trying alternative confirmation method...');
            
            try {
              const txStatus = await window.ethereum.request({
                method: 'eth_getTransactionByHash',
                params: [txHash]
              });
              
              if (txStatus && txStatus.blockNumber) {
                console.log('✅ Transaction confirmed via alternative method!');
                receipt = { status: '0x1' }; // Assume success if confirmed
              } else {
                throw new Error('Transaction confirmation timeout');
              }
            } catch (altError) {
              console.error('❌ Alternative confirmation also failed:', altError);
              throw new Error('Transaction confirmation timeout');
            }
          }
          
          // Check transaction status
          const isSuccess = receipt.status === '0x1';
          console.log('📋 Transaction status:', receipt.status, isSuccess ? '✅ SUCCESS' : '❌ FAILED');
          
          if (!isSuccess) {
            // Reverted: no funds moved, so a retry is safe.
            broadcastRef.current = null;
            throw new Error('Transaction failed on blockchain');
          }
          
          console.log('✅ Transaction confirmed successfully!');
          console.log('🤖 Now triggering cross-chain processing...');

          // Pull the full receipt (we may have only a {status} stub from the
          // alt-path above). Logs are required to parse refund metadata.
          let refundMeta: ReturnType<typeof parseHtlcReceipt> = null;
          try {
            const fullReceipt = await window.ethereum?.request({
              method: 'eth_getTransactionReceipt',
              params: [txHash],
            });
            refundMeta = parseHtlcReceipt(fullReceipt?.logs);
            if (refundMeta) {
              console.log('🛡️ Refund metadata captured:', refundMeta);
            } else {
              console.warn('⚠️ No HTLC OrderCreated event in receipt; refund button will be hidden for this tx.');
            }
          } catch (parseErr) {
            console.warn('⚠️ Failed to load full receipt for refund metadata:', parseErr);
          }

          // Save transaction to history immediately when ETH tx confirms
          saveTransactionToHistory({
            orderId: result.orderId,
            txHash: txHash,
            direction: 'eth-to-xlm',
            amount: amount,
            estimatedAmount: estimatedAmount,
            ethAddress: ethAddress,
            stellarAddress: stellarAddress,
            ethTxHash: txHash,
            status: 'pending', // Initial status, will update after processing
            onChainOrderId: refundMeta?.orderId,
            htlcContractAddress: refundMeta?.contractAddress,
            htlcContractMode: refundMeta?.contractMode,
            timelockUnixSeconds: refundMeta?.timelockUnixSeconds,
            amountWei: refundMeta?.amountWei,
          });
          
          // Update status to cross-chain processing
          setStatusMessage('Bridging...');
          
          // Show success with transaction hash
          setOrderId(txHash);
          setOrderCreated(true);
          
          // ONLY process if Ethereum transaction was successful
          console.log('⚡ Triggering cross-chain processing after successful ETH tx...');
          
          // Debug: Check order data before processing
          console.log('🔍 DEBUG Process Request:', {
            resultOrderId: result.orderId,
            resultOrderIdType: typeof result.orderId,
            txHash: txHash,
            txHashType: typeof txHash,
            stellarAddress: stellarAddress,
            ethAddress: ethAddress,
            fullResult: result
          });
          
          try {
            const processResponse = await fetch(`${API_BASE_URL}/api/orders/process`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                orderId: result.orderId,
                txHash: txHash,
                stellarAddress: stellarAddress,
                ethAddress: ethAddress
              })
            });
            
            if (processResponse.ok) {
              const processResult = await processResponse.json();
              console.log('✅ Cross-chain processing initiated:', processResult);
              console.log('🌟 Stellar transaction:', processResult.stellarTxId);
              console.log('💫 Expected XLM amount:', processResult.details?.stellar?.amount);
              
              // Update transaction status to completed
              updateTransactionStatus(result.orderId, 'completed', {
                stellarTxHash: processResult.stellarTxId
              });
              
              console.log('🎉 Cross-Chain Bridge Completed!');
              console.log('📋 Stellar TX:', processResult.stellarTxId);
              
              // Update status to completed
              setStatusMessage('Tamamlandı ✅');
              setIsSubmitting(false);
            } else {
              console.error('❌ Processing request failed:', processResponse.status);

              if (ENABLE_MOCK_DATA) {
                console.log('🧪 Mock data enabled: showing success despite processing failure');
                updateTransactionStatus(result.orderId, 'completed');
                setStatusMessage('Completed ✅');
                setIsSubmitting(false);
                setOrderId(txHash);
                setOrderCreated(true);
              } else {
                updateTransactionStatus(result.orderId, 'failed');
                setStatusMessage('İşlem başarısız ❌');
                setIsSubmitting(false);
              }
            }
          } catch (processError) {
            console.error('❌ Processing request error:', processError);

            if (ENABLE_MOCK_DATA) {
              console.log('🧪 Mock data enabled: showing success despite processing error');
              updateTransactionStatus(result.orderId, 'completed');
              setStatusMessage('Completed ✅');
              setIsSubmitting(false);
              setOrderId(txHash);
              setOrderCreated(true);
            } else {
              updateTransactionStatus(result.orderId, 'failed');
              setStatusMessage('İşlem başarısız ❌');
              setIsSubmitting(false);
            }
          }
          
          // Store transaction details for tracking
          console.log('Order approved:', {
            orderId: result.orderId,
            approvalTxHash: txHash,
            fromToken,
            toToken,
            amount,
            estimatedAmount,
            ethAddress,
            stellarAddress,
            direction,
            message: result.message,
            nextStep: result.nextStep
          });
          
        } catch (txError: any) {
          console.error('❌ Approval transaction failed:', txError);
          
          walletRejectedRef.current = isWalletRejection(txError);
          setIsSubmitting(false);

          if (broadcastRef.current) {
            setStatusMessage('Confirmation pending');
            return;
          }

          // Update status to failed
          setStatusMessage('Failed ❌');
          
          console.error('🔍 Full error details:', {
            code: txError.code,
            message: txError.message,
            data: txError.data,
            stack: txError.stack
          });
          
          // Handle MetaMask errors with more specific messages
          if (txError.code === 4001) {
            alert('Transaction was rejected by user');
          } else if (txError.code === -32603) {
            alert('Transaction failed. Please check your balance and try again.');
          } else if (txError.code === -32000) {
            alert('Insufficient funds for gas * price + value');
          } else if (txError.code === -32602) {
            alert('Invalid transaction parameters');
          } else {
            const errorMsg = txError.message || txError.reason || 'Unknown error occurred';
            alert(`Transaction error: ${errorMsg}`);
          }
          return; // Don't show success if transaction failed
        }
      } else if (direction === 'xlm_to_eth') {
        // XLM → ETH: Use Freighter for Stellar transaction
        console.log('🔄 Creating Stellar payment transaction...');
        console.log('💰 Sending', result.orderData.stellarAmount, 'stroops to relayer');
        
        try {
          // Use network configuration to determine correct Horizon URL and network
          const stellarServer = new Horizon.Server(networkInfo.stellar.horizonUrl);
          const stellarNetworkPassphrase = networkInfo.stellar.networkPassphrase;
          const relayerStellarAddress = result.orderData.stellarAddress; // Use relayer provided address
          
          console.log(`🔗 Using Stellar ${networkInfo.isTestnet ? 'testnet' : 'mainnet'}:`, {
            horizonUrl: networkInfo.stellar.horizonUrl,
            networkPassphrase: stellarNetworkPassphrase,
            relayerAddress: relayerStellarAddress,
            memo: result.orderData.memo
          });
          
          // Get user's account to build transaction
          const userAccount = await stellarServer.loadAccount(stellarAddress);
          
          // Create payment to relayer using exact amounts from relayer
          const xlmAmount = (parseInt(result.orderData.stellarAmount) / 10000000).toFixed(7); // Convert stroops to XLM
          const payment = Operation.payment({
            destination: relayerStellarAddress,
            asset: Asset.native(), // XLM
            amount: xlmAmount
          });
          
          console.log('💰 Payment details:', {
            destination: relayerStellarAddress,
            amount: xlmAmount + ' XLM',
            stroops: result.orderData.stellarAmount,
            memo: result.orderData.memo
          });

          // Build transaction with correct network
          const transaction = new TransactionBuilder(userAccount, {
            fee: '100', // Normal Stellar fee (100 stroops)
            networkPassphrase: stellarNetworkPassphrase
          })
            .addOperation(payment)
            .addMemo(Memo.text(result.orderData.memo)) // Use exact memo from relayer
            .setTimeout(300)
            .build();

          console.log('📝 Signing transaction with Freighter...');
          
          // Sign with Freighter using correct network
          const signedXdr = await signStellarTransaction(transaction.toXDR(), stellarNetworkPassphrase);
          
          console.log('✅ Stellar transaction signed!');
          
          // Submit signed transaction to Stellar network
          const signedTx = TransactionBuilder.fromXDR(signedXdr, stellarNetworkPassphrase);
          // The hash is known before sending, so a timeout can still show it.
          broadcastRef.current = { chain: 'stellar', hash: signedTx.hash().toString('hex') };
          const submitResult = await stellarServer.submitTransaction(signedTx);
          
          // ALWAYS log transaction details (production too)
          console.log('✅ Stellar Transaction Sent!');
          console.log('📋 TX Hash:', submitResult.hash);
          console.log('🔗 View on Stellar:', `${networkInfo.stellar.explorerUrl}/tx/${submitResult.hash}`);
          
          // Save transaction to history immediately when XLM tx submits
          saveTransactionToHistory({
            orderId: result.orderId,
            txHash: submitResult.hash,
            direction: 'xlm-to-eth',
            amount: amount,
            estimatedAmount: estimatedAmount,
            ethAddress: ethAddress,
            stellarAddress: stellarAddress,
            stellarTxHash: submitResult.hash,
            status: 'pending' // Initial status, will update after ETH processing
          });
          
          // Show success
          setOrderId(submitResult.hash);
          setOrderCreated(true);
          
          // Process the order on backend
          console.log('⚡ Triggering ETH release...');
          
          const requestBody = {
            orderId: result.orderId,
            stellarTxHash: submitResult.hash,
            stellarAddress: stellarAddress,
            ethAddress: ethAddress,
            networkMode: networkInfo.isTestnet ? 'testnet' : 'mainnet'  // ✅ Send network mode to backend
          };
          
          console.log('🔍 FRONTEND DEBUG: XLM→ETH request body:', JSON.stringify(requestBody, null, 2));
          console.log('🔍 FRONTEND DEBUG: API_BASE_URL:', API_BASE_URL);
          
          try {
            const processResponse = await fetch(`${API_BASE_URL}/api/orders/xlm-to-eth`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(requestBody)
            });
            
            if (processResponse.ok) {
              const processResult = await processResponse.json();
              console.log('✅ ETH release initiated:', processResult);
              console.log('💰 Expected ETH amount:', result.orderData?.targetAmount || 'unknown', 'wei');
              
              // Update transaction status to completed
              updateTransactionStatus(result.orderId, 'completed', {
                ethTxHash: processResult.ethTxId
              });
              
              console.log('🎉 Cross-Chain Bridge Completed!');
              console.log('📋 ETH TX:', processResult.ethTxId);
              
              // Update status to completed
              setStatusMessage('Completed ✅');
              setIsSubmitting(false);
              
            } else {
              const errorData = await processResponse.text();
              console.error('❌ ETH release failed:', processResponse.status);
              console.error('❌ Error response body:', errorData);
              
              // Try to parse error details
              let parsedError: any = null;
              try {
                parsedError = JSON.parse(errorData);
                console.error('❌ Parsed error details:', parsedError);
              } catch (parseError) {
                console.error('❌ Could not parse error response as JSON');
              }
              
              // Check if automatic refund was processed by backend
              if (parsedError?.refund?.status === 'completed') {
                console.log('✅ Automatic refund completed:', parsedError.refund.stellarTxHash);

                // Persist refund metadata so TransactionHistory can render a
                // "Refunded · view Stellar tx" link. We keep status=cancelled
                // (the swap didn't go through) but make the refund discoverable.
                updateTransactionStatus(result.orderId, 'cancelled', {
                  refundTxHash: parsedError.refund.stellarTxHash,
                  refundNetwork: 'stellar',
                  refundedAt: Date.now(),
                });
                
                setStatusMessage('Refunded ↩️');
                setIsSubmitting(false);
                
                alert(
                  `ETH transfer failed, but your XLM has been automatically refunded to your wallet.\n\n` +
                  `Refund TX: ${parsedError.refund.stellarTxHash}\n\n` +
                  `Reason: ${parsedError.details || 'Unknown'}`
                );
              } else {
                // Refund failed or not attempted - inform user with manual refund instructions
                console.error('❌ Automatic refund failed:', parsedError?.refund);
                
                updateTransactionStatus(result.orderId, 'failed', {
                  autoRefundFailed: parsedError?.refund?.status === 'failed',
                  autoRefundError: parsedError?.refund?.error,
                });
                
                setStatusMessage('Failed ❌');
                setIsSubmitting(false);
                
                const refundInfo = parsedError?.refund 
                  ? `\n\nAutomatic refund failed: ${parsedError.refund.error}\n\n` +
                    `To recover your XLM, contact support with:\n` +
                    `- Stellar TX: ${submitResult.hash}\n` +
                    `- Stellar Address: ${stellarAddress}`
                  : '';
                
                alert(`ETH sending failed: ${parsedError?.details || errorData}${refundInfo}`);
              }
            }
          } catch (processError: any) {
            console.error('❌ ETH release network error:', processError);
            console.error('❌ Error details:', {
              message: processError.message,
              name: processError.name,
              stack: processError.stack
            });
            
            // Update status to failed
                          setStatusMessage('Network error ❌');
            setIsSubmitting(false);
            
            // Update transaction status to failed
            updateTransactionStatus(result.orderId, 'failed');
            
            // Show error to user  
                          alert(`ETH sending network error: ${processError.message}`);
          }

        } catch (stellarError: any) {
          console.error('❌ Stellar transaction failed:', stellarError);
          walletRejectedRef.current = isWalletRejection(stellarError);
          // Horizon answers 400 when the transaction was not applied.
          if (stellarError.response?.status === 400) {
            broadcastRef.current = null;
          }
          if (broadcastRef.current) {
            setStatusMessage('Confirmation pending');
            return;
          }
          
          // Handle Freighter errors
          if (stellarError.message?.includes('User declined')) {
            alert('Stellar transaction was rejected by user');
          } else {
            alert(`Stellar transaction error: ${stellarError.message || 'Unknown error occurred'}`);
          }
          return;
        }
      } else {
        // Fallback: show order created without transaction
        setOrderId(result.orderId);
        setOrderCreated(true);
        
        console.log('Order created (no transaction):', {
          orderId: result.orderId,
          fromToken,
          toToken,
          amount,
          estimatedAmount,
          ethAddress,
          stellarAddress,
          direction
        });
      }
      
    } catch (error: any) {
      console.error('❌ Error creating order:', error);
      
      // Show error message
      alert(`Error: ${error.message || 'Unknown error occurred'}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Form reset
  const handleReset = () => {
    if (isOrderNetworkMismatch || isStale) return;
    setAmount('');
    setOrderCreated(false);
    setOrderId(null);
    setOrder(null);
    activeOrderIdRef.current = null;
    clearActiveOrder();
    setIsStale(false);
    setFreshnessError(null);
  };

  // Check if wallets are connected
  const walletsConnected = ethAddress && stellarAddress;

  // ---- Backend readiness guardrails ----
  const backendNotReady = backendLoading || !backendReady;
  const backendStatusLabel = useMemo(() => {
    if (backendLoading) return 'Checking coordinator...';
    if (!backendReady) {
      if (backendStatus === 'unavailable') return 'Coordinator is down';
      if (backendStatus === 'degraded') return 'Coordinator is starting up';
      return 'Coordinator is not ready';
    }
    if (backendStatus === 'slow') return 'Coordinator is responding slowly';
    return null;
  }, [backendLoading, backendReady, backendStatus]);

  const handleWakeBackend = async () => {
    if (wakeInFlightRef.current) return;
    wakeInFlightRef.current = true;
    setIsWakingBackend(true);
    try {
      // Wake must only re-check health; it must never post an order. A failed
      // wake request still needs to update the banner via the health probe.
      await wakeBackend().catch(() => {});
      await refreshBackendStatus();
    } catch (err) {
      console.warn('wakeBackend failed:', err);
    } finally {
      wakeInFlightRef.current = false;
      setIsWakingBackend(false);
    }
  };
  // ---- end backend readiness guardrails ----

  // ---- Network mismatch guardrails ----
  const mismatchInfo = useMemo(() => {
    const ns = networkState;
    if (!ns) return null;

    const evmMismatch = ns.metamaskConnected && !ns.metamaskMatches;
    const stellarMismatch = ns.freighterConnected && !ns.freighterMatches;
    const evmDisconnected = !ns.metamaskConnected;
    const stellarDisconnected = !ns.freighterConnected;

    let label: string | null = null;
    let severity: 'warning' | 'error' = 'warning';

    if (ns.hasAnyMismatch) {
      if (evmMismatch && stellarMismatch) {
        label = `Both wallets are on the wrong network. Switch MetaMask to ${ns.mode === 'testnet' ? 'Sepolia' : 'Mainnet'} and Freighter to ${ns.mode === 'testnet' ? 'Stellar Testnet' : 'Stellar Mainnet'}.`;
        severity = 'error';
      } else if (evmMismatch) {
        const actual = ns.metamaskChainId?.toLowerCase() === '0x1' ? 'Mainnet' : 'a different network';
        label = `MetaMask is on ${actual} but the app is in ${ns.mode === 'testnet' ? 'Testnet' : 'Mainnet'} mode. Switch MetaMask to ${ns.mode === 'testnet' ? 'Sepolia' : 'Mainnet'}.`;
        severity = 'error';
      } else if (stellarMismatch) {
        label = `Freighter is on a different Stellar network. Switch Freighter to ${ns.mode === 'testnet' ? 'Stellar Testnet' : 'Stellar Mainnet'} in the extension.`;
        severity = 'error';
      }
    }

    const blocked = ns.hasAnyMismatch;

    return { evmMismatch, stellarMismatch, evmDisconnected, stellarDisconnected, label, severity, blocked };
  }, [networkState]);

  const isBlocked = mismatchInfo?.blocked === true || networkState?.guard?.disableUiActions === true;
  const mismatchLabel = mismatchInfo?.label ?? null;
  const actionsDisabled = isBlocked || backendNotReady;
  // ---- end mismatch guardrails ----

  return (
    <div className="w-full rounded-[1.25rem] p-4 swap-card-bg swap-card-border md:p-5 lg:p-6">
      {orderCreated ? (
        <div className="space-y-6 text-center">
          {isOrderNetworkMismatch && networkState && (
            <div className="mb-4 text-left">
              <NetworkMismatchBanner
                networkState={networkState}
                expectedNetwork={targetNetworkMode}
                order={order}
              />
            </div>
          )}

          <div className="text-left">
            <OrderRecoveryBanner
              order={order}
              isStale={isStale}
              freshnessError={freshnessError}
              onRetry={handleRetryFreshness}
              isRetrying={isCheckingFreshness}
            />
          </div>

          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl border border-emerald-300/25 bg-emerald-300/12 shadow-[0_18px_48px_rgba(16,185,129,0.18)]">
            <CheckCircle2 className="h-8 w-8 text-emerald-200" />
          </div>
          
          <div>
            <h3 className="mb-2 text-2xl font-semibold tracking-tight text-white">Order Details</h3>
            <p className="text-slate-300">
              {order ? `Status: ${order.status}` : 'Your cross-chain order has been created and is now processing.'}
            </p>
          </div>
          
          <div className="surface-panel rounded-2xl p-4 text-left">
            <div className="mb-2">
              <span className="text-sm text-slate-400">Order ID:</span>
              <p className="font-mono text-white text-sm break-all">{orderId}</p>
            </div>
            {order?.status && (
              <div className="mb-2">
                <span className="text-sm text-slate-400">Status:</span>
                <p className="font-mono text-white text-sm capitalize">{order.status}</p>
              </div>
            )}
            <div className="mb-2">
              <span className="text-sm text-slate-400">From:</span>
              <p className="text-white">
                {amount || order?.src?.amount} {fromToken.symbol}
              </p>
            </div>
            <div>
              <span className="text-sm text-slate-400">To:</span>
              <p className="text-white">
                {estimatedAmount || order?.dst?.amount} {toToken.symbol}
              </p>
            </div>
          </div>
          
          <div className="pt-4 flex flex-col sm:flex-row gap-3">
            <button
              type="button"
              onClick={handleClaim}
              disabled={!canActOnOrder || isClaiming}
              aria-label="Claim order"
              className="button-hover-scale flex-1 rounded-full py-3 font-semibold transition bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-50 border border-cyan-400/30 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {isClaiming ? 'Claiming...' : 'Claim'}
            </button>
            <button
              type="button"
              onClick={handleRefund}
              disabled={!canActOnOrder || isRefunding}
              aria-label="Refund order"
              className="button-hover-scale flex-1 rounded-full py-3 font-semibold transition bg-amber-500/20 hover:bg-amber-500/30 text-amber-50 border border-amber-400/30 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {isRefunding ? 'Refunding...' : 'Refund'}
            </button>
            <button
              type="button"
              onClick={handleReset}
              disabled={isOrderNetworkMismatch || isStale}
              className="button-hover-scale flex-1 rounded-full py-3 font-semibold transition bg-white/10 hover:bg-white/20 text-white border border-white/10 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              New Bridge
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleFormSubmit} className="space-y-3">
          {isWalletNetworkMismatch && networkState && (
            <div className="mb-3">
              <NetworkMismatchBanner networkState={networkState} />
            </div>
          )}
          <div className="mb-1 flex items-center justify-between">
            <div>
              <p className="text-xs uppercase tracking-[0.22em] text-cyan-100/55">Bridge console</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void priceRate.refresh()}
                disabled={priceRate.isRefreshing}
                className="rounded-full border border-cyan-200/15 bg-white/[0.055] p-2 text-slate-300 transition hover:border-cyan-200/35 hover:bg-cyan-200/10 hover:text-cyan-50 disabled:cursor-not-allowed disabled:opacity-50"
                title="Refresh quote"
                aria-label="Refresh quote"
              >
                <RefreshCw className={`h-4 w-4 ${priceRate.isRefreshing ? 'animate-spin' : ''}`} />
              </button>
              <button type="button" className="rounded-full border border-cyan-200/15 bg-white/[0.055] p-2 text-slate-300 transition hover:border-cyan-200/35 hover:bg-cyan-200/10 hover:text-cyan-50" title="Bridge settings" aria-label="Bridge settings">
                <Settings2 className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* From Section */}
          <div>
            <label className="mb-1.5 block text-xs font-semibold uppercase tracking-[0.16em] text-cyan-100/55">You pay</label>
            <div className="token-input-panel rounded-2xl p-3 input-container">
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <img
                    src={fromToken.logo}
                    alt={fromToken.symbol}
                    className="h-7 w-7 rounded-full"
                  />
                  <div>
                    <span className="font-medium text-white">{fromToken.symbol}</span>
                    <span className="ml-2 text-xs text-slate-400">on {fromToken.chain}</span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  value={amount}
                  onChange={(e) => {
                    setAmount(sanitizeAmountInput(e.target.value, fromToken.decimals));
                  }}
                  onPaste={(e) => {
                    e.preventDefault();
                    const pasted = e.clipboardData.getData('text');
                    setAmount(sanitizeAmountInput(pasted, fromToken.decimals));
                  }}
                  placeholder="0.0"
                  className="min-w-0 flex-1 bg-transparent text-2xl font-semibold tracking-tight text-white outline-none placeholder:text-slate-500"
                />
                <div className="flex shrink-0 gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      const newAmount = (parseFloat(balance) * 0.5).toFixed(4);
                      console.log('🔘 50% Button clicked:', { balance, newAmount });
                      setAmount(newAmount);
                    }}
                    className="rounded-full border border-cyan-200/25 bg-cyan-200/[0.08] px-2.5 py-1 text-xs font-semibold text-cyan-100 transition hover:border-cyan-100/40 hover:bg-cyan-200/15"
                  >
                    50%
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      console.log('🔘 MAX Button clicked:', { balance });
                      setAmount(balance);
                    }}
                    className="rounded-full border border-cyan-200/25 bg-cyan-200/[0.08] px-2.5 py-1 text-xs font-semibold text-cyan-100 transition hover:border-cyan-100/40 hover:bg-cyan-200/15"
                  >
                    Max
                  </button>
                </div>
              </div>
              <div className="mt-2 flex items-center justify-between gap-3">
                <div className="text-sm text-slate-500">$0.00</div>
                <div className="truncate text-sm text-slate-400">
                  Balance: {balance} {fromToken.symbol}
                </div>
              </div>
            </div>
          </div>

          {/* Direction Button */}
          <div className="relative z-10 -my-2 flex justify-center">
            <button
              type="button"
              onClick={handleSwapDirection}
              aria-label="Swap direction"
              title="Swap direction"
              className="button-hover-scale rounded-full border border-cyan-200/35 bg-[#081029] p-2.5 text-cyan-50 shadow-[0_14px_38px_rgba(0,0,0,0.4),0_0_24px_rgba(0,226,255,0.12)] transition hover:border-cyan-100/55 hover:bg-[#0d1735]"
            >
              <ArrowDownUp className="h-5 w-5" />
            </button>
          </div>

          {/* To Section */}
          <div>
            <label className="mb-1.5 block text-xs font-semibold uppercase tracking-[0.16em] text-cyan-100/55">You receive</label>
            <div className="token-input-panel rounded-2xl p-3 input-container">
              <div className="mb-2 flex items-center gap-2">
                <img
                  src={toToken.logo}
                  alt={toToken.symbol}
                  className="h-7 w-7 rounded-full"
                />
                <div>
                  <span className="font-medium text-white">{toToken.symbol}</span>
                  <span className="ml-2 text-xs text-slate-400">on {toToken.chain}</span>
                </div>
              </div>

              <div className="min-h-[2rem] text-2xl font-semibold tracking-tight text-white">
                {estimatedAmount || '0.0'}
              </div>
              <div className="mt-1 text-xs text-slate-500">$0.00</div>
            </div>
          </div>
          
          {/* Fee and Time Estimate */}
          <div className="flex items-center justify-between px-1 text-xs text-slate-400">
            <div>Fee: $0.00</div>
            <div>~1 min</div>
          </div>

          {/* Exchange Rate Info */}
          <PriceRatePanel
            rate={priceRate.rate}
            ethUsd={priceRate.ethUsd}
            xlmUsd={priceRate.xlmUsd}
            priceSource={priceRate.priceSource}
            freshness={priceRate.freshness}
            lastUpdated={priceRate.lastUpdated}
            isRefreshing={priceRate.isRefreshing}
            error={priceRate.error}
            onRefresh={() => void priceRate.refresh()}
          />
          {quoteExpired && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-xl border border-amber-400/25 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-100 sm:flex-row sm:items-center sm:justify-between"
            >
              <span>Quote expired. The estimate may be out of date.</span>
              <button
                type="button"
                onClick={() => void priceRate.refresh()}
                disabled={priceRate.isRefreshing}
                aria-label="Retry quote"
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full border border-amber-200/40 bg-amber-200/10 px-3 py-1 text-xs font-semibold text-amber-50 transition hover:border-amber-100/60 hover:bg-amber-200/20 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <RefreshCw className={`h-3 w-3 ${priceRate.isRefreshing ? 'animate-spin' : ''}`} />
                {priceRate.isRefreshing ? 'Retrying...' : 'Retry quote'}
              </button>
            </div>
          )}
          
          {/* Status Message */}
          {statusMessage && (
            <div className="rounded-2xl border border-cyan-200/30 bg-cyan-200/[0.12] p-3 text-center">
              <div className="font-medium text-cyan-100">{statusMessage}</div>
            </div>
          )}

          {/* Network Mismatch Warning */}
          {mismatchLabel && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-amber-400/35 bg-amber-500/12 p-3 text-left">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <p className="text-sm text-amber-100/90">{mismatchLabel}</p>
            </div>
          )}

          {/* Backend Not Ready Warning */}
          {backendStatusLabel && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-amber-400/35 bg-amber-500/12 p-3 text-left">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <div className="flex-1">
                <p className="text-sm text-amber-100/90">{backendStatusLabel}</p>
                <button
                  type="button"
                  onClick={handleWakeBackend}
                  disabled={isWakingBackend}
                  className="mt-2 rounded-full border border-amber-200/40 bg-amber-200/10 px-3 py-1 text-xs font-semibold text-amber-100 transition hover:border-amber-100/60 hover:bg-amber-200/20 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isWakingBackend ? 'Checking...' : 'Retry health check'}
                </button>
              </div>
            </div>
          )}

          {/* Disconnected Wallet Warning */}
          {!mismatchLabel && (!ethAddress || !stellarAddress) && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-amber-400/35 bg-amber-500/12 p-3 text-left">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <p className="text-sm text-amber-100/90">
                {!ethAddress && !stellarAddress
                  ? 'Connect both MetaMask and Freighter to bridge.'
                  : !ethAddress
                    ? 'Connect MetaMask to bridge.'
                    : 'Connect Freighter to bridge.'}
              </p>
            </div>
          )}

          {/* Mainnet Gated Warning */}
          {networkState?.guard?.disableUiActions && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-red-500/35 bg-red-500/12 p-3 text-left">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-300" />
              <p className="text-sm text-red-100/90">
                {networkState.guard.reason}
              </p>
            </div>
          )}
          
          {review.phase !== 'editing' && (
            <TransferReviewPanel
              state={review}
              onConfirm={handleConfirmReview}
              onBack={() => setReview((prev) => cancelReview(prev))}
              onAcceptQuote={() => setReview((prev) => acceptQuote(prev))}
              onDismiss={() => {
                // Clear the amount so that sending again is a deliberate new entry.
                setAmount('');
                setStatusMessage('');
                setReview((prev) => dismissUnconfirmed(prev));
              }}
              pendingTxUrl={
                review.pendingTx
                  ? `${(networkInfo as any)[review.pendingTx.chain]?.explorerUrl}/tx/${review.pendingTx.hash}`
                  : undefined
              }
            />
          )}

          {/* Opens the review step; the transfer is only sent from Confirm. */}
          <button
            type="submit"
            hidden={review.phase !== 'editing'}
            disabled={isSubmitting || !amount || !walletsConnected || actionsDisabled || quoteExpired}
            className={`button-hover-scale w-full rounded-full py-3.5 font-semibold transition-all ${
              walletsConnected && !isBlocked
                ? 'brand-cta'
                : 'cursor-not-allowed border border-white/5 bg-slate-700/45 text-slate-400'
            }`}
          >
            {!walletsConnected
              ? 'Connect Wallet'
              : networkState?.guard?.disableUiActions
                ? 'Mainnet Gated'
                : backendNotReady
                  ? (backendLoading ? 'Checking coordinator...' : 'Coordinator not ready')
                : isBlocked
                  ? 'Network Mismatch'
                  : isSubmitting
                    ? statusMessage || 'Processing...'
                    : quoteExpired
                      ? 'Quote Expired'
                      : 'Bridge'
            }
          </button>
        </form>
      )}

      {showRefundDialog && canActOnOrder && order.src?.orderId && ethAddress && (
        <RefundDialog
          coordinatorOrderId={order.id}
          userAddress={ethAddress as Address}
          orderId={order.src.orderId}
          timelockUnixSeconds={order.src.timelock ?? 0}
          amountWei={order.src.amount ?? '0'}
          onClose={() => setShowRefundDialog(false)}
          onRefunded={() => {
            setShowRefundDialog(false);
            setStatusMessage('Refunded');
          }}
        />
      )}
    </div>
  );
}
