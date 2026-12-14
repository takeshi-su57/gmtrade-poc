#!/usr/bin/env node
// Decode SQD samples on both sides of every GMTrade program upgrade with the pinned
// IDL, to find which upgrades (if any) changed an event's wire layout.
//
//   node scripts/sample-upgrades.mjs [windowSlots=15000]
//
// Raw samples are kept in data/samples/ (resumable); the result goes to
// reports/upgrade-samples.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IdlDecoder, base58Decode } from './idl-decoder.mjs';
import { PROGRAM, log, stats, streamRange } from './sqd.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IDL_FILE = 'idl/gmsol_store-54beec27.json';
const window = Number(process.argv[2] ?? 15000);
const { upgrades } = JSON.parse(fs.readFileSync(path.join(ROOT, 'idl/program-upgrades.json')));
const decoder = new IdlDecoder(JSON.parse(fs.readFileSync(path.join(ROOT, IDL_FILE))));
const dir = path.join(ROOT, 'data', 'samples');
fs.mkdirSync(dir, { recursive: true });

async function fetchWindow(name, fromSlot, toSlot) {
  const file = path.join(dir, `${name}.ndjson`);
  const done = `${file}.done`;
  if (fs.existsSync(done)) return file;
  fs.rmSync(file, { force: true });
  await streamRange(fromSlot, toSlot, (lines) => fs.appendFileSync(file, lines.join('\n') + '\n'));
  if (!fs.existsSync(file)) fs.writeFileSync(file, '');
  fs.writeFileSync(done, JSON.stringify({ fromSlot, toSlot }));
  return file;
}

function decodeWindow(file) {
  const out = { blocks: 0, events: {}, lengths: {}, failures: {}, failureSamples: [] };
  const seen = new Set();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    const block = JSON.parse(line);
    if (seen.has(block.header.number)) continue;
    seen.add(block.header.number);
    out.blocks += 1;
    const txs = new Map((block.transactions ?? []).map((t) => [t.transactionIndex, t]));
    for (const ix of block.instructions ?? []) {
      if (ix.programId !== PROGRAM || ix.isCommitted !== true) continue;
      const data = base58Decode(ix.data);
      let name;
      try {
        const ev = decoder.decodeEvent(data);
        name = ev.name ?? `${ev.kind}${ev.disc ? `:${ev.disc}` : ''}`;
        out.events[name] = (out.events[name] ?? 0) + 1;
      } catch (error) {
        name = error.event ?? 'unknown';
        out.failures[name] = (out.failures[name] ?? 0) + 1;
        if (out.failureSamples.length < 10)
          out.failureSamples.push({
            slot: block.header.number,
            tx: txs.get(ix.transactionIndex)?.signatures?.[0],
            event: name,
            payloadBytes: data.length - 16,
            error: error.message,
          });
      }
      const key = `${name}:${data.length - 16}`;
      out.lengths[key] = (out.lengths[key] ?? 0) + 1;
    }
  }
  return out;
}

async function main() {
  const results = [];
  for (const [i, u] of upgrades.entries()) {
    const slot = u.upgradeSlot;
    // An upgrade takes effect from the next slot, so the upgrade slot is "before".
    const sides = i === 0 ? [['after', slot + 1, slot + window]] : [
      ['before', slot - window + 1, slot],
      ['after', slot + 1, slot + window],
    ];
    for (const [side, from, to] of sides) {
      const name = `${slot}-${side}`;
      log(`${u.time} ${side} ${from}..${to}`);
      const file = await fetchWindow(name, from, to);
      const r = decodeWindow(file);
      log(`  ${Object.values(r.events).reduce((a, b) => a + b, 0)} decoded, failures ${JSON.stringify(r.failures)}`);
      results.push({ upgrade: u.time, upgradeSlot: slot, side, fromSlot: from, toSlot: to, ...r });
    }
  }
  const report = { idl: IDL_FILE, windowSlots: window, sqd: stats, windows: results };
  fs.writeFileSync(path.join(ROOT, 'reports', 'upgrade-samples.json'), JSON.stringify(report, null, 1) + '\n');
  const failing = results.filter((r) => Object.keys(r.failures).length);
  console.log(JSON.stringify({ windows: results.length, failing: failing.map((r) => `${r.upgrade} ${r.side}`) }, null, 1));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
