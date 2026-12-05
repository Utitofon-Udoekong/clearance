# Clearance

## A prediction market for cross-chain callback speed

Clearance turns the time taken by a real cross-chain callback into a live, verifiable game. One market runs continuously: in each five-second round, players stake ETH on whether the next callback will be **slower (Up)** or **faster (Down)** than the previous measured loop. Players choose a payout multiplier of 1x, 2x, 3x, or 16x.

The result is measured by the contracts, not estimated by the browser or a server. A transaction starts the loop on Base Sepolia, a reactive contract sees it on Lasna, and a callback returns to Base Sepolia. The callback subtracts the Base millisecond timestamp recorded at the start from the Base millisecond timestamp at the end.

## Verified live run

<!-- measurement:start -->
**Measured callback loop: 1,400 ms.**

- **Origin:** Base Sepolia block 67532999, timestamp `1796428468600`; [transaction](https://sepolia.basescan.org/tx/0x5b7a1cd9e110d7159e2e431806fb56ce1c5885ae0ad4bea7eeaecb5b30570050).
- **Reactive response:** Lasna transaction `0x859d41c91bd4f99d611420988456b4c9748887e0754c867b3409e8c3ca974ee2`.
- **Callback:** Base Sepolia block 67533006, timestamp `1796428470000`; [transaction](https://sepolia.basescan.org/tx/0x1fd729af47d60ed03c687d708f8ab0271ea787a7c000444347cf551d402ef489).
- **Direction:** Up relative to the previous measured loop.

The origin transaction emits `AnswerUpdated` from Clearance and includes `BaseTime.timestampMs()`. The event resembles Chainlink's event shape, but it is emitted by the Clearance auction itself; the live Chainlink feed is not used as the origin.
<!-- measurement:end -->

The demo's **0.0005 ETH Up bet at 2x won**. The resulting **0.001 ETH** credit was withdrawn in [this transaction](https://sepolia.basescan.org/tx/0x08a15ff3e493ee4eab44cd95b37024f4bb4a03f979e7aa5f46b214ab1d37b342) at a total fee of about 0.00000024531 ETH.

## How a round works

1. **Bet for five seconds.** Choose Up or Down, enter a stake, and select a multiplier.
2. **Close the window.** Anyone can call `closeWindow` after the countdown. It emits the origin event even if the round has no bets, so the latency feed keeps producing measurements.
3. **Trigger the cross-chain reaction.** The Clearance reactive contract on Lasna watches for that event from the deployed auction and requests a callback to Base Sepolia.
4. **Measure and settle on Base.** The callback reads `BaseTime.timestampMs()` again. The difference between the two Base timestamps is the measured latency and the round's print.
5. **Pay the result.** A higher latency is Up; a lower one is Down. The matching side wins and receives stake times its multiplier. The house reserves the profit portion when a bet is placed; losing stakes go to the house. The first print and a flat print return stakes because there is no comparison to win.
6. **Withdraw and continue.** Player credits are withdrawn by the player. After a two-second result pause, the frontend advances to the next five-second round.

The measured interval includes the origin transaction, Lasna event processing, callback request, and Base callback inclusion. Both timestamps come from Base's millisecond clock, so no clock synchronization between chains is needed.

## What the app shows

The **Loop time** chart shows measured callback times and bet outcomes. The round panel shows the countdown or result; controls let a connected wallet choose Up or Down, stake, and multiplier. The house balance, leaderboard, and the connected player's recent bets are shown alongside the chart. Connect an injected wallet on Base Sepolia to place a bet or withdraw a credit.

## Current testnet deployment

| Contract | Network | Address |
| --- | --- | --- |
| ClearanceAuction | Base Sepolia (84532) | [`0xB4db41F5CB384a4622f6391ABb8D09Ce3BD12839`](https://sepolia.basescan.org/address/0xB4db41F5CB384a4622f6391ABb8D09Ce3BD12839) |
| BondVault | Base Sepolia (84532) | [`0x5BaF16C6bCB85e6835D5F8119Cf9EF9384132c97`](https://sepolia.basescan.org/address/0x5BaF16C6bCB85e6835D5F8119Cf9EF9384132c97) |
| ClearanceReactive | Lasna (5318007) | `0x8760d027ada1221204b9919B2AaecE0F53484D47` |
| Callback proxy | Base Sepolia | `0x476F44b11F5C942c58f4c8E3d0300E5710743585` |

These are testnet contracts. The auction emits the Chainlink-shaped `AnswerUpdated(int256,uint256,uint256)` event; it does not subscribe to or read the ETH/USD feed. Its `updatedAt` field contains Base's millisecond timestamp, not a Unix-seconds feed value.

## Run the frontend

From the repository root:

```powershell
cd web
copy .env.example .env.local
```

Set the deployed addresses in `web/.env.local`:

```dotenv
NEXT_PUBLIC_CHAIN_ID=84532
NEXT_PUBLIC_RPC_URL=https://sepolia.base.org
NEXT_PUBLIC_AUCTION_ADDRESS=0xB4db41F5CB384a4622f6391ABb8D09Ce3BD12839
NEXT_PUBLIC_REACTIVE_ADDRESS=0x8760d027ada1221204b9919B2AaecE0F53484D47
NEXT_PUBLIC_LASNA_RPC=https://lasna-rpc.rnk.dev/
NEXT_PUBLIC_LOCAL_KEY=
```

Then run:

```powershell
npm install
npm run dev
```

The app is served at `http://localhost:3000`. `NEXT_PUBLIC_LOCAL_KEY` is only for Anvil and is rejected unless the configured chain ID is `31337`.

## Deploy to Vercel

Import the repository into Vercel and set **Root Directory** to `web`. Keep the detected Next.js framework settings: `npm install` for install, `npm run build` for build, and the default `.next` output.

Add these environment variables for the Vercel environments you plan to deploy:

```dotenv
NEXT_PUBLIC_CHAIN_ID=84532
NEXT_PUBLIC_RPC_URL=https://sepolia.base.org
NEXT_PUBLIC_AUCTION_ADDRESS=0xB4db41F5CB384a4622f6391ABb8D09Ce3BD12839
NEXT_PUBLIC_REACTIVE_ADDRESS=0x8760d027ada1221204b9919B2AaecE0F53484D47
NEXT_PUBLIC_LASNA_RPC=https://lasna-rpc.rnk.dev/
NEXT_PUBLIC_LOCAL_KEY=
```

These settings point the demo at the Base Sepolia testnet deployment. Do not add a deployer private key to Vercel; the frontend uses a connected wallet for transactions.

## Test, deploy, and measure

Run the 20 Foundry tests:

```powershell
$env:Path = "$env:USERPROFILE\.foundry\bin;" + $env:Path
forge test
```

The tests cover callback and reactive authorization, valid and ignored logs, winning and losing bets, house reserves, refunds, and round timing.

To deploy, put `DEPLOYER_PRIVATE_KEY` in the root `.env` file. The same wallet needs Base Sepolia ETH and Lasna lREACT. Never commit `.env`. For a minimal test deployment, the following amounts were used:

```powershell
$env:REACTIVE_FUND_WEI = "50000000000000000"
$env:AUCTION_RESERVE_WEI = "0"
$env:CALLBACK_DEPOSIT_WEI = "500000000000000"
.\script\deploy.ps1
.\script\measure.ps1
```

The measurement script closes an elapsed empty round when needed, then posts one minimum 0.0005 ETH Up bet at 2x. It funds the house with 0.0005 ETH if needed, waits for the callback, and writes the measured latency and origin, reaction, and callback transaction hashes into the marked section above.

An Anvil run uses a stub for Base's `BaseTime` clock and simulates the callback path. It is useful for local testing, but it is not a live cross-chain measurement.
