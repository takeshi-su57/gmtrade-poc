# gmtrade-poc

Proof of concept: can we fetch complete, verified [GMTrade](https://gmtrade.xyz) trade history the way LuckyPlans fetches Jupiter Perps today (one UTC day at a time from the public SQD Portal, decoded strictly against a pinned IDL)?

GMTrade, formerly GMX-Solana, runs GMX V2 on Solana. Its store program is open source: [gmsol-labs/gmx-solana](https://github.com/gmsol-labs/gmx-solana).

This repo is standalone and has no dependencies beyond Node 20+. Nothing here touches `be` or `fe`.

## What is verified

| Fact | Value | Source |
| --- | --- | --- |
| Store program | `Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo` | upstream README and `scripts/setup_localnet.sh`; on-chain account is an executable upgradeable program |
| Program data account | `CSp2sB68THdrJP6N7Au4Y5u89VJ1E1ebaqZ2soHhQvav` | `getAccountInfo` on mainnet, 2026-12-14 (watch it for upgrades) |
| Main store account | `CTDLvGGXnoxvqLyTpGzdGLg9pD6JexKxKXSV8tqqo8bN` | upstream `crates/sdk/src/builders/store_program.rs` |
| IDL | `idl/gmsol_store-54beec27.json`, gmsol_store 0.12.0, sha256 `345c5b66…` | upstream `crates/programs/idls/gmsol_store.json` at commit `54beec27` (2026-12-12) |
| Event transport | Anchor event CPI: inner instruction to the store program, data = `e445a52e51cb9a1d` tag + 8-byte event discriminator + Borsh | upstream `programs/store/src/events/mod.rs`; same transport as Jupiter Perps |
| SQD instruction data | base58 | live SQD sample |
| USD unit | 1e20 (`MARKET_USD_UNIT`) | upstream `programs/store/src/constants/mod.rs` |
| `TradeEvent` flags | bit 0 long, bit 1 collateral is long token, bit 2 increase | upstream `crates/utils/src/order.rs` |
| `trade_id` | per-market counter (`Market::next_trade_id`) | upstream `programs/store/src/states/market` |
| `TradeEvent` payload | 1,232 bytes, fixed size | live SQD sample |

## Result: 2026-12-13 passed

The first full day, 2026-12-13 UTC ([report](reports/2026-12-13.json)), passed all nine checks below.

| | |
| --- | --- |
| Slot range | 480,798,650–481,201,026 (both boundaries proven with block headers) |
| Store events decoded | 46,673 across 18 event types, 0 failures, every `TradeEvent` exactly 1,232 bytes |
| Trades (`TradeEvent`) | 4,902: 2,656 increases, 2,246 decreases (896 full closes) |
| Order kinds | 2,476 market increase, 2,011 market decrease, 180 limit increase, 81 limit decrease, 74 stop loss, 80 liquidation |
| Traders / positions / markets | 539 / 633 / 51 |
| Volume | $6.89M ($4.35M increase, $2.55M decrease) |
| Stream | 1 h 45 min on the free portal, 1,219 requests, 802 HTTP 529 retries, 41 MiB raw |

Independent checks:

- No trade-id gaps in any of the 51 markets, so no trade inside the day is missing.
- Decrease volume from `TradeEvent` equals the `PositionDecreased` reports to the dollar.
- `getProgramAccounts` finds exactly one store account (`CTDLvGGX…`), so no trades live in another store.
- Four transactions sampled across the day, fetched from public Solana RPC: slot and event bytes match SQD exactly. (Newer Solana transactions are version 1: RPC needs `maxSupportedTransactionVersion: 1`.)

**Scale.** The volume agrees with CoinGecko (about $7.1M a day), not with news reports of hundreds of millions a day. The latest trade ids of the first 16 markets seen that day already add up to about 1.4M trades since launch in March 2025. Jupiter Perps had 688,772 trades and $9.72B in January 2026. Per day, GMTrade has about 4.5× fewer trades (4,902 vs about 22,200) and about 45× less volume ($6.9M vs about $314M), so its trades are much smaller.

## Running a day

```bash
node scripts/gmtrade-day.mjs 2026-12-13            # stream (resumes) + decode + report
node scripts/gmtrade-day.mjs 2026-12-13 --decode   # re-decode from data/ only
```

The script:

1. Resolves the UTC day to a slot range with the SQD timestamp endpoint, then proves both boundaries with real block headers.
2. Streams every committed store-program event CPI in that range, appending to `data/<day>/raw.ndjson` with a checkpoint after each batch, so a restart resumes. The public portal throttles with HTTP 529, so it retries with backoff.
3. Decodes every event against the pinned IDL. Decoding is strict: a payload with bytes missing or left over is a failure.
4. Writes `data/<day>/trades.ndjson` (one row per `TradeEvent`) and `reports/<day>.json`.

`data/` is gitignored; reports are committed.

## Checks

A day passes when all of these hold:

- `zeroDecodeFailures` and `noUnknownDiscriminators`: the pinned IDL describes every event that day.
- `boundariesProven`: the first and last slots are the day's real first and last blocks.
- `tradeSlotsMatchBlocks`, `tradeTimesInDay`, `singleStore`.
- `tradeIdsUniquePerMarket` and `noTradeIdGaps`: each market's trade ids form an unbroken run, so no trade is missing inside the day.
- `decreaseVolumeMatchesReports`: the decrease volume from `TradeEvent` before/after sizes equals the sum of `PositionDecreased.size_delta_usd`, an independent event.

Volume is the sum of |Δ `size_in_usd`| over trades, the GMX convention. DefiLlama's per-day derivatives volume is now behind its paid API, so it is not used as a reference.

## Open questions

- **Layout history.** The program launched in March 2025, and the IDL has changed since (`gmsol-store` 0.5 → 0.6 → … → 0.12). Old days may fail strict decoding. The fix is the slot-keyed layout table used for Jupiter, built from upstream git tags and the program's upgrade history.
- **Order kind.** `TradeEvent` has no order kind; the script joins `OrderRemoved` by order address in the same day. Liquidations and ADL show there as `Liquidation` / `AutoDeleveraging`.
- **Fees** are token amounts of the collateral token, not USD. Converting them needs the token's decimals and the trade's prices.
- **Market names.** Markets are reported by market-token address; names need the market accounts.
