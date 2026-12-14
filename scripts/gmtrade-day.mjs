#!/usr/bin/env node
// One UTC day of GMTrade (gmsol-store) events from the public SQD Portal.
//
//   node scripts/gmtrade-day.mjs 2026-12-13            stream (resumes) + decode + report
//   node scripts/gmtrade-day.mjs 2026-12-13 --decode   decode + report from data/ only
//
// Output: data/<day>/raw.ndjson (gitignored), data/<day>/trades.ndjson,
//         reports/<day>.json (committed).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IdlDecoder, base58Decode, EVENT_IX_TAG } from './idl-decoder.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROGRAM = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const STORE = 'CTDLvGGXnoxvqLyTpGzdGLg9pD6JexKxKXSV8tqqo8bN';
const IDL_FILE = 'idl/gmsol_store-54beec27.json';
const PORTAL = 'https://portal.sqd.dev/datasets/solana-mainnet';
const RETRY = new Set([429, 502, 503, 504, 529]);
const USD = 10n ** 20n; // MARKET_USD_UNIT

const day = process.argv[2];
if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? '')) {
  console.error('usage: gmtrade-day.mjs YYYY-MM-DD [--decode]');
  process.exit(2);
}
const decodeOnly = process.argv.includes('--decode');
const dir = path.join(ROOT, 'data', day);
fs.mkdirSync(dir, { recursive: true });
const rawFile = path.join(dir, 'raw.ndjson');
const stateFile = path.join(dir, 'state.json');
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = { requests: 0, retries: {}, bytes: 0 };

async function request(url, init, attempts = 60) {
  for (let attempt = 0; ; attempt += 1) {
    let res;
    try {
      stats.requests += 1;
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(600_000) });
    } catch (error) {
      if (attempt + 1 >= attempts) throw error;
      stats.retries.network = (stats.retries.network ?? 0) + 1;
      await sleep(Math.min(60, 2 ** (attempt + 1)) * 1000);
      continue;
    }
    if (RETRY.has(res.status) && attempt + 1 < attempts) {
      stats.retries[`http${res.status}`] = (stats.retries[`http${res.status}`] ?? 0) + 1;
      const hint = Number(res.headers.get('retry-after'));
      const wait = Number.isFinite(hint) && hint > 0 ? Math.min(120, hint) : Math.min(60, 2 ** (attempt + 1));
      await res.body?.cancel();
      await sleep(wait * 1000 * (0.5 + Math.random() / 2));
      continue;
    }
    return res;
  }
}

async function blockAt(timestamp) {
  const res = await request(`${PORTAL}/timestamps/${timestamp}/block`);
  if (!res.ok) throw new Error(`timestamps ${timestamp}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()).block_number;
}

async function headers(fromBlock, toBlock) {
  const res = await request(`${PORTAL}/finalized-stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'solana',
      fromBlock,
      toBlock,
      includeAllBlocks: true,
      fields: { block: { number: true, timestamp: true } },
    }),
  });
  if (!res.ok) throw new Error(`headers: HTTP ${res.status} ${await res.text()}`);
  return (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l).header);
}

/** fromSlot = first block with timestamp >= 00:00, toSlot = last block before next 00:00. */
async function resolveDay() {
  const start = Date.parse(`${day}T00:00:00Z`) / 1000;
  const end = start + 86_400;
  const [a, b] = [await blockAt(start), await blockAt(end)];
  const range = { fromSlot: a, toSlot: b - 1, startTs: start, endTs: end };
  // Prove the boundaries with real block headers on both sides.
  const left = await headers(a - 50, a + 50);
  const right = await headers(b - 50, b + 50);
  const firstIn = left.find((h) => h.timestamp >= start);
  const lastBefore = [...left].reverse().find((h) => h.timestamp < start);
  const firstNext = right.find((h) => h.timestamp >= end);
  const lastIn = [...right].reverse().find((h) => h.timestamp < end);
  range.boundaries = {
    fromSlotIsFirst: firstIn?.number === a && (lastBefore ? lastBefore.number < a : null),
    toSlotIsLast: lastIn?.number === b - 1 && firstNext?.number === b,
    firstTimestamp: firstIn?.timestamp,
    lastTimestamp: lastIn?.timestamp,
  };
  return range;
}

function query(fromBlock, toBlock) {
  return {
    type: 'solana',
    fromBlock,
    toBlock,
    fields: {
      block: { number: true, timestamp: true, hash: true },
      transaction: { transactionIndex: true, signatures: true, err: true },
      instruction: {
        programId: true,
        accounts: true,
        data: true,
        transactionIndex: true,
        instructionAddress: true,
        isCommitted: true,
      },
    },
    instructions: [
      {
        programId: [PROGRAM],
        d8: [`0x${EVENT_IX_TAG.toString('hex')}`],
        isCommitted: true,
        transaction: true,
      },
    ],
  };
}

