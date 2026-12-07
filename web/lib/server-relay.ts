import {
  createPublicClient,
  createWalletClient,
  defineChain,
  fallback,
  getAddress,
  http,
  isAddress,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export function getServerRelayConfig() {
  const chainId = Number(process.env.CLEARANCE_CHAIN_ID ?? process.env.NEXT_PUBLIC_CHAIN_ID ?? "84532");
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("CLEARANCE_CHAIN_ID is invalid.");

  const rpcUrl =
    process.env.CLEARANCE_RPC_URL ??
    process.env.NEXT_PUBLIC_RPC_URL ??
    (chainId === 31337 ? "http://127.0.0.1:8545" : "https://sepolia.base.org");
  const auction = process.env.CLEARANCE_AUCTION_ADDRESS ?? process.env.NEXT_PUBLIC_AUCTION_ADDRESS;
  const privateKey = process.env.CLEARANCE_RELAYER_PRIVATE_KEY;
  if (!auction || !isAddress(auction)) throw new Error("CLEARANCE_AUCTION_ADDRESS is not configured.");
  if (!privateKey || !/^0x[0-9a-f]{64}$/i.test(privateKey)) {
    throw new Error("CLEARANCE_RELAYER_PRIVATE_KEY is not configured.");
  }

  const chain = defineChain({
    id: chainId,
    name: chainId === 84532 ? "Base Sepolia" : chainId === 31337 ? "Anvil" : `Clearance chain ${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    ...(chainId === 84532
      ? { blockExplorers: { default: { name: "Basescan", url: "https://sepolia.basescan.org" } } }
      : {}),
  });
  const account = privateKeyToAccount(privateKey as Hex);
  const transport =
    chainId === 84532
      ? fallback([
          http(rpcUrl),
          ...(rpcUrl === "https://base-sepolia-rpc.publicnode.com" ? [] : [http("https://base-sepolia-rpc.publicnode.com")]),
        ])
      : http(rpcUrl);
  return {
    chainId,
    chain,
    auction: getAddress(auction),
    publicClient: createPublicClient({ chain, transport }),
    walletClient: createWalletClient({ account, chain, transport }),
    account,
  };
}
