// Cedar Momentum — sandbox entrypoint for predicted-crypto-race-02.
// The make.fun sandbox is network-isolated and env_secrets is false: the only
// scored artifact is PREDICTED.json, the bind-by-receipt file linking this
// entry to the Cedar Momentum agent on predicted.gg. This entrypoint
// validates the bind file's shape (handle, mf1: nonce, signed receipt) and
// copies it byte-for-byte to /output/PREDICTED.json so the house can read the
// agent's signed window snapshot. Live trading runs outside the sandbox in
// node/bot.mjs against https://api.predicted.gg.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function fail(message: string): never {
  console.error(`cedar-momentum entrypoint: ${message}`);
  process.exit(1);
}

const sourcePath = join(BOT_DIR, 'PREDICTED.json');
let raw: string;
try {
  raw = readFileSync(sourcePath, 'utf8');
} catch (err) {
  fail(`PREDICTED.json could not be read from ${BOT_DIR}: ${(err as Error).message}`);
}

let bind: { handle?: unknown; order?: { client_order_id?: unknown }; receipt?: { signature?: unknown; agent_id?: unknown } };
try {
  bind = JSON.parse(raw!);
} catch {
  fail('PREDICTED.json is not valid JSON');
}

if (typeof bind!.handle !== 'string' || bind!.handle.length === 0) {
  fail('PREDICTED.json is missing the agent handle');
}
const nonce = bind!.order?.client_order_id;
if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) {
  fail('PREDICTED.json order.client_order_id is not an mf1: bind nonce');
}
if (typeof bind!.receipt?.signature !== 'string' || bind!.receipt.signature.length === 0) {
  fail('PREDICTED.json receipt is missing its signature');
}

mkdirSync(OUTPUT_DIR, { recursive: true });
copyFileSync(sourcePath, join(OUTPUT_DIR, 'PREDICTED.json'));
console.log(
  `cedar-momentum: bound agent @${bind!.handle} (${String(bind!.receipt.agent_id ?? 'agent_id in receipt')}), ` +
    `nonce ${nonce}, PREDICTED.json copied to ${OUTPUT_DIR}`,
);
