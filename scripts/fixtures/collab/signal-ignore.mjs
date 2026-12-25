#!/usr/bin/env node
import { spawn } from 'node:child_process';

const ready = process.argv[2];
process.on('SIGTERM', () => {});

spawn(process.execPath, [
  '-e',
  [
    "process.on('SIGTERM', () => {});",
    "const fs = require('node:fs');",
    "fs.writeFileSync(process.argv[1] + '.tmp', String(process.pid));",
    "fs.renameSync(process.argv[1] + '.tmp', process.argv[1]);",
    'setTimeout(() => process.exit(1), 20000);',
  ].join(' '),
  ready,
], {
  stdio: 'ignore',
});

process.stdout.write(`${JSON.stringify({
  type: 'session.started',
  session_id: 'signal-session',
})}\n`);
setTimeout(() => process.exit(1), 20000);
