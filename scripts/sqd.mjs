// Shared SQD Portal client for GMTrade (gmsol-store) event CPIs.

import { EVENT_IX_TAG } from './idl-decoder.mjs';

export const PROGRAM = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
export const STORE = 'CTDLvGGXnoxvqLyTpGzdGLg9pD6JexKxKXSV8tqqo8bN';
export const PORTAL = 'https://portal.sqd.dev/datasets/solana-mainnet';
const RETRY = new Set([429, 502, 503, 504, 529]);

export const stats = { requests: 0, retries: {}, bytes: 0 };
export const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function request(url, init, attempts = 60) {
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

export async function blockAt(timestamp) {
  const res = await request(`${PORTAL}/timestamps/${timestamp}/block`);
  if (!res.ok) throw new Error(`timestamps ${timestamp}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()).block_number;
}

export async function headers(fromBlock, toBlock) {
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

export function eventQuery(fromBlock, toBlock) {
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

/**
 * Stream every committed store event CPI in [fromSlot, toSlot], one SQD batch at
 * a time. `onBatch(lines, lastSlot)` runs after each batch; persist there to resume.
 */
export async function streamRange(fromSlot, toSlot, onBatch) {
  let next = fromSlot;
  while (next <= toSlot) {
    const res = await request(`${PORTAL}/finalized-stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      body: JSON.stringify(eventQuery(next, toSlot)),
    });
    if (res.status === 204) break;
    if (!res.ok) throw new Error(`stream at ${next}: HTTP ${res.status} ${await res.text()}`);
    const text = await res.text();
    const lines = text.split('\n').filter(Boolean);
    if (!lines.length) throw new Error(`empty batch at ${next}`);
    const last = JSON.parse(lines.at(-1)).header.number;
    if (last < next) throw new Error(`batch went backwards at ${next}`);
    stats.bytes += text.length;
    next = last + 1;
    await onBatch(lines, last);
  }
}
