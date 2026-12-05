import { getAddress, isAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { auctionAbi } from "../../../../lib/abi";
import { getServerRelayConfig } from "../../../../lib/server-relay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const betIntentTypes = {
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

type RelayBody = {
  owner: string;
  sessionKey: string;
  loopId: string;
  up: boolean;
  multiplier: number;
  amount: string;
  nonce: string;
  deadline: string;
  signature: string;
};

function readUint(value: unknown, name: string): bigint {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(`${name} must be an unsigned integer string.`);
  }
  return BigInt(value);
}

export async function POST(request: Request) {
  let body: Partial<RelayBody>;
  try {
    body = (await request.json()) as Partial<RelayBody>;
  } catch {
    return Response.json({ error: "Malformed bet authorization." }, { status: 400 });
  }
  if (
    typeof body.owner !== "string" ||
    !isAddress(body.owner) ||
    typeof body.sessionKey !== "string" ||
    !isAddress(body.sessionKey) ||
    typeof body.up !== "boolean" ||
    !Number.isInteger(body.multiplier) ||
    ![1, 2, 3, 16].includes(body.multiplier as number) ||
    typeof body.signature !== "string" ||
    !/^0x[0-9a-f]+$/i.test(body.signature)
  ) {
    return Response.json({ error: "Malformed bet authorization." }, { status: 400 });
  }

  let loopId: bigint;
  let amount: bigint;
  let nonce: bigint;
  let deadline: bigint;
  try {
    loopId = readUint(body.loopId, "loopId");
    amount = readUint(body.amount, "amount");
    nonce = readUint(body.nonce, "nonce");
    deadline = readUint(body.deadline, "deadline");
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Malformed bet authorization.";
    return Response.json({ error: message }, { status: 400 });
  }

  const owner = getAddress(body.owner);
  const sessionKey = getAddress(body.sessionKey);
  const signature = body.signature as Hex;
  try {
    const { chainId, chain, auction, publicClient, walletClient, account } = getServerRelayConfig();

    if (await publicClient.getChainId() !== chainId) {
      return Response.json({ error: "The relay RPC is connected to the wrong chain." }, { status: 503 });
    }

    const message = {
      owner,
      loopId,
      up: body.up,
      multiplier: body.multiplier as number,
      amount,
      nonce,
      deadline,
    };
    const recovered = await recoverTypedDataAddress({
      domain: { name: "ClearanceAuction", version: "1", chainId, verifyingContract: auction },
      types: betIntentTypes,
      primaryType: "BetIntent",
      message,
      signature,
    });
    if (recovered.toLowerCase() !== sessionKey.toLowerCase()) {
      return Response.json({ error: "The bet signature does not match the session key." }, { status: 403 });
    }

    const [session, currentNonce, credit, currentLoop, block] = await Promise.all([
      publicClient.readContract({
        address: auction,
        abi: auctionAbi,
        functionName: "sessionKeys",
        args: [owner, sessionKey],
      }),
      publicClient.readContract({
        address: auction,
        abi: auctionAbi,
        functionName: "sessionNonces",
        args: [owner, sessionKey],
      }),
      publicClient.readContract({
        address: auction,
        abi: auctionAbi,
        functionName: "withdrawable",
        args: [owner],
      }),
      publicClient.readContract({ address: auction, abi: auctionAbi, functionName: "loopCount" }),
      publicClient.getBlock(),
    ]);

    const [maxBet, totalLimit, spent, expiresAt] = session;
    const now = block.timestamp;
    if (loopId !== currentLoop) return Response.json({ error: "The betting round has changed. Try again." }, { status: 409 });
    if (nonce !== currentNonce) return Response.json({ error: "This bet authorization was already used or expired." }, { status: 409 });
    if (expiresAt === 0n || now > expiresAt) return Response.json({ error: "The betting session has expired." }, { status: 403 });
    if (deadline < now || deadline > expiresAt) return Response.json({ error: "The bet authorization has expired." }, { status: 403 });
    if (amount === 0n || amount > maxBet || amount > totalLimit - spent) {
      return Response.json({ error: "This bet exceeds the session's spending limits." }, { status: 403 });
    }
    if (credit < amount) return Response.json({ error: "Deposit more ETH before placing this bet." }, { status: 402 });

    const simulation = await publicClient.simulateContract({
      account: account.address,
      address: auction,
      abi: auctionAbi,
      functionName: "postBondFor",
      args: [owner, sessionKey, body.up, body.multiplier as 1 | 2 | 3 | 16, amount, nonce, deadline, signature],
    });
    const hash = await walletClient.writeContract(simulation.request);
    return Response.json({ hash });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "The bet could not be relayed.";
    console.error("Session bet relay failed:", message);
    return Response.json({ error: message }, { status: 500 });
  }
}
