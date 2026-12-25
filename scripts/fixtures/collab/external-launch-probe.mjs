#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';

await writeFile(process.argv[2], 'external-launch-observed\n', { mode: 0o600 });
