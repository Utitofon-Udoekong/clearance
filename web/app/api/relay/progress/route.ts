import { auctionAbi } from "../../../../lib/abi";
import { getServerRelayConfig } from "../../../../lib/server-relay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ProgressAction = "close" | "advance";

export async function POST(request: Request) {
  let action: unknown;
  try {
    action = (await request.json() as { action?: unknown }).action;
  } catch {
    return Response.json({ error: "Malformed progress request." }, { status: 400 });
  }
  if (action !== "close" && action !== "advance") {
    return Response.json({ error: "Unknown progress action." }, { status: 400 });
  }

  try {
    const { chainId, auction, publicClient, walletClient, account } = getServerRelayConfig();
    if (chainId !== 84532 || await publicClient.getChainId() !== chainId) {
      return Response.json({ error: "Round progression is configured for the wrong chain." }, { status: 503 });
    }

    const [loopId, block, resultPause] = await Promise.all([
      publicClient.readContract({ address: auction, abi: auctionAbi, functionName: "loopCount" }),
      publicClient.getBlock(),
      publicClient.readContract({ address: auction, abi: auctionAbi, functionName: "RESULT_PAUSE" }),
    ]);
    const loop = await publicClient.readContract({
      address: auction,
      abi: auctionAbi,
      functionName: "getLoop",
      args: [loopId],
    });
    const ready =
      action === "close"
        ? loop.phase === 1 && !loop.released && block.timestamp >= loop.windowEnd
        : (loop.phase === 2 || loop.phase === 3) &&
          block.timestamp >= loop.settledAtMs / 1000n + resultPause;
    if (!ready) return Response.json({ status: "idle" });

    const functionName = action === "close" ? "closeWindow" : "advance";
    const simulation = await publicClient.simulateContract({
      account,
      address: auction,
      abi: auctionAbi,
      functionName,
      args: [],
    });
    const hash = await walletClient.writeContract(simulation.request);
    return Response.json({ status: "submitted", action, hash });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Round progression failed.";
    console.error("Round progression relay failed:", { action, message });
    return Response.json({ error: message }, { status: 503 });
  }
}
