import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baseRpc = process.env.BASE_SEPOLIA_RPC ?? "https://sepolia.base.org";
const lasnaRpc = process.env.LASNA_RPC ?? "https://lasna-rpc.rnk.dev/";
const auction = process.env.CLEARANCE_AUCTION;
const reactive = process.env.CLEARANCE_REACTIVE;
const auctionId = BigInt(process.env.CLEARANCE_AUCTION_ID ?? "0");
const originHash = process.env.CLEARANCE_ORIGIN_HASH;

if (!auction || !reactive || !originHash || auctionId === 0n) {
  throw new Error("measure.ps1 must set the CLEARANCE_* environment variables");
}

const settledTopic = keccak(
  "AuctionSettled(uint256,address,uint64,uint256)",
);
const refundedTopic = keccak("AuctionRefunded(uint256,uint256)");
const reactionTopic = keccak("Reaction(uint256,uint256,uint256,uint256)");
const idTopic = "0x" + auctionId.toString(16).padStart(64, "0");

const originReceipt = await rpc(baseRpc, "eth_getTransactionReceipt", [originHash]);
const originBlock = Number(originReceipt.blockNumber);
const latestBase = Number(await rpc(baseRpc, "eth_blockNumber", []));
const callbackLogs = [
  ...(await getLogs(baseRpc, auction, [settledTopic, idTopic], originBlock, latestBase)),
  ...(await getLogs(baseRpc, auction, [refundedTopic, idTopic], originBlock, latestBase)),
];
if (callbackLogs.length === 0) {
  throw new Error(`No settlement log for auction ${auctionId} on Base Sepolia`);
}
const callback = callbackLogs[callbackLogs.length - 1];
const callbackBlock = Number(callback.blockNumber);

const latestLasna = Number(await rpc(lasnaRpc, "eth_blockNumber", []));
const fromLasna = Math.max(0, latestLasna - 20000);
const reactions = await getLogs(lasnaRpc, reactive, [reactionTopic, idTopic], fromLasna, latestLasna);
if (reactions.length === 0) {
  throw new Error(`No Reaction log for auction ${auctionId} on Lasna`);
}
const reactiveHash = reactions[reactions.length - 1].transactionHash;

const originHeader = await rpc(baseRpc, "eth_getBlockByNumber", [originReceipt.blockNumber, false]);
const callbackHeader = await rpc(baseRpc, "eth_getBlockByNumber", [callback.blockNumber, false]);
const originMs = headerMs(originHeader);
const callbackMs = headerMs(callbackHeader);
const rpcLatency = originMs !== null && callbackMs !== null ? callbackMs - originMs : null;

const fields = JSON.parse(
  cast([
    "call",
    auction,
    "getLoop(uint256)(uint8,bool,uint64,uint256,uint256,address,uint64,uint256,uint256,uint256,uint256,uint256,uint64)",
    auctionId.toString(),
    "--rpc-url",
    baseRpc,
    "--json",
  ]),
);
const measured = String(fields[7]);
const phase = String(fields[0]);
const winningBound = String(fields[6]);
const direction =
  phase === "3"
    ? "First print or flat; stake returned"
    : winningBound === "1"
      ? "Up"
      : "Down";

const lead = [
  `**Measured callback loop: ${measured} ms.**`,
  "",
  `- **Origin:** Base Sepolia block ${originBlock}, timestamp \`${originMs ?? "unavailable"}\`; [transaction](https://sepolia.basescan.org/tx/${originHash}).`,
  `- **Reactive response:** Lasna transaction \`${reactiveHash}\`.`,
  `- **Callback:** Base Sepolia block ${callbackBlock}, timestamp \`${callbackMs ?? "unavailable"}\`; [transaction](https://sepolia.basescan.org/tx/${callback.transactionHash}).`,
  `- **Direction:** ${direction}.`,
  "",
  "Clearance emits the origin event on Base Sepolia; the live Chainlink feed is not used. Both timestamps come from Base's `BaseTime.timestampMs()` clock.",
  rpcLatency === null
    ? "The RPC did not return `timestampMs` for one block; the displayed loop time is the value stored by the settlement contract."
    : `The Base block timestamps confirm a ${rpcLatency} ms difference.`,
].join("\n");

const readmePath = join(root, "README.md");
const readme = readFileSync(readmePath, "utf8");
const next = readme.replace(
  /<!-- measurement:start -->[\s\S]*<!-- measurement:end -->/,
  `<!-- measurement:start -->\n${lead}\n<!-- measurement:end -->`,
);
if (next === readme) throw new Error("README is missing measurement markers");
writeFileSync(readmePath, next);
console.log(lead);

function keccak(signature) {
  return cast(["keccak", signature]);
}

function cast(args) {
  return execFileSync("cast", args, { encoding: "utf8" }).trim();
}

async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method} ${JSON.stringify(body.error)}`);
  return body.result;
}

async function getLogs(url, address, topics, fromBlock, toBlock) {
  const step = 180;
  const found = [];
  for (let start = fromBlock; start <= toBlock; start += step) {
    const end = Math.min(start + step - 1, toBlock);
    const batch = await rpc(url, "eth_getLogs", [
      {
        address,
        topics,
        fromBlock: "0x" + start.toString(16),
        toBlock: "0x" + end.toString(16),
      },
    ]);
    found.push(...batch);
  }
  return found;
}

function headerMs(header) {
  if (!header || header.timestampMs === undefined || header.timestampMs === null) return null;
  return Number(BigInt(header.timestampMs));
}
