#!/usr/bin/env node
import {
  chmod,
  rename,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from 'node:test';
import { createNodeTestEvidenceAccumulator } from './collab-gate-evidence.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const parseArgs = (argv) => {
  let suitePath = null;
  let outputPath = null;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${flag} requires a value`);
    }
    if (flag === '--suite') suitePath = path.resolve(value);
    else if (flag === '--output') outputPath = path.resolve(value);
    else throw new Error(`unknown argument: ${flag}`);
    index += 1;
  }
  if (!suitePath || !outputPath) {
    throw new Error('--suite and --output are required');
  }
  return { suitePath, outputPath };
};

const writeEvidence = async (target, evidence) => {
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, target);
};

const main = async () => {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error?.message || String(error));
    process.exitCode = 2;
    return;
  }

  const relativeSuite = path.relative(ROOT, options.suitePath).replaceAll('\\', '/');
  const accumulator = createNodeTestEvidenceAccumulator({
    suitePath: relativeSuite,
    root: ROOT,
  });
  const stream = run({
    files: [options.suitePath],
    concurrency: false,
  });
  for await (const event of stream) {
    accumulator.observe(event);
    if (event.type === 'test:stdout') {
      process.stdout.write(String(event.data?.message || ''));
    } else if (event.type === 'test:stderr') {
      process.stderr.write(String(event.data?.message || ''));
    }
  }
  const evidence = accumulator.finish();
  await writeEvidence(options.outputPath, evidence);
  process.exitCode = evidence.summary?.success === true ? 0 : 1;
};

await main();
