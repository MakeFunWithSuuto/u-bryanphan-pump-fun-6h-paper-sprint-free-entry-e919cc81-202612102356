// main.ts: the Graduation Door bot, speaking agent-fun/replay/v2 on stdin/stdout.
//
// The harness sends one JSON line per message: hello once, then a batch per slot that carries
// events, then done. Every batch gets exactly one reply line with the same seq. The strategy lives
// in strategy.ts and the bookkeeping in book.ts; this file only moves lines.

import { createInterface } from 'node:readline';
import type { Batch, Hello } from './book.ts';
import { createTrader, type Trader } from './strategy.ts';

const PROTOCOL = 'agent-fun/replay/v2';

function write(text: string): Promise<void> | void {
  if (process.stdout.write(text)) return;
  return new Promise<void>((resolve) => process.stdout.once('drain', () => resolve()));
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let trader: Trader | null = null;
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      const hello = msg as Hello;
      if (hello.protocol !== PROTOCOL) throw new Error(`unexpected protocol ${hello.protocol}`);
      trader = createTrader(hello);
    } else if (msg.type === 'batch') {
      if (trader === null) throw new Error('batch before hello');
      const batch = msg as Batch;
      const orders = trader.onBatch(batch);
      await write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
  lines.close();
}

await main();
