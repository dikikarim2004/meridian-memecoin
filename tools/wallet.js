import {
  Connection,
  PublicKey,
  VersionedTransaction,
  Keypair,
} from "@solana/web3.js";
import bs58 from "bs58";
import { rpcBalances, priceBalances } from "../standalone/balances.js";
import { log } from "../logger.js";
import { config } from "../config.js";

let _connection = null;
let _wallet = null;

function getConnection() {
  if (!_connection) _connection = new Connection(process.env.RPC_URL, "confirmed");
  return _connection;
}

function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) throw new Error("WALLET_PRIVATE_KEY not set");
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
  }
  return _wallet;
}

/**
 * Address used for balance reads and swap quotes. When a signing key is present the
 * configured read-only address must match it; otherwise balances would be read from a
 * different wallet than the one that signs.
 */
export function resolveWalletAddress() {
  const configured = config.standalone.walletAddress;
  if (process.env.WALLET_PRIVATE_KEY) {
    const signer = getWallet().publicKey.toString();
    if (configured && configured !== signer) {
      throw new Error(`walletAddress (${configured.slice(0, 8)}…) differs from the signing key's wallet (${signer.slice(0, 8)}…)`);
    }
    return signer;
  }
  if (configured) return configured;
  throw new Error("No wallet configured (set WALLET_PRIVATE_KEY or WALLET_ADDRESS)");
}

const JUPITER_SWAP_V2_API = "https://api.jup.ag/swap/v2";
let warnedNoKey = false;

function getJupiterApiKey() {
  const key = config.jupiter.apiKey || process.env.JUPITER_API_KEY || "";
  if (!key && !warnedNoKey) {
    warnedNoKey = true;
    log("swap_warn", "JUPITER_API_KEY is not set — requests are sent without an API key");
  }
  return key;
}

function getJupiterReferralParams() {
  const referralAccount = String(config.jupiter.referralAccount || "").trim();
  const referralFee = Number(config.jupiter.referralFeeBps || 0);
  if (!referralAccount || !Number.isFinite(referralFee) || referralFee <= 0) return null;
  if (referralFee < 50 || referralFee > 255) {
    log("swap_warn", `Ignoring Jupiter referral fee ${referralFee}; Ultra requires 50-255 bps`);
    return null;
  }
  try { new PublicKey(referralAccount); } catch {
    log("swap_warn", "Ignoring invalid Jupiter referral account");
    return null;
  }
  return { referralAccount, referralFee: Math.round(referralFee) };
}

/** Standard RPC balances (no pricing); native SOL and wrapped SOL remain separate. */
export async function getRawBalances(options = {}) {
  return rpcBalances(resolveWalletAddress(), options);
}

/** Standard RPC balances, priced unless nativeOnly. */
export async function getWalletBalances(options = {}) {
  try {
    const raw = await rpcBalances(resolveWalletAddress(), options);
    return options.nativeOnly ? raw : await priceBalances(raw);
  } catch (error) {
    return { wallet: null, sol: null, sol_price: null, sol_usd: null, usdc: null, tokens: [], total_usd: null, error: error.message };
  }
}

const SOL_MINT = "So11111111111111111111111111111111111111112";

// Normalize any SOL-like address to the correct wrapped SOL mint
export function normalizeMint(mint) {
  if (!mint) return mint;
  if (
    mint === "SOL" ||
    mint === "native" ||
    /^So1+$/.test(mint) ||
    (mint.length >= 32 && mint.length <= 44 && mint.startsWith("So1") && mint !== SOL_MINT)
  ) {
    return SOL_MINT;
  }
  return mint;
}

/**
 * Request an unsigned Jupiter Swap V2 order. Used both to execute swaps and, without
 * signing or executing, to probe whether a route exists.
 */
