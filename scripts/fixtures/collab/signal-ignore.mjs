#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const sentinel = process.argv[2];
process.on('SIGTERM', () => {});

spawn(process.execPath, [
  '-e',
  [
    "process.on('SIGTERM', () => {});",
    `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'survived'), 900);`,
    'setInterval(() => {}, 1000);',
  ].join(' '),
], {
  stdio: 'ignore',
});

process.stdout.write(`${JSON.stringify({
  type: 'session.started',
  session_id: 'signal-session',
})}\n`);
setInterval(() => {}, 1000);
