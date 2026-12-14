#!/usr/bin/env node
// Compare every reports/<day>.json volume with GMX's own Squid indexer, the source
// DefiLlama's GMTrade adapter (dexs/gmx-sol.ts) reads.
//
//   node scripts/compare-indexer.mjs
//
// Writes reports/indexer-check.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEXER = 'https://gmx-solana-sqd.squids.live/gmx-solana-base:prod/api/graphql';
const USD = 10n ** 20n;

async function indexerVolume(day) {
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString();
  const query = `{ volumeRecordDailies(where: {timestamp_gte: "${day}T00:00:00.000Z", timestamp_lt: "${next}"}) { timestamp tradeVolume } }`;
  const res = await fetch(INDEXER, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  if (!res.ok) throw new Error(`indexer HTTP ${res.status}`);
  const rows = (await res.json()).data.volumeRecordDailies;
  const raw = rows.reduce((a, r) => a + BigInt(r.tradeVolume), 0n);
  return { rows: rows.length, raw, volumeUsd: Number(raw / USD) };
}

const days = fs
  .readdirSync(path.join(ROOT, 'reports'))
  .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
  .map((f) => f.slice(0, 10))
  .sort();
const out = [];
for (const day of days) {
  const report = JSON.parse(fs.readFileSync(path.join(ROOT, 'reports', `${day}.json`)));
  const ref = await indexerVolume(day);
  const ours = report.volumeUsd.total;
  const oursRaw = BigInt(report.volumeUsd.totalRaw);
  out.push({
    day,
    trades: report.trades.count,
    ourVolumeUsd: ours,
    indexerVolumeUsd: ref.volumeUsd,
    // Exact: both are sums of 1e20-scaled size deltas.
    differenceRaw: (oursRaw - ref.raw).toString(),
    exactMatch: oursRaw === ref.raw,
    allChecksPass: Object.values(report.checks).every(Boolean),
  });
}
fs.writeFileSync(
  path.join(ROOT, 'reports', 'indexer-check.json'),
  JSON.stringify({ indexer: INDEXER, checkedAt: new Date().toISOString(), days: out }, null, 1) + '\n',
);
console.table(out);
