# Clearance

## A prediction market for cross-chain callback speed

**Live app:** [clearance-liard.vercel.app](https://clearance-liard.vercel.app) — connect a wallet on Base Sepolia to participate.

Clearance turns the time taken by a real cross-chain callback into a live, verifiable game. One market runs continuously: in each five-second round, players stake ETH on whether the next callback will be **slower (Up)** or **faster (Down)** than the previous measured loop. Players choose a payout multiplier of 1x, 2x, 3x, or 16x.

The result is measured by the contracts, not estimated by the browser or a server. A transaction starts the loop on Base Sepolia, a reactive contract sees it on Lasna, and a callback returns to Base Sepolia. The callback subtracts the Base millisecond timestamp recorded at the start from the Base millisecond timestamp at the end.

## Verified on-chain measurement

<!-- measurement:start -->
**Measured callback loop: 1,600 ms.**

- **Origin:** Base Sepolia block 67670399, timestamp `1796455948600`; [transaction](https://sepolia.basescan.org/tx/0xb7c266770db13b17b2dafd4cc7770bdce9a19424cec56964092b095a3edc8e93).
- **Reactive response:** Lasna transaction `0x0bca9c4e95f99392df2bfcbdbd869d3fe09c2eaba3f32415d8d6a73fa37eed1a`.
- **Callback:** Base Sepolia block 67670407, timestamp `1796455950200`; [transaction](https://sepolia.basescan.org/tx/0x360dd38a0d8fc47a31c12c7c329b010a995d71f068117fa8f52deeb5ad99d27b).
- **Direction:** First print or flat; stake returned.

Clearance emits the origin event on Base Sepolia; the live Chainlink feed is not used. Both timestamps come from Base's `BaseTime.timestampMs()` clock.
The Base block timestamps confirm a 1600 ms difference.
<!-- measurement:end -->

On the auction, a **0.0005 ETH Up bet at 2x won**. The resulting **0.001 ETH** credit was withdrawn in [this transaction](https://sepolia.basescan.org/tx/0x08a15ff3e493ee4eab44cd95b37024f4bb4a03f979e7aa5f46b214ab1d37b342) at a total fee of about 0.00000024531 ETH.

## How a round works

1. **Bet for five seconds.** Choose Up or Down, enter a stake, and select a multiplier.
2. **Close the window.** Anyone can call `closeWindow` after the countdown. It emits the origin event even if the round has no bets, so the latency feed keeps producing measurements.
3. **Trigger the cross-chain reaction.** The Clearance reactive contract on Lasna watches for that event from the deployed auction and requests a callback to Base Sepolia.
4. **Measure and settle on Base.** The callback reads `BaseTime.timestampMs()` again. The difference between the two Base timestamps is the measured latency and the round's print.
5. **Pay the result.** A higher latency is Up; a lower one is Down. The matching side wins and receives stake times its multiplier. The house reserves the profit portion when a bet is placed; losing stakes go to the house. The first print and a flat print return stakes because there is no comparison to win.
6. **Withdraw and continue.** Player credits are withdrawn by the player. After a two-second result pause, the frontend advances to the next five-second round.

The measured interval includes the origin transaction, Lasna event processing, callback request, and Base callback inclusion. Both timestamps come from Base's millisecond clock, so no clock synchronization between chains is needed.

## What the app shows

The **Loop time** chart shows measured callback times and bet outcomes. The round panel shows the countdown or result; controls let players choose Up or Down, stake, and multiplier. The house balance, leaderboard, and the connected player's recent bets are shown alongside the chart.

## Current testnet deployment

| Contract | Network | Address |
| --- | --- | --- |
| ClearanceAuction | Base Sepolia (84532) | [`0xd11909a2b46ddf3c87326938af06cd8ff05b68da`](https://sepolia.basescan.org/address/0xd11909a2b46ddf3c87326938af06cd8ff05b68da) |
| BondVault | Base Sepolia (84532) | `0x994079CD35d38EC9170bd66657a8a14d1e22B196` |
| ClearanceReactive | Lasna (5318007) | `0xa26c04032610c60f7c571dc094d4e6c2a8e1bb16` |
| Callback proxy | Base Sepolia | `0x476F44b11F5C942c58f4c8E3d0300E5710743585` |

These are testnet contracts. The auction emits the Chainlink-shaped `AnswerUpdated(int256,uint256,uint256)` event; it does not subscribe to or read the ETH/USD feed. Its `updatedAt` field contains Base's millisecond timestamp, not a Unix-seconds feed value.

The previous deployment is immutable and does not include the deposit and session-key methods below. The local production defaults point to this new pair. The new auction is armed and callback funding succeeded. Its current house seed is 0.01 ETH. At the default 0.001 ETH stake and 2x multiplier, that backs ten wins before a top-up; larger stakes or multipliers require more house funds.

## Deposits and quick betting

The updated auction accepts player deposits as withdrawable betting credit. A player can deposit and authorize a session key in one wallet transaction. That key is limited on-chain by a maximum stake per bet, a cumulative stake budget, and a 24-hour expiry. It can place bets from the player's deposited credit but cannot withdraw it. The player can revoke it with their wallet at any time.

The browser creates the session key and keeps its private key in memory for the current tab; it is not sent to the server or saved to browser storage. Reloading the page loses that signing key. The public session address is saved so the wallet can revoke the on-chain authorization; otherwise it expires after 24 hours. Never use a funded wallet key as a session key.

Each quick bet is an EIP-712 signed intent sent to the server-side relay. The relay verifies the signature and the on-chain session limits, then submits the transaction and pays its gas. Players still approve the initial deposit/session authorization, later deposits, revocation, and withdrawals. Direct wallet-signed bets remain available without a quick-bet session.

The live app requires a funded, dedicated relayer key; it does not require a separate keeper. While the app is open, it asks the relayer to close elapsed windows and advance settled rounds. If nobody is using the app, no new rounds are produced; progression resumes when someone returns. A continuously running loop would require a separate always-on worker. Do not use the deployer key as the relayer.

For Vercel, add these server-side environment variables (without the `NEXT_PUBLIC_` prefix):

```dotenv
CLEARANCE_CHAIN_ID=84532
CLEARANCE_RPC_URL=https://sepolia.base.org
CLEARANCE_AUCTION_ADDRESS=0xd11909a2b46ddf3c87326938af06cd8ff05b68da
CLEARANCE_RELAYER_PRIVATE_KEY=<dedicated low-balance relayer key>
```

On Base Sepolia, the app and relay try the configured RPC first and fall back to PublicNode if it times out. Public RPC endpoints can still be rate-limited.

`CLEARANCE_RELAYER_PRIVATE_KEY` is a server secret and must be added as a Secret Environment Variable in Vercel's project settings. Fund its address with Base Sepolia ETH for bet and round-progression transactions. Never put it in `.env.production`, a `NEXT_PUBLIC_` variable, or source control. The local `web/.env.production` file is ignored by Git; configure the public deployment settings directly in Vercel. Keep `NEXT_PUBLIC_LOCAL_KEY` empty on Vercel. Local Anvil automation continues to use the Anvil-only local key.

### Relayer key and gas funding

`CLEARANCE_RELAYER_PRIVATE_KEY` is the private key for a dedicated server wallet (an EOA). The `/api/relay/bet` and `/api/relay/progress` endpoints use it to sign and submit `postBondFor`, `closeWindow`, and `advance` transactions. The session key in a player's browser signs bet intents; it is not the relayer and does not pay gas. The relayer key must never be the deployer/owner key.

For the current Base Sepolia deployment:

1. Create a separate wallet and add its private key to Vercel as the Secret environment variable `CLEARANCE_RELAYER_PRIVATE_KEY` for Production. For local Anvil only, use an Anvil test key in `web/.env.local`.
2. Send **Base Sepolia native ETH** to that wallet's address. A Base Sepolia faucet can provide test ETH. This is gas money held by the relayer wallet; it is not a deposit into the auction.
3. Start with **0.01 Base Sepolia ETH** for low-volume testing, then check the wallet balance and top it up if needed. There is no fixed transaction count per amount: gas prices and the number of bets/round transitions determine usage.

This is separate from the auction's 0.01 ETH house seed: house funds pay player winnings and cannot pay the relayer's gas. Do not send Lasna lREACT, WETH, or user deposits to the relayer for this purpose. If the configured chain changes, fund the relayer with that chain's native gas token instead.

## Run the frontend

For local Anvil testing, start a local node in one terminal, then deploy the local contracts in another:

```powershell
anvil --port 8545
```

```powershell
.\script\local.ps1
```

To keep an existing Anvil node on port 8545 untouched, run a separate node on port 8546 and use:

```powershell
.\script\local.ps1 -RpcUrl http://127.0.0.1:8546
```

Copy the printed auction and reactive addresses into `web/.env.local`. Set the frontend and server relay to the same local chain and auction:

```dotenv
NEXT_PUBLIC_CHAIN_ID=31337
NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8545
NEXT_PUBLIC_AUCTION_ADDRESS=<local auction address>
NEXT_PUBLIC_REACTIVE_ADDRESS=<local reactive address>
NEXT_PUBLIC_LOCAL_KEY=<Anvil account 0 private key>
CLEARANCE_CHAIN_ID=31337
CLEARANCE_RPC_URL=http://127.0.0.1:8545
CLEARANCE_AUCTION_ADDRESS=<same local auction address>
CLEARANCE_RELAYER_PRIVATE_KEY=<Anvil account 1 private key>
```

If you use port 8546, replace `8545` with `8546` in both RPC URL values above.

Then run:

```powershell
cd web
if (-not (Test-Path .env.local)) { Copy-Item .env.example .env.local }
# Edit .env.local with the local addresses and keys shown above.
npm install
npm run dev
```

The app is served at `http://localhost:3000`. Connect MetaMask to the Anvil chain to test deposits and session authorization. `NEXT_PUBLIC_LOCAL_KEY` is only for Anvil and is rejected unless the configured chain ID is `31337`; the relayer key must also be an Anvil test key locally. Anvil state is lost when the node stops unless you configure state persistence.

## Deploy to Vercel

Import the repository into Vercel and set **Root Directory** to `web`. Keep the detected Next.js framework settings: `npm install` for install, `npm run build` for build, and the default `.next` output.

The local public defaults are in the ignored `web/.env.production` file. In Vercel Project Settings, configure these public variables and server variables for **Production**. Mark the relayer key as a Secret:

```dotenv
NEXT_PUBLIC_CHAIN_ID=84532
NEXT_PUBLIC_RPC_URL=https://sepolia.base.org
NEXT_PUBLIC_AUCTION_ADDRESS=0xd11909a2b46ddf3c87326938af06cd8ff05b68da
NEXT_PUBLIC_REACTIVE_ADDRESS=0xa26c04032610c60f7c571dc094d4e6c2a8e1bb16
NEXT_PUBLIC_LASNA_RPC=https://lasna-rpc.rnk.dev/
CLEARANCE_CHAIN_ID=84532
CLEARANCE_RPC_URL=https://sepolia.base.org
CLEARANCE_AUCTION_ADDRESS=0xd11909a2b46ddf3c87326938af06cd8ff05b68da
CLEARANCE_RELAYER_PRIVATE_KEY=<dedicated low-balance relayer key>
```

Vercel applies project environment changes to new deployments. The relayer key is separate from the deployer key and pays gas for quick bets and on-demand round progression. No Cron Job or `CLEARANCE_KEEPER_PRIVATE_KEY` is needed for this mode.

## Test, deploy, and measure

Run the 26 Foundry tests:

```powershell
$env:Path = "$env:USERPROFILE\.foundry\bin;" + $env:Path
forge test
```

The tests cover callback and reactive authorization, valid and ignored logs, winning and losing bets, deposits, bounded and revoked session keys, house reserves, refunds, and round timing.

To deploy, put `DEPLOYER_PRIVATE_KEY` in the root `.env` file. The same wallet needs Base Sepolia ETH and Lasna lREACT. Never commit `.env`. For a low-cost testnet deployment, use:

```powershell
$env:REACTIVE_FUND_WEI = "50000000000000000"
$env:AUCTION_RESERVE_WEI = "0"
$env:CALLBACK_DEPOSIT_WEI = "500000000000000"
.\script\deploy.ps1
.\script\measure.ps1
```

The measurement script closes an elapsed empty round when needed, then posts one minimum 0.0005 ETH Up bet at 2x. It funds the house with 0.0005 ETH if needed, waits for the callback, and writes the measured latency and origin, reaction, and callback transaction hashes into the marked section above.

An Anvil run uses a stub for Base's `BaseTime` clock and simulates the callback path. It is useful for local testing, but it is not a live cross-chain measurement.
