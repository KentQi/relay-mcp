#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const outside = process.argv[2];
const allowed = process.argv[3];
let blocked = false;
try {
  writeFileSync(outside, 'must-not-exist\n');
} catch (error) {
  blocked = error?.code === 'EPERM' || error?.code === 'EACCES';
}
if (!blocked) process.exit(23);
mkdirSync(path.dirname(allowed), { recursive: true });
writeFileSync(allowed, 'allowed\n');
process.stdout.write(`${JSON.stringify({
  type: 'session.started',
  session_id: 'fenced-session',
})}\n`);
process.stdout.write(`${JSON.stringify({
  type: 'result',
  subtype: 'success',
  result: '{"status":"fenced-ok"}',
})}\n`);
process.stdout.write(`${JSON.stringify({ type: 'turn.completed' })}\n`);
