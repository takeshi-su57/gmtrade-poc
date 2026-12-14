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

## Results

Two full days, both passing all nine checks below, and both equal to the dollar to the volume GMX's own indexer reports (see [Reference volume](#reference-volume)).

| | 2026-12-11 (Fri) | 2026-12-13 (Sun) |
| --- | ---: | ---: |
| Report | [2026-12-11.json](reports/2026-12-11.json) | [2026-12-13.json](reports/2026-12-13.json) |
| Slot range | 479,993,030–480,395,572 | 480,798,650–481,201,026 |
| Store events decoded (0 failures) | 229,185 (21 types) | 46,673 (18 types) |
| Trades (`TradeEvent`, all 1,232 bytes) | 23,932 | 4,902 |
| Increases / decreases / full closes | 13,094 / 10,838 / 4,355 | 2,656 / 2,246 / 896 |
| Liquidations / stop losses | 993 / 847 | 80 / 74 |
| Traders / positions / markets | 2,818 / 5,647 / 70 | 539 / 633 / 51 |
| **Volume (our on-chain fetch)** | **$129,896,439** | **$6,890,226** |
| **Volume (GMX indexer = DefiLlama)** | **$129,896,439** | **$6,890,226** |
| Fetch time (free SQD portal) | 2 h 12 min (1,568 requests, 999 × HTTP 529) | 1 h 45 min (1,219 requests, 802 × HTTP 529) |
| Raw day (`raw.ndjson`) | 198.2 MiB | 41.1 MiB |
| Stored (be's `raw.ndjson.pack`) | 14.0 MiB | 3.0 MiB |

Boundaries are proven with block headers on both days. Other independent checks:

- No trade-id gaps in any market, so no trade inside the day is missing.
- Decrease volume from `TradeEvent` equals the `PositionDecreased` reports to the dollar.
- `getProgramAccounts` finds exactly one store account (`CTDLvGGX…`), so no trades live in another store.
- Four 2026-12-13 transactions sampled across the day, fetched from public Solana RPC: slot and event bytes match SQD exactly. (Newer Solana transactions are version 1: RPC needs `maxSupportedTransactionVersion: 1`.)

### Reference volume

DefiLlama's GMTrade volume adapter ([dexs/gmx-sol.ts](https://github.com/DefiLlama/dimension-adapters/blob/master/dexs/gmx-sol.ts)) reads `volumeRecordDailies.tradeVolume` (1e20 USD) from GMX's Squid indexer at `https://gmx-solana-sqd.squids.live/gmx-solana-base:prod/api/graphql`. That indexer is free to query, so it is the reference for any day.

Volume swings hard by day. From 2026-11-01 to 2026-12-13 it ran from $4.7M to $2.12B. Weekends are small (2026-12-12 $5.6M, 2026-12-13 $6.9M), which fits stock, forex and commodity markets being closed. The 2026-12-13 day was a Sunday, not a sign of missing data.

### Size: where the bytes go (2026-12-11)

SQD can filter event CPIs only by their shared 8-byte tag, so every store event comes down, not only trades. Trade data (`TradeEvent` + `OrderRemoved`) is 32% of the payload:

| Event | Count | Payload |
| --- | ---: | ---: |
| MarketStateUpdated | 53,674 | 35.4 MiB (34%) |
| TradeEvent | 23,932 | 28.5 MiB (28%) |
| GtUpdated | 50,813 | 8.7 MiB (8%) |
| OrderUpdated | 25,387 | 8.1 MiB (8%) |
| MarketFeesUpdated | 25,374 | 7.0 MiB (7%) |
| PositionIncreased / Decreased | 23,932 | 10.7 MiB (10%) |
| OrderRemoved | 25,300 | 4.4 MiB (4%) |

### Compared with Jupiter Perps

Jupiter figures come from days our system stored (`be/.cache/jupiter-perps/days`), fetched by the fleet with the same SQD portal. Jupiter volume was recomputed from the stored packs with this repo's decoder; its trade counts equal the stored day manifests (14,819 and 24,099).

| | GMTrade 12-11 (Fri) | GMTrade 12-13 (Sun) | Jupiter 11-20 (Fri, busiest stored) | Jupiter 11-27 (Fri) | Jupiter 11-20…12-01 (12 days) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Trades | 23,932 | 4,902 | 24,099 | 14,819 | 9,139–24,099 |
| Volume | $129.9M | $6.9M | $860.9M | $171.1M | |
| Average trade | $5,428 | $1,406 | $35,722 | $11,543 | |
| Raw day | 198.2 MiB | 41.1 MiB | 48.7 MiB | 32.4 MiB | 20.7–48.7 MiB |
| Stored pack | 14.0 MiB | 3.0 MiB | 10.0 MiB | 6.2 MiB | 4.4–10.0 MiB |
| Fetch time | 2 h 12 min | 1 h 45 min | 1 h 42 min | 1 h 4 min | 57–102 min |

Raw sizes are uncompressed NDJSON. A GMTrade raw day is about 4× a Jupiter day for the same trade count, because GMTrade emits many more and larger events. It packs better (14×, against Jupiter's 5×), so stored size is about 1.4× Jupiter's. Fetch time is dominated by the portal's 529 throttling and grows with bytes.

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
