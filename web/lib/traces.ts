import { parseAbiItem, type PublicClient } from "viem";

const releasedEvent = parseAbiItem(
  "event Released(uint256 indexed auctionId, uint256 originMs, uint256 originBlock)",
);
const settledEvent = parseAbiItem(
  "event AuctionSettled(uint256 indexed auctionId, address indexed winner, uint64 winningBoundMs, uint256 measuredLatencyMs)",
);
const refundedEvent = parseAbiItem(
  "event AuctionRefunded(uint256 indexed auctionId, uint256 measuredLatencyMs)",
);
const reactionEvent = parseAbiItem(
  "event Reaction(uint256 indexed auctionId, uint256 originMs, uint256 originBlock, uint256 originTxHash)",
);

export type Traces = {
  origin?: `0x${string}`;
  reactive?: `0x${string}`;
  callback?: `0x${string}`;
};

const STEP = BigInt(180);
const LOOKBACK = BigInt(30000);
const MAX_CHUNKS = 40;

type CacheEntry = { through: bigint; hash?: `0x${string}` };
const cache = new Map<string, CacheEntry>();

export async function loadTraces(
  client: PublicClient,
  auction: `0x${string}`,
  reactive: `0x${string}` | null,
  auctionId: bigint,
  lasna: PublicClient,
): Promise<Traces> {
  const [origin, settled, refunded, reaction] = await Promise.all([
    latestHash(client, auction, releasedEvent, auctionId).catch(() => undefined),
    latestHash(client, auction, settledEvent, auctionId).catch(() => undefined),
    latestHash(client, auction, refundedEvent, auctionId).catch(() => undefined),
    reactive
      ? latestHash(lasna, reactive, reactionEvent, auctionId).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  return { origin, callback: settled ?? refunded, reactive: reaction };
}

async function latestHash(
  client: PublicClient,
  address: `0x${string}`,
  event: typeof releasedEvent | typeof settledEvent | typeof refundedEvent | typeof reactionEvent,
  auctionId: bigint,
): Promise<`0x${string}` | undefined> {
  const latest = await client.getBlockNumber();
  const key = `${client.chain?.id ?? 0}:${address}:${event.name}:${auctionId}`;
  const previous = cache.get(key);
  const from = previous ? previous.through + BigInt(1) : latest > LOOKBACK ? latest - LOOKBACK : BigInt(0);
  if (from > latest) return previous?.hash;

  const logs = await readRange(client, address, event, auctionId, from, latest);
  const hash = logs.at(-1)?.transactionHash ?? previous?.hash;
  cache.set(key, { through: latest, hash: hash ?? undefined });
  return hash ?? undefined;
}

async function readRange(
  client: PublicClient,
  address: `0x${string}`,
  event: typeof releasedEvent | typeof settledEvent | typeof refundedEvent | typeof reactionEvent,
  auctionId: bigint,
  from: bigint,
  to: bigint,
) {
  if (to - from <= STEP) {
    return client.getLogs({ address, event, args: { auctionId }, fromBlock: from, toBlock: to });
  }
  try {
    return await client.getLogs({ address, event, args: { auctionId }, fromBlock: from, toBlock: to });
  } catch {
    let chunks = 0;
    for (let end = to; end >= from && chunks < MAX_CHUNKS; end -= STEP) {
      chunks += 1;
      const start = end - STEP + BigInt(1) < from ? from : end - STEP + BigInt(1);
      const batch = await client.getLogs({
        address,
        event,
        args: { auctionId },
        fromBlock: start,
        toBlock: end,
      });
      if (batch.length > 0) return batch;
    }
    return [];
  }
}
