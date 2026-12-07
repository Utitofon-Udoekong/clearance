"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { encodeFunctionData, formatEther, isAddress, parseEther, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { useAccount, useConnect, useDisconnect } from "wagmi";
import { writeContract } from "wagmi/actions";
import { auctionAbi } from "../lib/abi";
import { asPhase, type Phase } from "../lib/phase";
import {
  chain,
  config,
  configuredAuction,
  configuredReactive,
  localWallet,
  publicClient,
} from "../lib/chain";

type Loop = {
  id: bigint;
  phase: Phase;
  released: boolean;
  windowEnd: bigint;
  windowStart: bigint;
  winner: Address;
  winningBoundMs: bigint;
  measuredLatencyMs: bigint;
  originMs: bigint;
  settledAtMs: bigint;
  originBlock: bigint;
};

type Bond = { bidder: Address; up: boolean; amount: bigint; multiplier: number };

const MULTIPLIERS = [1, 2, 3, 16] as const;
type Multiplier = (typeof MULTIPLIERS)[number];
const BET_INTENT_TYPES = {
  BetIntent: [
    { name: "owner", type: "address" },
    { name: "loopId", type: "uint256" },
    { name: "up", type: "bool" },
    { name: "multiplier", type: "uint8" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

type SessionAccount = ReturnType<typeof privateKeyToAccount>;
type QuickSession = {
  owner: Address;
  address: Address;
  account: SessionAccount;
  maxBet: bigint;
  totalLimit: bigint;
  expiresAt: bigint;
};

type Side = "up" | "down" | "both" | "none";
type Mark = "Open" | "Won" | "Lost" | "Returned";

type PrintPoint = {
  id: bigint;
  measured: number;
  side: Side;
  phase: Phase;
  winningBoundMs: bigint;
  originMs: bigint;
  settledAtMs: bigint;
  originBlock: bigint;
  previous: number | null;
  participants: number;
  book: Bond[];
  mine: Bond[];
};

type RoundView = "loading" | "pause" | "betting" | "closing" | "measuring" | "result";

const auctionAddress = configuredAuction();

function useMounted(): boolean {
  return useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
}

type WriteRequest =
  | { functionName: "closeWindow"; args: readonly [] }
  | { functionName: "advance"; args: readonly [] }
  | { functionName: "withdraw"; args: readonly [] }
  | { functionName: "postBond"; args: readonly [boolean, Multiplier, bigint]; value: bigint };

const MIN_STAKE = parseEther("0.0005");

function isApiRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readApiResponse(response: Response, endpoint: string): Promise<Record<string, unknown>> {
  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text) as unknown;
  } catch {
    const detail = text.trim().replace(/\s+/g, " ").slice(0, 180);
    if (!response.ok) {
      throw new Error(`${endpoint} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
    }
    throw new Error(`${endpoint} returned a non-JSON response.`);
  }
  if (!isApiRecord(payload)) throw new Error(`${endpoint} returned an invalid response.`);
  return payload;
}

async function callAnvilRpc(method: string, params: unknown[]): Promise<void> {
  const rpcUrl = chain.rpcUrls.default.http[0];
  if (!rpcUrl) throw new Error("The Anvil RPC URL is not configured.");

  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
  });
  const result = await readApiResponse(response, `Anvil RPC ${method}`);
  if (!response.ok) {
    throw new Error(
      typeof result.error === "string" ? result.error : `Anvil RPC ${method} failed (HTTP ${response.status}).`,
    );
  }
  if (isApiRecord(result.error)) {
    throw new Error(
      typeof result.error.message === "string" ? result.error.message : `Anvil RPC ${method} failed.`,
    );
  }
  if (typeof result.error === "string") throw new Error(result.error);
}

async function mineAnvilUntil(targetTimestamp: bigint): Promise<void> {
  if (chain.id !== 31337) throw new Error("Local block mining is only available on Anvil.");
  const latestBlock = await publicClient.getBlock();
  if (latestBlock.timestamp >= targetTimestamp) return;

  if (targetTimestamp - latestBlock.timestamp > 3600n) {
    throw new Error("Anvil is more than an hour behind the local clock; refusing to jump its clock.");
  }
  await callAnvilRpc("anvil_setNextBlockTimestamp", [`0x${targetTimestamp.toString(16)}`]);
  await callAnvilRpc("anvil_mine", ["0x1"]);

  const advancedBlock = await publicClient.getBlock();
  if (advancedBlock.timestamp < targetTimestamp) {
    throw new Error("Anvil did not advance to the requested block timestamp.");
  }
}

let writeQueue: Promise<void> = Promise.resolve();

function enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(work, work);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function submit(request: WriteRequest, useLocal: boolean): Promise<`0x${string}`> {
  if (!useLocal) return dispatch(request, false);
  return enqueueWrite(async () => {
    const hash = await dispatch(request, true);
    await publicClient.waitForTransactionReceipt({ hash });
    return hash;
  });
}

async function dispatch(request: WriteRequest, useLocal: boolean): Promise<`0x${string}`> {
  if (!auctionAddress) throw new Error("The round contract is not configured.");
  const wallet = useLocal ? localWallet() : null;
  if (useLocal && !wallet) {
    throw new Error("Set NEXT_PUBLIC_LOCAL_KEY to an unlocked Anvil test key for local automation.");
  }
  switch (request.functionName) {
    case "closeWindow":
      return wallet
        ? wallet.writeContract({
            address: auctionAddress,
            abi: auctionAbi,
            chain,
            functionName: "closeWindow",
            args: request.args,
          })
        : writeContract(config, {
            address: auctionAddress,
            abi: auctionAbi,
            chainId: chain.id,
            functionName: "closeWindow",
            args: request.args,
          });
    case "advance":
      return wallet
        ? wallet.writeContract({
            address: auctionAddress,
            abi: auctionAbi,
            chain,
            functionName: "advance",
            args: request.args,
          })
        : writeContract(config, {
            address: auctionAddress,
            abi: auctionAbi,
            chainId: chain.id,
            functionName: "advance",
            args: request.args,
          });
    case "withdraw":
      return wallet
        ? wallet.writeContract({
            address: auctionAddress,
            abi: auctionAbi,
            chain,
            functionName: "withdraw",
            args: request.args,
          })
        : writeContract(config, {
            address: auctionAddress,
            abi: auctionAbi,
            chainId: chain.id,
            functionName: "withdraw",
            args: request.args,
          });
    case "postBond":
      return wallet
        ? wallet.writeContract({
            address: auctionAddress,
            abi: auctionAbi,
            chain,
            functionName: "postBond",
            args: request.args,
            value: request.value,
          })
        : writeContract(config, {
            address: auctionAddress,
            abi: auctionAbi,
            chainId: chain.id,
            functionName: "postBond",
            args: request.args,
            value: request.value,
          });
    default: {
      const unexpected: never = request;
      throw new Error(`unexpected write ${String(unexpected)}`);
    }
  }
}

export default function HomePage() {
  const { address, isConnected, status: accountStatus } = useAccount();
  const { connectAsync, connectors } = useConnect();
  const { disconnect } = useDisconnect();
  const [loop, setLoop] = useState<Loop | null>(null);
  const [bets, setBets] = useState<Bond[]>([]);
  const [result, setResult] = useState<Loop | null>(null);
  const [resultBets, setResultBets] = useState<Bond[]>([]);
  const [history, setHistory] = useState<PrintPoint[]>([]);
  const archive = useRef<PrintPoint[]>([]);
  const covered = useRef(0n);
  const loadingArchive = useRef(false);
  const [now, setNow] = useState(0);
  const [owed, setOwed] = useState(0n);
  const [balance, setBalance] = useState(0n);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [stake, setStake] = useState("0.001");
  const [multiple, setMultiple] = useState<Multiplier>(2);
  const [house, setHouse] = useState(0n);
  const [quickSession, setQuickSession] = useState<QuickSession | null>(null);
  const [savedSessionKey, setSavedSessionKey] = useState<Address | null>(null);
  const [depositAmount, setDepositAmount] = useState("0.01");
  const [maxSessionBet, setMaxSessionBet] = useState("0.01");
  const [totalSessionLimit, setTotalSessionLimit] = useState("0.05");
  const closing = useRef(false);
  const closeRetryAfter = useRef(0);
  const progressing = useRef(false);
  const betting = useRef(false);
  const settling = useRef(new Set<string>());
  const refreshing = useRef(false);
  const delayedCallback = useRef<bigint | null>(null);

  const mounted = useMounted();
  const connected = mounted && isConnected && address ? address : undefined;
  const localAccount = mounted && !isConnected && chain.id === 31337 ? localWallet()?.account.address : undefined;
  const signer = connected ?? localAccount;
  const activeSession =
    quickSession && connected && quickSession.owner.toLowerCase() === connected.toLowerCase() ? quickSession : null;
  const refreshRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    if (!connected) {
      setSavedSessionKey(null);
      setQuickSession(null);
      return;
    }
    const storageKey = `clearance.session.${chain.id}.${connected.toLowerCase()}`;
    const saved = window.localStorage.getItem(storageKey);
    setSavedSessionKey(saved && isAddress(saved) ? (saved as Address) : null);
    setQuickSession((current) =>
      current && current.owner.toLowerCase() === connected.toLowerCase() ? current : null,
    );
  }, [connected]);

  const refresh = useCallback(async () => {
    if (!auctionAddress) return;
    const count = await publicClient.readContract({
      address: auctionAddress,
      abi: auctionAbi,
      functionName: "loopCount",
    });
    const previousId = count > 1n ? count - 1n : count;
    const [current, books, previous, houseAmount, owedAmount] = await Promise.all([
      readLoop(count),
      readBonds(count),
      readLoop(previousId),
      publicClient.readContract({
        address: auctionAddress,
        abi: auctionAbi,
        functionName: "house",
      }),
      signer
        ? publicClient.readContract({
            address: auctionAddress,
            abi: auctionAbi,
            functionName: "withdrawable",
            args: [signer],
          })
        : Promise.resolve(0n),
    ]);
    const finished = count > 1n && (previous.phase === 2 || previous.phase === 3) ? previous : null;
    setLoop(current);
    setBets((currentBets) => (betting.current && books.length < currentBets.length ? currentBets : books));
    setResult(finished);
    setResultBets(finished ? await readBonds(finished.id) : []);
    setHouse(houseAmount);
    const lastSettled = current.phase === 2 || current.phase === 3 ? count : count > 1n ? count - 1n : 0n;
    if (!loadingArchive.current && lastSettled > covered.current && auctionAddress) {
      loadingArchive.current = true;
      const from = covered.current + 1n;
      covered.current = lastSettled;
      try {
        const previousMeasured = archive.current.length > 0 ? archive.current[archive.current.length - 1].measured : null;
        const additions = await readSettledRange(from, lastSettled, previousMeasured);
        if (additions.length > 0) {
          archive.current = [...archive.current, ...additions];
          setHistory(archive.current);
        }
      } catch (cause) {
        covered.current = from - 1n;
        throw cause;
      } finally {
        loadingArchive.current = false;
      }
    }
    if (signer && !betting.current) {
      setOwed(owedAmount);
    } else if (!signer) {
      setOwed(0n);
    }
    if (signer) {
      try {
        setBalance(await publicClient.getBalance({ address: signer }));
      } catch (cause: unknown) {
        setBalance(0n);
        setError(readable(cause, "Could not read the wallet balance."));
      }
    } else {
      setBalance(0n);
    }
    setReady(true);
  }, [signer]);
  refreshRef.current = refresh;

  useEffect(() => {
    if (accountStatus === "connecting" || accountStatus === "reconnecting") return;
    let stopped = false;
    const run = () => {
      if (stopped || refreshing.current) return;
      refreshing.current = true;
      void refresh()
        .catch((cause: unknown) => {
          if (!stopped) setError(readable(cause, "The round could not be read."));
        })
        .finally(() => {
          refreshing.current = false;
        });
    };
    run();
    const timer = setInterval(run, 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [accountStatus, refresh]);

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, []);

  const view = roundView(loop, now);
  const remaining = loop ? Math.max(0, Number(loop.windowEnd) - now / 1000) : 0;
  const pauseLeft = loop ? Math.max(0, Number(loop.windowStart) - now / 1000) : 0;
  const callbackDelayed =
    view === "measuring" && loop !== null && now - Number(loop.originMs) >= 60_000;

  useEffect(() => {
    if (!callbackDelayed || !loop || delayedCallback.current === loop.id) return;
    delayedCallback.current = loop.id;
    setError(`Round ${loop.id.toString()} is still waiting for its callback. The app will keep checking.`);
  }, [callbackDelayed, loop]);

  useEffect(() => {
    if (chain.id !== 31337 || !ready || view !== "closing" || !loop || pending) return;
    if (Date.now() < closeRetryAfter.current) return;
    if (closing.current) return;
    closing.current = true;
    void (async () => {
      setPending(true);
      setError("");
      try {
        const wallTimestamp = BigInt(Math.floor(Date.now() / 1000));
        await mineAnvilUntil(wallTimestamp > loop.windowEnd ? wallTimestamp : loop.windowEnd);
        const hash = await submit({ functionName: "closeWindow", args: [] }, true);
        await publicClient.waitForTransactionReceipt({ hash });
        await refresh();
      } catch (cause: unknown) {
        const raw = cause instanceof Error ? cause.message : "";
        const alreadyClosed =
          raw.includes("WindowOpen") ||
          raw.includes("0xa4229fab") ||
          raw.includes("AlreadyReleased") ||
          raw.includes("0x63b4904e");
        if (alreadyClosed) {
          closeRetryAfter.current = Date.now() + 1000;
        } else {
          setError(readable(cause, "Could not close the round."));
        }
      } finally {
        closing.current = false;
        setPending(false);
      }
    })();
  }, [loop, pending, ready, refresh, view]);

  useEffect(() => {
    if (chain.id !== 31337 || view !== "measuring" || !loop) return;
    const key = loop.id.toString();
    if (settling.current.has(key)) return;
    settling.current.add(key);
    void (async () => {
      try {
        await settleLocally(loop.id);
        await refresh();
      } catch (cause: unknown) {
        settling.current.delete(key);
        setError(readable(cause, "Could not settle the round."));
      }
    })();
  }, [loop, refresh, view]);

  const resultId = view === "result" && loop ? loop.id.toString() : "";
  const advanceAt = loop ? loop.settledAtMs / 1000n + 2n : 0n;
  const holdLeft = Math.max(0, (Number(advanceAt * 1000n) - now) / 1000);

  useEffect(() => {
    if (chain.id !== 31337 || !resultId || !loop || BigInt(Math.floor(now / 1000)) < advanceAt) return;
    if (progressing.current) return;
    progressing.current = true;
    void (async () => {
      try {
        const wallTimestamp = BigInt(Math.floor(Date.now() / 1000));
        await mineAnvilUntil(wallTimestamp > advanceAt ? wallTimestamp : advanceAt);
        const hash = await submit({ functionName: "advance", args: [] }, true);
        await publicClient.waitForTransactionReceipt({ hash });
        await refreshRef.current?.();
      } catch (cause: unknown) {
        const raw = cause instanceof Error ? cause.message : "";
        if (!raw.includes("NotSettled")) {
          setError(readable(cause, "Could not open the next round."));
        }
      } finally {
        progressing.current = false;
      }
    })();
  }, [advanceAt, loop, now, resultId]);

  useEffect(() => {
    if (chain.id === 31337 || !ready || !loop) return;
    const action = view === "closing" ? "close" : view === "result" ? "advance" : null;
    if (!action) return;

    let cancelled = false;
    let failed = false;
    const progress = async () => {
      if (cancelled || failed || progressing.current) return;
      progressing.current = true;
      try {
        const response = await fetch("/api/relay/progress", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action }),
        });
        const data = await readApiResponse(response, "Round progression");
        if (!response.ok) {
          throw new Error(
            typeof data.error === "string" ? data.error : `Round progression failed (HTTP ${response.status}).`,
          );
        }
        if (data.status === "submitted") {
          if (typeof data.hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(data.hash)) {
            throw new Error("The round relay returned an invalid transaction hash.");
          }
          await publicClient.waitForTransactionReceipt({ hash: data.hash as Hex });
          if (!cancelled) await refreshRef.current?.();
        }
      } catch (cause: unknown) {
        failed = true;
        if (!cancelled) setError(readable(cause, "Could not advance the round."));
      } finally {
        progressing.current = false;
      }
    };

    void progress();
    const timer = setInterval(() => void progress(), 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [chain.id, loop?.id, ready, resultId, view]);

  async function startQuickBetting(useExistingCredit = false) {
    if (!connected) {
      setError("Connect the wallet that will own the deposited balance.");
      return;
    }
    if (!auctionAddress) {
      setError("The round contract is not configured.");
      return;
    }
    if (savedSessionKey) {
      setError("Revoke the saved session key before creating another one.");
      return;
    }

    let deposit: bigint;
    let maxBet: bigint;
    let totalLimit: bigint;
    try {
      deposit = useExistingCredit ? 0n : parseEther(depositAmount);
      maxBet = parseEther(maxSessionBet);
      totalLimit = parseEther(totalSessionLimit);
    } catch {
      setError("Enter valid ETH amounts for the deposit and session limits.");
      return;
    }
    const uint128Max = (1n << 128n) - 1n;
    if (
      deposit < 0n ||
      (deposit === 0n && owed < MIN_STAKE) ||
      maxBet < MIN_STAKE ||
      totalLimit < maxBet ||
      totalLimit > uint128Max
    ) {
      setError("Deposit ETH or have at least 0.0005 ETH credit. The per-bet limit must be at least 0.0005 ETH and no greater than the total limit.");
      return;
    }

    const sessionAccount = privateKeyToAccount(generatePrivateKey());
    const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 24 * 60 * 60);
    setPending(true);
    setError("");
    try {
      const hash =
        deposit === 0n
          ? await writeContract(config, {
              address: auctionAddress,
              abi: auctionAbi,
              chainId: chain.id,
              functionName: "authorizeSessionKey",
              args: [sessionAccount.address, maxBet, totalLimit, expiresAt],
            })
          : await writeContract(config, {
              address: auctionAddress,
              abi: auctionAbi,
              chainId: chain.id,
              functionName: "depositAndAuthorizeSession",
              args: [sessionAccount.address, maxBet, totalLimit, expiresAt],
              value: deposit,
            });
      await publicClient.waitForTransactionReceipt({ hash });
      const session: QuickSession = {
        owner: connected,
        address: sessionAccount.address,
        account: sessionAccount,
        maxBet,
        totalLimit,
        expiresAt,
      };
      setQuickSession(session);
      setSavedSessionKey(session.address);
      try {
        window.localStorage.setItem(
          `clearance.session.${chain.id}.${connected.toLowerCase()}`,
          session.address,
        );
      } catch {
        setError("Session enabled for this tab, but the browser could not save its public key for revocation after reload.");
      }
      await refresh();
    } catch (cause: unknown) {
      setError(readable(cause, "Could not set up quick betting."));
    } finally {
      setPending(false);
    }
  }

  async function depositMore() {
    if (!connected || !auctionAddress) return;
    let amount: bigint;
    try {
      amount = parseEther(depositAmount);
    } catch {
      setError("Enter a valid ETH deposit amount.");
      return;
    }
    if (amount <= 0n) {
      setError("Deposit must be greater than zero.");
      return;
    }

    setPending(true);
    setError("");
    try {
      const hash = await writeContract(config, {
        address: auctionAddress,
        abi: auctionAbi,
        chainId: chain.id,
        functionName: "deposit",
        args: [],
        value: amount,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      await refresh();
    } catch (cause: unknown) {
      setError(readable(cause, "Could not deposit ETH."));
    } finally {
      setPending(false);
    }
  }

  async function revokeQuickBetting() {
    if (!connected || !savedSessionKey || !auctionAddress) return;
    setPending(true);
    setError("");
    try {
      const hash = await writeContract(config, {
        address: auctionAddress,
        abi: auctionAbi,
        chainId: chain.id,
        functionName: "revokeSessionKey",
        args: [savedSessionKey],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      setQuickSession(null);
      setSavedSessionKey(null);
      try {
        window.localStorage.removeItem(`clearance.session.${chain.id}.${connected.toLowerCase()}`);
      } catch {
        setError("The session was revoked on-chain, but its saved public address could not be removed from this browser.");
      }
    } catch (cause: unknown) {
      setError(readable(cause, "Could not revoke the betting session."));
    } finally {
      setPending(false);
      await refresh();
    }
  }

  async function relaySessionBet(session: QuickSession, up: boolean, amount: bigint): Promise<Hex> {
    if (!loop) throw new Error("The current round is not loaded.");
    const nonce = await publicClient.readContract({
      address: auctionAddress!,
      abi: auctionAbi,
      functionName: "sessionNonces",
      args: [session.owner, session.address],
    });
    const now = BigInt(Math.floor(Date.now() / 1000));
    const deadline = now + 60n < session.expiresAt ? now + 60n : session.expiresAt;
    if (deadline <= now) throw new Error("The betting session has expired. Authorize a new session to continue.");
    const message = {
      owner: session.owner,
      loopId: loop.id,
      up,
      multiplier: multiple,
      amount,
      nonce,
      deadline,
    };
    const signature = await session.account.signTypedData({
      domain: {
        name: "ClearanceAuction",
        version: "1",
        chainId: chain.id,
        verifyingContract: auctionAddress!,
      },
      types: BET_INTENT_TYPES,
      primaryType: "BetIntent",
      message,
    });
    const response = await fetch("/api/relay/bet", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        owner: session.owner,
        sessionKey: session.address,
        loopId: loop.id.toString(),
        up,
        multiplier: multiple,
        amount: amount.toString(),
        nonce: nonce.toString(),
        deadline: deadline.toString(),
        signature,
      }),
    });
    const result = await readApiResponse(response, "Bet relay");
    if (!response.ok) {
      throw new Error(typeof result.error === "string" ? result.error : `Bet relay failed (HTTP ${response.status}).`);
    }
    if (typeof result.hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(result.hash)) {
      throw new Error("The bet relay returned an invalid transaction hash.");
    }
    return result.hash as Hex;
  }

  async function onConnect() {
    const connector = connectors[0];
    if (!connector) {
      setError("No browser wallet found. Install one and reload.");
      return;
    }
    setError("");
    try {
      await connectAsync({ connector });
    } catch (cause: unknown) {
      const message = cause instanceof Error ? cause.message : "Could not connect the wallet.";
      setError(
        message.includes("Provider not found")
          ? "No browser wallet found. Install one, then use Connect wallet."
          : message,
      );
    }
  }

  async function onBet(up: boolean) {
    let value: bigint;
    try {
      value = parseEther(stake);
    } catch {
      setError("Enter an ETH amount.");
      return;
    }
    if (value < MIN_STAKE) {
      setError("Stake at least 0.0005 ETH.");
      return;
    }
    if (activeSession) {
      if (owed < value) {
        setError("Your betting credit does not cover this stake. Deposit more ETH.");
        return;
      }
      if (value > activeSession.maxBet) {
        setError("This stake exceeds the session's per-bet limit.");
        return;
      }
    } else {
      if (balance < MIN_STAKE) {
        setError("The wallet needs at least 0.0005 ETH.");
        return;
      }
      const availableCredit = owed < value ? owed : value;
      if (value - availableCredit > balance) {
        setError("The wallet does not cover that stake.");
        return;
      }
    }
    const fromCredit = activeSession ? value : owed < value ? owed : value;
    const pay = value - fromCredit;
    setPending(true);
    betting.current = true;
    setError("");
    setOwed((current) => (current > fromCredit ? current - fromCredit : 0n));
    if (signer) {
      setBets((current) => [...current, { bidder: signer, up, amount: value, multiplier: multiple }]);
    }
    try {
      const hash = activeSession
        ? await relaySessionBet(activeSession, up, value)
        : await submit({ functionName: "postBond", args: [up, multiple, value], value: pay }, !connected);
      await publicClient.waitForTransactionReceipt({ hash });
      await refresh();
    } catch (cause: unknown) {
      setError(readable(cause, "Could not place the bet."));
      await refresh();
    } finally {
      betting.current = false;
      setPending(false);
    }
  }

  const prints = useMemo(() => history.map((point) => personalize(point, signer)), [history, signer]);

  if (!auctionAddress) {
    return (
      <main>
        <Header
          signer={signer}
          local={Boolean(localAccount)}
          balance={0n}
          owed={0n}
          pending={false}
          onConnect={() => void onConnect()}
          onDisconnect={() => disconnect()}
          onWithdraw={() => undefined}
        />
        <p className="notice">Set NEXT_PUBLIC_AUCTION_ADDRESS, then restart the dev server.</p>
      </main>
    );
  }

  return (
    <main>
      <Header
        signer={signer}
        local={Boolean(localAccount)}
        balance={balance}
        owed={owed}
        pending={pending}
        onConnect={() => void onConnect()}
        onDisconnect={() => disconnect()}
        onWithdraw={() =>
          void submit({ functionName: "withdraw", args: [] }, !connected).then((hash) =>
            publicClient.waitForTransactionReceipt({ hash }).then(() => refresh()),
          )
        }
      />
      {error ? (
        <aside className="toast-error" role="alert">
          <p>{error}</p>
          <button type="button" aria-label="Dismiss error" onClick={() => setError("")}>
            Dismiss
          </button>
        </aside>
      ) : null}
      <section className="board" aria-label="Current round">
        <History points={prints} liveId={loop?.id ?? null} />
        <aside className="controls">
          <RoundFace
            view={view}
            loop={view === "pause" && result ? result : loop}
            bets={view === "pause" && result ? resultBets : bets}
            signer={signer}
            remaining={remaining}
            pauseLeft={view === "result" ? holdLeft : pauseLeft}
          />
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
            }}
          >
            <label>
              Stake
              <input aria-label="Stake in ETH" value={stake} onChange={(event) => setStake(event.target.value)} />
            </label>
            <div className="multiples">
              {MULTIPLIERS.map((item) => (
                <button key={item} type="button" data-on={item === multiple} onClick={() => setMultiple(item)}>
                  {item}x
                </button>
              ))}
            </div>
            <p className="earn">Earns {earnLabel(stake, multiple)} ETH</p>
            {view !== "betting" ? (
              <p className="meta" role="status" aria-live="polite">
                {view === "result"
                  ? "Next round opens shortly. Bets are not queued."
                  : view === "pause"
                    ? "Next round starts shortly."
                    : view === "measuring"
                      ? callbackDelayed
                        ? "Callback delayed. Still checking."
                        : "Waiting for the round callback. Bets are not queued."
                      : view === "closing"
                        ? "Betting is closed. Bets are not queued."
                        : "Loading round status."}
              </p>
            ) : null}
            <div className="sides">
              <button className="up" type="button" disabled={pending || !signer || view !== "betting" || !(activeSession ? sessionStakeCovered(stake, owed) : stakeCovered(stake, balance, owed))} onClick={() => void onBet(true)}>
                Up
              </button>
              <button className="down" type="button" disabled={pending || !signer || view !== "betting" || !(activeSession ? sessionStakeCovered(stake, owed) : stakeCovered(stake, balance, owed))} onClick={() => void onBet(false)}>
                Down
              </button>
            </div>
          </form>
          <dl className="stats">
            <div>
              <dt>House</dt>
              <dd>{formatEther(house)}</dd>
            </div>
            <div>
              <dt>In round</dt>
              <dd>{new Set((view === "pause" && result ? resultBets : bets).map((bet) => bet.bidder.toLowerCase())).size}</dd>
            </div>
          </dl>
          <section className="funding" aria-label="Betting balance and quick bet session">
            <div className="funding-balance">
              <span className="panel-title">Betting credit</span>
              <span className="num">{formatEther(owed)} ETH</span>
            </div>
            {!connected ? (
              <p className="empty">Connect your wallet to deposit and enable quick betting.</p>
            ) : activeSession ? (
              <>
                <p className="funding-note">
                  Quick bets are active for this tab. The session can stake up to {formatEther(activeSession.maxBet)} ETH
                  per bet, with a {formatEther(activeSession.totalLimit)} ETH total limit. It expires in 24 hours.
                </p>
                <form
                  className="form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void depositMore();
                  }}
                >
                  <label>
                    Add ETH credit
                    <input
                      aria-label="Additional deposit in ETH"
                      inputMode="decimal"
                      value={depositAmount}
                      onChange={(event) => setDepositAmount(event.target.value)}
                    />
                  </label>
                  <button type="submit" disabled={pending}>Deposit</button>
                </form>
                <button type="button" disabled={pending} onClick={() => void revokeQuickBetting()}>
                  Revoke quick-bet access
                </button>
              </>
            ) : savedSessionKey ? (
              <>
                <p className="funding-note">
                  A session key was authorized for this wallet, but its signing key is not available in this tab.
                  Revoke it before creating another session. Any remaining credit can still be withdrawn.
                </p>
                <button type="button" disabled={pending} onClick={() => void revokeQuickBetting()}>
                  Revoke saved session
                </button>
              </>
            ) : (
              <>
                <p className="funding-note">
                  Deposit and authorize a tab-only betting key in one wallet transaction. Bets use this credit without
                  a MetaMask confirmation each time. The key cannot withdraw and expires after 24 hours.
                </p>
                <form
                  className="form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void startQuickBetting();
                  }}
                >
                  <label>
                    Deposit ETH
                    <input
                      aria-label="Deposit amount in ETH"
                      inputMode="decimal"
                      value={depositAmount}
                      onChange={(event) => setDepositAmount(event.target.value)}
                    />
                  </label>
                  <label>
                    Maximum per bet
                    <input
                      aria-label="Maximum per bet in ETH"
                      inputMode="decimal"
                      value={maxSessionBet}
                      onChange={(event) => setMaxSessionBet(event.target.value)}
                    />
                  </label>
                  <label>
                    Total session stake limit
                    <input
                      aria-label="Total session limit in ETH"
                      inputMode="decimal"
                      value={totalSessionLimit}
                      onChange={(event) => setTotalSessionLimit(event.target.value)}
                    />
                  </label>
                  <button className="primary" type="submit" disabled={pending}>
                    Deposit & enable quick bets
                  </button>
                </form>
                {owed >= MIN_STAKE ? (
                  <button type="button" disabled={pending} onClick={() => void startQuickBetting(true)}>
                    Enable quick bets using existing credit
                  </button>
                ) : null}
              </>
            )}
          </section>
          <BetList bets={view === "pause" && result ? resultBets : bets} signer={signer} loop={view === "pause" && result ? result : loop} />
          <MyBets points={prints} />
        </aside>
      </section>
    </main>
  );
}

function RoundFace({
  view,
  loop,
  bets,
  signer,
  remaining,
  pauseLeft,
}: {
  view: RoundView;
  loop: Loop | null;
  bets: Bond[];
  signer: Address | undefined;
  remaining: number;
  pauseLeft: number;
}) {
  const settled = view === "result" || (view === "pause" && loop !== null && (loop.phase === 2 || loop.phase === 3));
  const outcome = settled && loop ? yours(loop, bets, signer) : null;
  const figure = settled && loop
    ? loop.measuredLatencyMs.toString()
    : view === "measuring"
      ? "…"
      : view === "pause"
        ? pauseLeft.toFixed(1)
        : view === "loading"
          ? "…"
          : remaining.toFixed(1);
  const unit = settled ? "ms" : view === "measuring" ? "measuring" : view === "closing" ? "closing" : "seconds";
  const move = !settled || !loop ? "" : loop.phase === 2 ? (loop.winningBoundMs === 1n ? "Up" : "Down") : "Flat";
  return (
    <div className="round-head">
      <p className="kicker">{loop ? `Round ${loop.id.toString()}` : "Round"}</p>
      <p className="figure" data-outcome={outcome ?? "print"}>
        {figure}
        <span className="unit">{unit}</span>
      </p>
      {settled ? <p className="meta">{move} · {pauseLeft.toFixed(1)}s</p> : null}
    </div>
  );
}

function BetList({
  bets,
  signer,
  loop,
}: {
  bets: Bond[];
  signer: Address | undefined;
  loop: Loop | null;
}) {
  if (!loop || bets.length === 0) {
    return (
      <div className="board-block">
        <h2 className="panel-title">Leaderboard</h2>
        <p className="empty">None</p>
      </div>
    );
  }
  const ranked = [...bets].sort((left, right) => (left.amount > right.amount ? -1 : left.amount < right.amount ? 1 : 0));
  return (
    <div className="board-block book-wrap">
      <h2 className="panel-title">Leaderboard</h2>
      <ul className="book">
        {ranked.map((bet, index) => {
          const label = betMark(loop, bet);
          return (
            <li key={`${bet.bidder}-${index}`} data-mark={label}>
              <span>{index + 1}. {sameAddress(bet.bidder, signer) ? "You" : short(bet.bidder)}</span>
              <span className="num" data-side={bet.up ? "up" : "down"}>
                {bet.up ? "Up" : "Down"} {bet.multiplier}x
              </span>
              <span className="num">{formatEther(bet.amount)} ETH</span>
              <span data-mark={label}>{label}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function MyBets({ points }: { points: PrintPoint[] }) {
  const rows = points.flatMap((point) =>
    point.mine.map((bet, index) => ({ point, bet, key: `${point.id}-${index}` })),
  );
  if (rows.length === 0) return null;
  const recent = rows.slice(-6).reverse();
  return (
    <div className="board-block">
      <h2 className="panel-title">Your bets</h2>
      <ul className="book">
        {recent.map(({ point, bet, key }) => {
          const label = betMark(
            { phase: point.phase, winningBoundMs: point.winningBoundMs },
            bet,
          );
          return (
            <li key={key} data-mark={label}>
              <span>R{point.id.toString()}</span>
              <span className="num" data-side={bet.up ? "up" : "down"}>
                {bet.up ? "Up" : "Down"} {bet.multiplier}x
              </span>
              <span className="num">{formatEther(bet.amount)}</span>
              <span data-mark={label}>{label}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function betMark(loop: { phase: Phase; winningBoundMs: bigint }, bet: { up: boolean }): Mark {
  const called = loop.phase === 2 && bet.up === (loop.winningBoundMs === 1n);
  return rowLabel(loop.phase, called);
}

function yours(loop: Loop, bets: Bond[], signer: Address | undefined): Mark | null {
  const mine = bets.filter((bet) => sameAddress(bet.bidder, signer));
  if (mine.length === 0) return null;
  const marks = mine.map((bet) => betMark(loop, bet));
  if (marks.some((mark) => mark === "Won")) return "Won";
  if (marks.some((mark) => mark === "Lost")) return "Lost";
  if (marks.some((mark) => mark === "Returned")) return "Returned";
  return "Open";
}

function moveText(point: PrintPoint): string {
  if (point.previous === null) return point.id === 1n ? "Sets the line" : "Earlier print is off the chart";
  if (point.measured > point.previous) return `Up from ${point.previous} ms`;
  if (point.measured < point.previous) return `Down from ${point.previous} ms`;
  return `Flat with ${point.previous} ms`;
}

function Tip({
  point,
  x,
  y,
  width,
  height,
}: {
  point: PrintPoint;
  x: number;
  y: number;
  width: number;
  height: number;
}) {
  const left = (x / width) * 100;
  const top = (y / height) * 100;
  const placeLeft = left > 62;
  return (
    <div
      className="tip"
      style={{
        left: `${left}%`,
        top: `${top}%`,
        transform: placeLeft ? "translate(calc(-100% - 12px), -50%)" : "translate(12px, -50%)",
      }}
    >
      <p>Round {point.id.toString()}</p>
      <p>
        {point.measured} ms · {moveText(point)}
      </p>
      <p>Base origin block {point.originBlock.toString()}</p>
      <p>Origin {point.originMs.toString()}</p>
      <p>Callback {point.settledAtMs.toString()}</p>
      {point.mine.map((bet, index) => {
        const label = betMark({ phase: point.phase, winningBoundMs: point.winningBoundMs }, bet);
        return (
          <p key={`${bet.bidder}-${index}`}>
            {bet.up ? "Up" : "Down"} {bet.multiplier}x · {formatEther(bet.amount)} · <strong data-mark={label}>{label}</strong>
          </p>
        );
      })}
    </div>
  );
}

function activityShade(point: PrintPoint): "win" | "loss" | "flat" {
  const marks = point.mine.map((bet) => betMark({ phase: point.phase, winningBoundMs: point.winningBoundMs }, bet));
  if (marks.includes("Lost")) return "loss";
  if (marks.includes("Won")) return "win";
  return "flat";
}

function personalize(point: PrintPoint, signer: Address | undefined): PrintPoint {
  const mine = point.book.filter((bet) => sameAddress(bet.bidder, signer));
  const up = mine.some((bet) => bet.up);
  const down = mine.some((bet) => !bet.up);
  const side: Side = up && down ? "both" : up ? "up" : down ? "down" : "none";
  return { ...point, mine, side };
}

type ChartView = { span: number; end: number | null };

type ChartAction =
  | { type: "zoom"; pixels: number; length: number }
  | { type: "setEnd"; end: number; length: number };

function chartView(state: ChartView, action: ChartAction): ChartView {
  const length = Math.max(action.length, 0);
  const limit = Math.max(length, 8);
  switch (action.type) {
    case "zoom": {
      const factor = Math.exp(action.pixels / 360);
      let span = Math.round(state.span * factor);
      span = Math.min(limit, Math.max(8, span));
      if (span === state.span) span = Math.min(limit, Math.max(8, state.span + (action.pixels > 0 ? 1 : -1)));
      if (state.end === null || length === 0) return { span, end: null };
      const right = Math.min(length, state.end);
      const left = Math.max(0, right - state.span);
      const center = (left + right) / 2;
      const nextRight = Math.min(length, Math.max(Math.min(span, length), Math.round(center + span / 2)));
      return { span, end: nextRight >= length ? null : nextRight };
    }
    case "setEnd": {
      if (length === 0) return state;
      const span = Math.min(state.span, length);
      const nextRight = Math.min(length, Math.max(span, action.end));
      return { span: state.span, end: nextRight >= length ? null : nextRight };
    }
    default: {
      const unexpected: never = action;
      return unexpected;
    }
  }
}

function History({ points, liveId }: { points: PrintPoint[]; liveId: bigint | null }) {
  const frame = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 640, height: 420 });
  const [hover, setHover] = useState<number | null>(null);
  const [grabbing, setGrabbing] = useState(false);
  const [view, dispatch] = useReducer(chartView, { span: 24, end: null });
  const drag = useRef<{ x: number; end: number; span: number; moved: boolean } | null>(null);
  const pointsRef = useRef(points);
  const dispatchRef = useRef(dispatch);
  const innerWRef = useRef(1);
  const viewRef = useRef(view);
  viewRef.current = view;
  pointsRef.current = points;
  dispatchRef.current = dispatch;
  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    const measure = () => {
      const box = node.getBoundingClientRect();
      const width = Math.max(220, Math.floor(box.width));
      const height = Math.max(160, Math.floor(box.height));
      setSize((current) => (current.width === width && current.height === height ? current : { width, height }));
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const length = pointsRef.current.length;
      if (length === 0) return;
      const state = viewRef.current;
      const span = Math.min(state.span, length);
      const currentEnd = state.end === null ? length : Math.min(length, Math.max(span, state.end));
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        const pointWidth = innerWRef.current / Math.max(span - 1, 1);
        dispatchRef.current({
          type: "setEnd",
          end: currentEnd + Math.round(event.deltaX / pointWidth),
          length,
        });
        return;
      }
      dispatchRef.current({ type: "zoom", pixels: event.deltaY, length });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      observer.disconnect();
      node.removeEventListener("wheel", onWheel);
    };
  }, []);
  const { width, height } = size;
  const pad = { left: 56, right: 16, top: 12, bottom: 24 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  innerWRef.current = innerW;
  const length = points.length;
  const windowSpan = Math.min(view.span, Math.max(length, 1));
  const endIndex = view.end === null ? length : Math.min(length, Math.max(windowSpan, view.end));
  const startIndex = Math.max(0, endIndex - windowSpan);
  const shown = points.slice(startIndex, endIndex);
  const measured = shown.map((point) => point.measured);
  const high = measured.length > 0 ? Math.max(...measured) : 1;
  const low = measured.length > 0 ? Math.min(...measured) : 0;
  const spread =
    measured.length > 0 ? Math.max((high - low) * 1.4, Math.max(200, high * 0.25)) : 1;
  const mid = measured.length > 0 ? (high + low) / 2 : 0.5;
  const yMax = mid + spread / 2;
  const yMin = mid - spread / 2;
  const yOf = (value: number) => pad.top + innerH - ((value - yMin) / (yMax - yMin)) * innerH;
  const showingLatest = length > 0 && endIndex === length;
  const ghost = showingLatest && liveId !== null && points[length - 1].id !== liveId;
  const slots = shown.length + (ghost ? 1 : 0);
  const xOf = (index: number) => (slots <= 1 ? pad.left + innerW / 2 : pad.left + (innerW * index) / (slots - 1));
  const base = pad.top + innerH;
  const loopLine = shown.map((point, index) => `${xOf(index)},${yOf(point.measured)}`).join(" ");
  const pingAt = shown.length;
  const pingY = shown.length === 0 ? base / 2 : yOf(shown[shown.length - 1].measured);
  const pingX = shown.length === 0 ? pad.left + innerW / 2 : xOf(ghost ? pingAt : shown.length - 1);
  return (
    <div className="history">
      <div className="chart-head">
        <h2>Loop time</h2>
        <p className="legend">
          <span><i className="swatch win" /> Win</span>
          <span><i className="swatch loss" /> Loss</span>
        </p>
      </div>
      <div
        className="chart-frame"
        ref={frame}
        role="group"
        tabIndex={0}
        aria-label="Loop chart"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const count = pointsRef.current.length;
          const span = Math.min(view.span, Math.max(count, 1));
          const end = view.end === null ? count : Math.min(count, Math.max(span, view.end));
          drag.current = { x: event.clientX, end, span, moved: false };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const active = drag.current;
          if (!active) return;
          const dx = event.clientX - active.x;
          if (!active.moved && Math.abs(dx) < 4) return;
          active.moved = true;
          setGrabbing(true);
          setHover(null);
          const pointWidth = innerW / Math.max(active.span - 1, 1);
          dispatch({ type: "setEnd", end: active.end - Math.round(dx / pointWidth), length: pointsRef.current.length });
        }}
        onPointerUp={() => {
          drag.current = null;
          setGrabbing(false);
        }}
        onPointerCancel={() => {
          drag.current = null;
          setGrabbing(false);
        }}
      >
      <svg
        className={grabbing ? "chart dragging" : "chart"}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Reactive loop time"
      >
        <line className="axis" x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + innerH} />
        <line className="axis" x1={pad.left} y1={pad.top + innerH} x2={pad.left + innerW} y2={pad.top + innerH} />
        <text x={4} y={pad.top + 12}>
          {Math.round(yMax)}
        </text>
        <text x={4} y={pad.top + innerH}>
          {Math.round(yMin)}
        </text>
        {shown.slice(1).map((point, index) => {
          const shade = activityShade(point);
          if (shade === "flat") return null;
          const x0 = xOf(index);
          const y0 = yOf(shown[index].measured);
          const x1 = xOf(index + 1);
          const y1 = yOf(point.measured);
          return (
            <polygon
              key={`area-${point.id.toString()}`}
              points={`${x0},${y0} ${x1},${y1} ${x1},${base} ${x0},${base}`}
              className={`area ${shade}`}
            />
          );
        })}
        {shown.length > 1 ? <polyline points={loopLine} className="series" /> : null}
        {shown.slice(1).map((point, index) => {
          const shade = activityShade(point);
          if (shade === "flat") return null;
          return (
            <line
              key={`you-${point.id.toString()}`}
              x1={xOf(index)}
              y1={yOf(shown[index].measured)}
              x2={xOf(index + 1)}
              y2={yOf(point.measured)}
              className={`user ${shade}`}
            />
          );
        })}
        {shown.map((point, index) => {
          const x = xOf(index);
          const y = yOf(point.measured);
          const shade = activityShade(point);
          const labelEvery = Math.max(1, Math.ceil(shown.length / 4));
          const showLabel = index % labelEvery === 0 || index === shown.length - 1;
          return (
            <g
              key={point.id.toString()}
              onMouseEnter={() => {
                if (!drag.current?.moved) setHover(index);
              }}
              onMouseLeave={() => setHover(null)}
              onMouseOver={() => {
                if (!drag.current?.moved) setHover(index);
              }}
            >
              <circle cx={x} cy={y} r={14} className="hit" />
              <circle cx={x} cy={y} r={hover === index || shade !== "flat" ? 4 : 2.5} className={shade === "flat" ? "dot" : `dot ${shade}`} />
              {showLabel ? (
                <text x={x} y={height - 6} textAnchor="middle">
                  {point.id.toString()}
                </text>
              ) : null}
            </g>
          );
        })}
        {showingLatest && shown.length > 0 ? (
          <g className="live">
            <circle cx={pingX} cy={pingY} r={5} className="ping" />
            <circle cx={pingX} cy={pingY} r={3} className="live-dot" />
          </g>
        ) : null}
      </svg>
      {hover !== null && shown[hover] ? (
        <Tip point={shown[hover]} x={xOf(hover)} y={yOf(shown[hover].measured)} width={width} height={height} />
      ) : null}
      </div>
    </div>
  );
}

function Header({
  signer,
  local,
  balance,
  owed,
  pending,
  onConnect,
  onDisconnect,
  onWithdraw,
}: {
  signer: Address | undefined;
  local: boolean;
  balance: bigint;
  owed: bigint;
  pending: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onWithdraw: () => void;
}) {
  return (
    <header className="topbar">
      <div>
        <h1>
          <svg className="mark" viewBox="0 0 64 28" aria-hidden="true">
            <polyline points="2,24 18,6 34,20 62,4" />
            <circle cx="62" cy="4" r="2.6" />
          </svg>
          Clearance
        </h1>
      </div>
      <div className="top-actions">
        {signer ? (
          <span className="who" title={signer}>
            <span>{local ? "Anvil dev account" : "Connected"} {short(signer)}</span>
            <span className="who-address">{ethText(balance)} ETH</span>
          </span>
        ) : null}
        {owed > 0n ? (
          <button type="button" disabled={pending} onClick={onWithdraw}>
            Withdraw {formatEther(owed)} ETH
          </button>
        ) : null}
        {signer && !local ? (
          <button type="button" onClick={onDisconnect}>
            Disconnect
          </button>
        ) : (
          <button className="primary" type="button" onClick={onConnect}>
            Connect wallet
          </button>
        )}
      </div>
    </header>
  );
}

function roundView(loop: Loop | null, now: number): RoundView {
  if (!loop || now === 0) return "loading";
  if (loop.phase === 2 || loop.phase === 3) return "result";
  if (loop.released && loop.phase === 1) return "measuring";
  const seconds = now / 1000;
  if (seconds < Number(loop.windowStart)) return "pause";
  if (seconds < Number(loop.windowEnd)) return "betting";
  return "closing";
}

function rowLabel(phase: Phase, winner: boolean): Mark {
  switch (phase) {
    case 0:
    case 1:
      return "Open";
    case 2:
      return winner ? "Won" : "Lost";
    case 3:
      return "Returned";
    default: {
      const unexpected: never = phase;
      return unexpected;
    }
  }
}

async function readLoop(id: bigint): Promise<Loop> {
  if (!auctionAddress) throw new Error("The round contract is not configured.");
  const loop = await publicClient.readContract({
    address: auctionAddress,
    abi: auctionAbi,
    functionName: "getLoop",
    args: [id],
  });
  return {
    id,
    phase: asPhase(loop.phase),
    released: loop.released,
    windowEnd: loop.windowEnd,
    windowStart: loop.windowStart,
    winner: loop.winner,
    winningBoundMs: loop.winningBoundMs,
    measuredLatencyMs: loop.measuredLatencyMs,
    originMs: loop.originMs,
    settledAtMs: loop.settledAtMs,
    originBlock: loop.originBlock,
  };
}

const baseTimeAddress = "0x4200000000000000000000000000000000000030" as const;

const baseTimeAbi = [
  {
    type: "function",
    name: "setTimestampMillisPart",
    stateMutability: "nonpayable",
    inputs: [{ name: "part", type: "uint16" }],
    outputs: [],
  },
] as const;

/** One Lasna block, then 1 to 8 Base blocks of 200 ms. The contract records the clock delta, not this draw. */
function sampleCallbackDelayMs(): number {
  const baseBlocks = 1 + Math.floor(Math.random() * 8);
  return 1000 + baseBlocks * 200;
}

async function settleLocally(loopId: bigint): Promise<void> {
  return enqueueWrite(() => settleLocallyNow(loopId));
}

async function settleLocallyNow(loopId: bigint): Promise<void> {
  if (chain.id !== 31337 || !auctionAddress) return;
  const reactive = configuredReactive();
  const sender = localWallet()?.account.address;
  if (!reactive || !sender) throw new Error("The reactive contract is not configured.");
  const delayMs = sampleCallbackDelayMs();
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  const current = await readLoop(loopId);
  if (!current.released || current.phase !== 1) return;
  const proxy = await publicClient.readContract({
    address: auctionAddress,
    abi: auctionAbi,
    functionName: "_SERVICE_PROVIDER",
  });
  const now = Date.now();
  const wallSec = BigInt(Math.floor(now / 1000));
  const latest = await publicClient.getBlock();
  const stamp = wallSec > latest.timestamp ? wallSec : latest.timestamp + 1n;
  const part = Math.floor((now % 1000) / 200) * 200;
  const rpc = publicClient as unknown as {
    request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  };
  await rpc.request({ method: "anvil_setAutomine", params: [false] });
  try {
    await rpc.request({ method: "anvil_setNextBlockTimestamp", params: [`0x${stamp.toString(16)}`] });
    await rpc.request({ method: "anvil_impersonateAccount", params: [proxy] });
    await rpc.request({
      method: "eth_sendTransaction",
      params: [
        {
          from: sender,
          to: baseTimeAddress,
          data: encodeFunctionData({ abi: baseTimeAbi, functionName: "setTimestampMillisPart", args: [part] }),
        },
      ],
    });
    await rpc.request({
      method: "eth_sendTransaction",
      params: [
        {
          from: proxy,
          to: auctionAddress,
          gas: "0x1e8480",
          data: encodeFunctionData({
            abi: auctionAbi,
            functionName: "settle",
            args: [reactive, loopId, current.originMs, current.originBlock, 0n],
          }),
        },
      ],
    });
    await rpc.request({ method: "anvil_mine", params: ["0x1"] });
  } finally {
    await rpc.request({ method: "anvil_setAutomine", params: [true] });
  }
}

async function readBonds(id: bigint): Promise<Bond[]> {
  if (!auctionAddress) return [];
  const [bidders, ups, multipliers, amounts] = await publicClient.readContract({
    address: auctionAddress,
    abi: auctionAbi,
    functionName: "getBonds",
    args: [id],
  });
  return bidders.map((bidder, index) => ({
    bidder,
    up: ups[index],
    multiplier: multipliers[index],
    amount: amounts[index],
  }));
}

async function readSettledRange(from: bigint, to: bigint, previousMeasured: number | null): Promise<PrintPoint[]> {
  if (!auctionAddress || to < from) return [];
  const ids: bigint[] = [];
  for (let id = from; id <= to; id += 1n) ids.push(id);
  const loops: Loop[] = [];
  const books: Bond[][] = [];
  const chunk = 40;
  for (let index = 0; index < ids.length; index += chunk) {
    const slice = ids.slice(index, index + chunk);
    const [loopSlice, bookSlice] = await Promise.all([
      Promise.all(slice.map((id) => readLoop(id))),
      Promise.all(slice.map((id) => readBonds(id))),
    ]);
    loops.push(...loopSlice);
    books.push(...bookSlice);
  }
  let previous = previousMeasured;
  return ids.map((id, index) => {
    const loop = loops[index];
    const book = books[index];
    const measured = Number(loop.measuredLatencyMs);
    const point: PrintPoint = {
      id,
      measured,
      side: "none",
      phase: loop.phase,
      winningBoundMs: loop.winningBoundMs,
      originMs: loop.originMs,
      settledAtMs: loop.settledAtMs,
      originBlock: loop.originBlock,
      previous,
      participants: new Set(book.map((bet) => bet.bidder.toLowerCase())).size,
      book,
      mine: [],
    };
    previous = measured;
    return point;
  });
}

function readable(cause: unknown, fallback: string): string {
  const message = cause instanceof Error ? cause.message : fallback;
  if (/timed out|timeout|took too long/i.test(message)) return "The RPC request timed out. The app will retry shortly.";
  if (message.includes("WindowClosed") || message.includes("0x2f23cfcd")) return "That round just closed.";
  if (message.includes("WindowPaused")) return "The next round has not opened.";
  if (message.includes("NotSettled")) return "This round is still settling.";
  if (message.includes("AlreadyReleased") || message.includes("0x63b4904e")) return "This round is waiting for its callback.";
  if (message.includes("HouseShort")) return "The house cannot cover that multiplier.";
  if (message.includes("PaymentMismatch")) return "That stake spends your balance first.";
  if (message.includes("BadMultiplier")) return "Pick 1x, 2x, 3x, or 16x.";
  const line = message.split("\n")[0];
  return line.length > 180 ? `${line.slice(0, 180)}…` : line;
}

function ethText(value: bigint): string {
  const [whole, frac = ""] = formatEther(value).split(".");
  const trimmed = frac.replace(/0+$/, "").slice(0, 4);
  return trimmed.length > 0 ? `${whole}.${trimmed}` : whole;
}

function earnLabel(stake: string, multiple: Multiplier): string {
  try {
    return ethText(parseEther(stake) * BigInt(multiple - 1));
  } catch {
    return "0";
  }
}

function stakeCovered(stake: string, balance: bigint, credit: bigint): boolean {
  try {
    const value = parseEther(stake);
    if (value < MIN_STAKE || balance < MIN_STAKE) return false;
    const pay = credit >= value ? 0n : value - credit;
    return pay <= balance;
  } catch {
    return false;
  }
}

function sessionStakeCovered(stake: string, credit: bigint): boolean {
  try {
    const value = parseEther(stake);
    return value >= MIN_STAKE && value <= credit;
  } catch {
    return false;
  }
}

function sameAddress(left: Address | undefined, right: Address | undefined): boolean {
  if (!left || !right) return false;
  return left.toLowerCase() === right.toLowerCase();
}

function short(value: string): string {
  return `${value.slice(0, 8)}…${value.slice(-4)}`;
}