async function stream(range) {
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : {};
  let next = state.nextSlot ?? range.fromSlot;
  const started = Date.now();
  while (next <= range.toSlot) {
    const res = await request(`${PORTAL}/finalized-stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      body: JSON.stringify(query(next, range.toSlot)),
    });
    if (res.status === 204) break;
    if (!res.ok) throw new Error(`stream at ${next}: HTTP ${res.status} ${await res.text()}`);
    const text = await res.text();
    const lines = text.split('\n').filter(Boolean);
    if (!lines.length) throw new Error(`empty batch at ${next}`);
    const last = JSON.parse(lines.at(-1)).header.number;
    if (last < next) throw new Error(`batch went backwards at ${next}`);
    // Append the batch, then move the checkpoint: a crash replays at most one batch,
    // and the decoder drops duplicate blocks.
    fs.appendFileSync(rawFile, lines.join('\n') + '\n');
    stats.bytes += text.length;
    next = last + 1;
    fs.writeFileSync(stateFile, JSON.stringify({ ...range, nextSlot: next }));
    const pct = (100 * (next - range.fromSlot)) / (range.toSlot - range.fromSlot + 1);
    log(`slot ${last} ${pct.toFixed(1)}% ${(stats.bytes / 2 ** 20).toFixed(1)} MiB ${Math.round((Date.now() - started) / 1000)}s`, JSON.stringify(stats.retries));
  }
  return { seconds: Math.round((Date.now() - started) / 1000) };
}

const usd = (v) => Number(v * 1_000_000n / USD) / 1e6;
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

function decode(range) {
  const idl = JSON.parse(fs.readFileSync(path.join(ROOT, IDL_FILE)));
  const decoder = new IdlDecoder(idl);
  const seen = new Set();
  const report = {
    events: {},
    payloadLengths: {},
    failures: {},
    failureSamples: [],
    blocks: 0,
    duplicateBlocks: 0,
    outOfRange: 0,
    otherStore: 0,
    failedTxEvents: 0,
  };
  const trades = [];
  const orderKinds = new Map(); // order pubkey -> OrderKind from OrderRemoved
  const decreased = []; // PositionDecreased size_delta_usd, for the cross-check
  const increased = [];
  for (const line of fs.readFileSync(rawFile, 'utf8').split('\n')) {
    if (!line) continue;
    const block = JSON.parse(line);
    const slot = block.header.number;
    if (seen.has(slot)) {
      report.duplicateBlocks += 1;
      continue;
    }
    seen.add(slot);
    report.blocks += 1;
    if (slot < range.fromSlot || slot > range.toSlot) {
      report.outOfRange += 1;
      continue;
    }
    const txs = new Map((block.transactions ?? []).map((t) => [t.transactionIndex, t]));
    for (const ix of block.instructions ?? []) {
      if (ix.programId !== PROGRAM || ix.isCommitted !== true) continue;
      const tx = txs.get(ix.transactionIndex);
      if (tx?.err) report.failedTxEvents += 1;
      let ev;
      try {
        ev = decoder.decodeEvent(base58Decode(ix.data));
      } catch (error) {
        const key = error.event ?? 'unknown';
        report.failures[key] = (report.failures[key] ?? 0) + 1;
        if (report.failureSamples.length < 20)
          report.failureSamples.push({ slot, event: key, error: error.message, tx: tx?.signatures?.[0] });
        continue;
      }
      const name = ev.name ?? ev.kind;
      report.events[name] = (report.events[name] ?? 0) + 1;
      const lk = `${name}:${ev.length}`;
      report.payloadLengths[lk] = (report.payloadLengths[lk] ?? 0) + 1;
      if (ev.kind !== 'event') continue;
      const v = ev.value;
      const sig = tx?.signatures?.[0];
      if (name === 'OrderRemoved') orderKinds.set(v.order, typeof v.kind === 'string' ? v.kind : Object.keys(v.kind)[0]);
      if (name === 'PositionDecreased') decreased.push({ sig, sizeDeltaUsd: v.report.size_delta_usd });
      if (name === 'PositionIncreased') increased.push({ sig, report: v.report });
      if (name !== 'TradeEvent') continue;
      if (v.store !== STORE) report.otherStore += 1;
      const flags = Number(v.flags);
      const sizeDelta = v.after.size_in_usd - v.before.size_in_usd;
      trades.push({
        slot,
        ts: Number(v.ts),
        sig,
        tradeId: v.trade_id.toString(),
        user: v.user,
        position: v.position,
        order: v.order,
        market: v.market_token,
        isLong: (flags & 1) !== 0,
        isCollateralLong: (flags & 2) !== 0,
        isIncrease: (flags & 4) !== 0,
        sizeDeltaUsd: usd(sizeDelta < 0n ? -sizeDelta : sizeDelta),
        sizeAfterUsd: usd(v.after.size_in_usd),
        closed: v.after.size_in_usd === 0n,
        pnlUsd: usd(v.pnl.pnl),
        executionPrice: v.execution_price.toString(),
        priceImpactUsd: usd(v.price_impact_value),
        // Fees are token amounts (collateral token units), not USD.
        fees: v.fees,
        slotMatchesBlock: Number(v.slot) === slot,
      });
    }
  }
  for (const t of trades) t.orderKind = orderKinds.get(t.order) ?? null;
  return { report, trades, decreased, increased };
}

function summarise(range, { report, trades, decreased }) {
  const inc = trades.filter((t) => t.isIncrease);
  const dec = trades.filter((t) => !t.isIncrease);
  const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
  const byKind = {};
  for (const t of trades) byKind[t.orderKind ?? 'unmatched'] = (byKind[t.orderKind ?? 'unmatched'] ?? 0) + 1;
  const markets = {};
  for (const t of trades) markets[t.market] = (markets[t.market] ?? 0) + t.sizeDeltaUsd;
  // Cross-check: every decrease TradeEvent's |Δsize| should equal a PositionDecreased size_delta_usd.
  const decFromReports = sum(decreased, (d) => usd(d.sizeDeltaUsd));
  const timestamps = trades.map((t) => t.ts);
  // trade_id is a per-market counter (Market::next_trade_id), so a complete day has
  // no gaps inside each market's id range.
  const idsByMarket = new Map();
  for (const t of trades) {
    if (!idsByMarket.has(t.market)) idsByMarket.set(t.market, []);
    idsByMarket.get(t.market).push(BigInt(t.tradeId));
  }
  const tradeIdGaps = [];
  for (const [market, ids] of idsByMarket) {
    ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (let i = 1; i < ids.length; i += 1)
      if (ids[i] - ids[i - 1] > 1n)
        tradeIdGaps.push({ market, after: ids[i - 1].toString(), missing: (ids[i] - ids[i - 1] - 1n).toString() });
  }
  return {
    day,
    program: PROGRAM,
    store: STORE,
    idl: IDL_FILE,
    range,
    sqd: stats,
    decode: report,
    checks: {
      zeroDecodeFailures: Object.keys(report.failures).length === 0,
      noUnknownDiscriminators: !report.events['unknown-discriminator'],
      boundariesProven: range.boundaries?.fromSlotIsFirst === true && range.boundaries?.toSlotIsLast === true,
      tradeSlotsMatchBlocks: trades.every((t) => t.slotMatchesBlock),
      tradeTimesInDay: trades.every((t) => t.ts >= range.startTs && t.ts < range.endTs),
      singleStore: report.otherStore === 0,
      tradeIdsUniquePerMarket: new Set(trades.map((t) => `${t.market}:${t.tradeId}`)).size === trades.length,
      noTradeIdGaps: tradeIdGaps.length === 0,
      decreaseVolumeMatchesReports: Math.abs(sum(dec, (t) => t.sizeDeltaUsd) - decFromReports) < 1,
    },
    trades: {
      count: trades.length,
      increases: inc.length,
      decreases: dec.length,
      closes: dec.filter((t) => t.closed).length,
      longs: trades.filter((t) => t.isLong).length,
      shorts: trades.filter((t) => !t.isLong).length,
      byOrderKind: byKind,
      uniqueUsers: new Set(trades.map((t) => t.user)).size,
      uniquePositions: new Set(trades.map((t) => t.position)).size,
      markets: Object.keys(markets).length,
      tradeIdGaps: tradeIdGaps.slice(0, 50),
      firstTs: timestamps.length ? new Date(Math.min(...timestamps) * 1000).toISOString() : null,
      lastTs: timestamps.length ? new Date(Math.max(...timestamps) * 1000).toISOString() : null,
    },
    volumeUsd: {
      total: Math.round(sum(trades, (t) => t.sizeDeltaUsd)),
      increase: Math.round(sum(inc, (t) => t.sizeDeltaUsd)),
      decrease: Math.round(sum(dec, (t) => t.sizeDeltaUsd)),
      decreaseFromPositionDecreased: Math.round(decFromReports),
      realisedPnl: Math.round(sum(dec, (t) => t.pnlUsd)),
      topMarkets: Object.entries(markets)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([market, v]) => ({ market, volumeUsd: Math.round(v) })),
    },
  };
}

async function main() {
  let range;
  if (fs.existsSync(stateFile)) {
    const { nextSlot, ...saved } = JSON.parse(fs.readFileSync(stateFile));
    range = saved;
  } else if (decodeOnly) {
    throw new Error(`no ${stateFile}; stream the day first`);
  } else {
    range = await resolveDay();
    fs.writeFileSync(stateFile, JSON.stringify(range));
  }
  log('range', JSON.stringify(range));
  if (!decodeOnly) range.streamSeconds = (await stream(range)).seconds;
  const decoded = decode(range);
  fs.writeFileSync(
    path.join(dir, 'trades.ndjson'),
    decoded.trades.map((t) => JSON.stringify(t, big)).join('\n') + '\n',
  );
  const summary = summarise(range, decoded);
  fs.mkdirSync(path.join(ROOT, 'reports'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'reports', `${day}.json`), JSON.stringify(summary, big, 2) + '\n');
  console.log(JSON.stringify({ checks: summary.checks, trades: summary.trades.count, volumeUsd: summary.volumeUsd.total }, null, 2));
  if (!Object.values(summary.checks).every(Boolean)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
