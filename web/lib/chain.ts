import { createPublicClient, createWalletClient, defineChain, fallback, http, isAddress, type Chain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { injected } from "@wagmi/core";
import { createConfig } from "wagmi";

const chainId = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? "84532");
const rpcUrl = process.env.NEXT_PUBLIC_RPC_URL ?? "https://sepolia.base.org";
const lasnaRpc = process.env.NEXT_PUBLIC_LASNA_RPC ?? "https://lasna-rpc.rnk.dev/";

export const chain: Chain =
  chainId === 31337
    ? defineChain({
        id: 31337,
        name: "Anvil",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [rpcUrl] } },
      })
    : { ...baseSepolia, rpcUrls: { default: { http: [rpcUrl] } } };

export const lasna = defineChain({
  id: 5318007,
  name: "Reactive Lasna",
  nativeCurrency: { name: "REACT", symbol: "lREACT", decimals: 18 },
  rpcUrls: { default: { http: [lasnaRpc] } },
  blockExplorers: { default: { name: "Reactscan", url: "https://lasna.reactscan.net" } },
});

const transport =
  chainId === 84532
    ? fallback([
        http(rpcUrl, { batch: { batchSize: 40, wait: 10 } }),
        ...(rpcUrl === "https://base-sepolia-rpc.publicnode.com"
          ? []
          : [http("https://base-sepolia-rpc.publicnode.com", { batch: { batchSize: 40, wait: 10 } })]),
      ])
    : http(rpcUrl, { batch: { batchSize: 40, wait: 10 } });

export const publicClient = createPublicClient({ chain, transport });
export const lasnaClient = createPublicClient({ chain: lasna, transport: http(lasnaRpc) });

export const config = createConfig({
  chains: [chain],
  connectors: [injected()],
  transports: { [chain.id]: transport },
  ssr: true,
});

export const auctionAddress = process.env.NEXT_PUBLIC_AUCTION_ADDRESS;
export const reactiveAddress = process.env.NEXT_PUBLIC_REACTIVE_ADDRESS;

export function configuredAuction(): `0x${string}` | null {
  if (auctionAddress && isAddress(auctionAddress)) return auctionAddress;
  return null;
}

export function configuredReactive(): `0x${string}` | null {
  if (reactiveAddress && isAddress(reactiveAddress)) return reactiveAddress;
  return null;
}

export function localWallet() {
  const key = process.env.NEXT_PUBLIC_LOCAL_KEY;
  if (!key) return null;
  if (chain.id !== 31337) {
    throw new Error("NEXT_PUBLIC_LOCAL_KEY is refused unless NEXT_PUBLIC_CHAIN_ID is 31337");
  }
  const account = privateKeyToAccount(key as `0x${string}`);
  return createWalletClient({ account, chain, transport });
}
