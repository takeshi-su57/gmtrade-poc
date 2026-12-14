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

Four full days, from the launch program to today's, all pass the nine checks below. Each equals the volume GMX's own indexer reports exactly, in raw 1e20 units, not just to the dollar (`scripts/compare-indexer.mjs`, [indexer-check.json](reports/indexer-check.json); see [Reference volume](#reference-volume)).

| | 2025-02-16 (Sun) | 2025-03-14 (Fri) | 2026-12-11 (Fri) | 2026-12-13 (Sun) |
| --- | ---: | ---: | ---: | ---: |
| Why this day | launch program, before the first upgrade | biggest day ever, after the 03-08 upgrade | recent weekday over $100M | recent weekend |
| Report | [json](reports/2025-02-16.json) | [json](reports/2025-03-14.json) | [json](reports/2026-12-11.json) | [json](reports/2026-12-13.json) |
| Slots in the day | 217,790 | 217,071 | 402,543 | 402,377 |
| Store events decoded (0 failures) | 1,012 (11 types) | 210,461 (17 types) | 229,185 (21 types) | 46,673 (18 types) |
| Trades (`TradeEvent`, all 1,232 bytes) | 98 | 24,252 | 23,932 | 4,902 |
| Increases / decreases / full closes | 54 / 44 / 38 | 12,049 / 12,203 / 9,576 | 13,094 / 10,838 / 4,355 | 2,656 / 2,246 / 896 |
| Liquidations / stop losses | 3 / 3 | 56 / 75 | 993 / 847 | 80 / 74 |
| Traders / positions / markets | 30 / 48 / 11 | 436 / 890 / 15 | 2,818 / 5,647 / 70 | 539 / 633 / 51 |
| **Volume (our on-chain fetch)** | **$774,627** | **$1,810,025,659** | **$129,896,439** | **$6,890,226** |
| **Volume (GMX indexer = DefiLlama)** | **exact match** | **exact match** | **exact match** | **exact match** |
| Fetch time (free SQD portal) | 1 h 13 min (952 requests, 554 × 529) | 1 h 20 min, two runs (951 requests, 600 × 529)¹ | 2 h 12 min (1,568 requests, 999 × 529) | 1 h 45 min (1,219 requests, 802 × 529) |
| Raw day (`raw.ndjson`) | 1.7 MiB | 186.0 MiB | 198.2 MiB | 41.1 MiB |
| Stored (be's `raw.ndjson.pack`) | 0.3 MiB | 11.7 MiB | 14.0 MiB | 3.0 MiB |

¹ The first run was cut off at 65% and resumed; its request count is reconstructed from the run log. Fetch figures now accumulate across resumed runs in `state.json`.

2025 days have about 217k slots, 2026 days about 402k: Solana's slot time fell from about 400 ms to about 215 ms. The 2025-03-14 day is mostly large trades from few traders (about $75k a trade, 436 traders), the launch spike.

Boundaries are proven with block headers on every day. Other independent checks:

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

## Layout history: one layout since launch

Unlike Jupiter Perps (five layouts since 2024), GMTrade's event wire format has not changed since the program was deployed. The pinned IDL decodes every era, so no slot-keyed layout table is needed.

**Program upgrades.** `idl/program-upgrades.json` lists all 21 transactions on the program data account, grouped, with each loader instruction checked through RPC. That is one deploy and 10 upgrades (the rest are `extendProgram` and `setAuthority` steps):

| Upgrade (UTC) | Slot | Nearest upstream tag (by date, inferred) |
| --- | ---: | --- |
| 2025-02-11 16:20 deploy | 319,978,876 | before v0.3.0 |
| 2025-02-22 15:33 | 322,370,286 | v0.3.0 |
| 2025-03-08 14:11 | 325,410,751 | v0.4.0 |
| 2025-06-22 08:30 | 348,426,035 | v0.6.0 |
| 2025-08-05 07:58 | 357,991,320 | v0.7.0 |
| 2025-08-14 14:13 | 360,014,407 | v0.7.1 |
| 2025-10-20 12:54 | 374,621,553 | v0.8.0 |
| 2026-02-11 10:13 | 399,522,040 | v0.9.0 |
| 2026-03-19 08:27 | 407,413,146 | v0.9.1 |
| 2026-08-12 07:34 | 438,769,784 | v0.10.0 |
| 2026-10-21 08:08 | 459,556,802 | v0.11.0 (main before the tag) |

**Upstream IDLs.** Store IDLs at every tag from v0.5.0 on, the 2025-03-03 IDL in [gmx-solana-programs](https://github.com/gmsol-labs/gmx-solana-programs), and current main were compared event by event, expanded to primitive types. Each version only adds events (`GlvPricing`, `GtBuyback`, `OrderUpdated`, builder-fee events, …); no existing event changes its bytes. The one edit, in main after v0.11.0, renames reserved bytes inside `EventPositionState` (order ids and flags out of 128 reserved bytes); the size is unchanged and older data has zeros there.

**Samples around every upgrade.** `scripts/sample-upgrades.mjs` decodes 15,000 slots on each side of every upgrade with the pinned IDL ([report](reports/upgrade-samples.json)): 21 windows, about 79,000 events, 0 failures. Early windows are thin (1–14 trades), so full days below prove the early program.

**Full early days.** 2025-02-16 runs on the launch program (before the first upgrade); 2025-03-14 is GMTrade's biggest day ever ($1.81B), just after the 2025-03-08 upgrade.

## Running a day

```bash
node scripts/gmtrade-day.mjs 2026-12-13            # stream (resumes) + decode + report
node scripts/gmtrade-day.mjs 2026-12-13 --decode   # re-decode from data/ only
node scripts/compare-indexer.mjs                    # every report vs GMX's indexer, exact
node scripts/sample-upgrades.mjs 15000              # decode samples around every upgrade
```

The script:

1. Resolves the UTC day to a slot range with the SQD timestamp endpoint, then proves both boundaries with real block headers.
2. Streams every committed store-program event CPI in that range, appending to `data/<day>/raw.ndjson` with a checkpoint after each batch, so a restart resumes. The public portal throttles with HTTP 529, so it retries with backoff.
3. Decodes every event against the pinned IDL. Decoding is strict: a payload with bytes missing or left over is a failure.
4. Writes `data/<day>/trades.ndjson` (one row per `TradeEvent`) and `reports/<day>.json`.

`data/` is gitignored; reports are committed. The SQD client is shared in `scripts/sqd.mjs`.

## Checks

A day passes when all of these hold:

- `zeroDecodeFailures` and `noUnknownDiscriminators`: the pinned IDL describes every event that day.
- `boundariesProven`: the first and last slots are the day's real first and last blocks.
- `tradeSlotsMatchBlocks`, `tradeTimesInDay`, `singleStore`.
- `tradeIdsUniquePerMarket` and `noTradeIdGaps`: each market's trade ids form an unbroken run, so no trade is missing inside the day.
- `decreaseVolumeMatchesReports`: the decrease volume from `TradeEvent` before/after sizes equals the sum of `PositionDecreased.size_delta_usd`, an independent event.

Volume is the sum of |Δ `size_in_usd`| over trades, the GMX convention. DefiLlama's per-day derivatives volume is now behind its paid API, so it is not used as a reference.

## Open questions

- **Order kind.** `TradeEvent` has no order kind; the script joins `OrderRemoved` by order address in the same day. Liquidations and ADL show there as `Liquidation` / `AutoDeleveraging`.
- **Fees** are token amounts of the collateral token, not USD. Converting them needs the token's decimals and the trade's prices.
- **Market names.** Markets are reported by market-token address; names need the market accounts.