export async function requestOrder({ input_mint, output_mint, amount_raw, taker }) {
  const search = new URLSearchParams({ inputMint: input_mint, outputMint: output_mint, amount: String(amount_raw), taker });
  const referralParams = getJupiterReferralParams();
  if (referralParams) {
    search.set("referralAccount", referralParams.referralAccount);
    search.set("referralFee", String(referralParams.referralFee));
  }
  const jupiterApiKey = getJupiterApiKey();
  const orderRes = await fetch(`${JUPITER_SWAP_V2_API}/order?${search.toString()}`, {
    headers: jupiterApiKey ? { "x-api-key": jupiterApiKey } : {},
    signal: AbortSignal.timeout(15_000),
  });
  if (!orderRes.ok) throw new Error(`Swap V2 order failed: ${orderRes.status} ${await orderRes.text()}`);
  const order = await orderRes.json();
  if (order.errorCode || order.errorMessage) throw new Error(`Swap V2 order error: ${order.errorMessage || order.errorCode}`);
  if (!order.transaction || !order.requestId) throw new Error("Swap V2 order returned no transaction");
  return { order, referralParams };
}

/**
 * Swap via Jupiter Swap V2 (order → sign → execute).
 * Pass `amount_raw` (integer string, smallest units) for exact amounts — required for
 * selling a full token balance. `amount` (UI units) is converted for convenience.
 */
export async function swapToken({ input_mint, output_mint, amount, amount_raw }) {
  input_mint = normalizeMint(input_mint);
  output_mint = normalizeMint(output_mint);

  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      would_swap: { input_mint, output_mint, amount: amount ?? null, amount_raw: amount_raw ?? null },
      message: "DRY RUN — no transaction sent",
    };
  }

  try {
    const wallet = getWallet();
    if (config.standalone.walletAddress && config.standalone.walletAddress !== wallet.publicKey.toString()) {
      throw new Error("walletAddress differs from the signing key's wallet");
    }

    let amountStr;
    if (amount_raw != null) {
      amountStr = String(amount_raw);
      if (!/^[0-9]+$/.test(amountStr) || BigInt(amountStr) <= 0n) throw new Error(`Invalid amount_raw ${amountStr}`);
    } else {
      let decimals = 9; // SOL
      if (input_mint !== SOL_MINT) {
        const mintInfo = await getConnection().getParsedAccountInfo(new PublicKey(input_mint));
        decimals = mintInfo.value?.data?.parsed?.info?.decimals;
        if (!Number.isInteger(decimals)) throw new Error("Input token decimals unavailable");
      }
      const scaled = Math.floor(Number(amount) * 10 ** decimals);
      if (!Number.isSafeInteger(scaled) || scaled <= 0) throw new Error(`Amount ${amount} cannot be represented exactly; pass amount_raw`);
      amountStr = String(scaled);
    }

    log("swap", `${amountStr} (raw) of ${input_mint} → ${output_mint}`);
    const { order, referralParams } = await requestOrder({ input_mint, output_mint, amount_raw: amountStr, taker: wallet.publicKey.toString() });

    const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, "base64"));
    tx.sign([wallet]);
    const signedTx = Buffer.from(tx.serialize()).toString("base64");

    const jupiterApiKey = getJupiterApiKey();
    const execRes = await fetch(`${JUPITER_SWAP_V2_API}/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(jupiterApiKey ? { "x-api-key": jupiterApiKey } : {}) },
      body: JSON.stringify({ signedTransaction: signedTx, requestId: order.requestId }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!execRes.ok) throw new Error(`Swap V2 execute failed: ${execRes.status} ${await execRes.text()}`);

    const result = await execRes.json();
    if (result.status === "Failed") throw new Error(`Swap failed on-chain: code=${result.code}`);

    log("swap", `SUCCESS tx: ${result.signature}`);
    return {
      success: true,
      tx: result.signature,
      input_mint,
      output_mint,
      amount_in_raw: amountStr,
      amount_in: result.inputAmountResult,
      amount_out: result.outputAmountResult,
      referral_fee_bps_requested: referralParams?.referralFee || 0,
      fee_bps_applied: order.feeBps ?? null,
    };
  } catch (error) {
    log("swap_error", error.message);
    return { success: false, error: error.message };
  }
}
