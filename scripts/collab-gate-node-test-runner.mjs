#!/usr/bin/env node
import {
  chmod,
  rename,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from 'node:test';
import { createNodeTestEvidenceAccumulator, isLeafTestEvent } from './collab-gate-evidence.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROCESS_CLEANUP_CONTRACT = 'relay-collab-process-cleanup-v1';
const requestedCaseTimeout = Number(process.env.RELAY_COLLAB_CASE_TIMEOUT_MS || 0);
const caseTimeoutMs = Number.isSafeInteger(requestedCaseTimeout) && requestedCaseTimeout > 0
  ? requestedCaseTimeout
  : 120_000;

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
  const verbose = process.env.RELAY_COLLAB_RUNNER_VERBOSE === '1';
  const accumulator = createNodeTestEvidenceAccumulator({
    suitePath: relativeSuite,
    root: ROOT,
  });
  const caseTimers = new Map();
  let settled = false;
  const clearCaseTimers = () => {
    for (const timer of caseTimers.values()) clearTimeout(timer);
    caseTimers.clear();
  };
  const finishCaseTimeout = async (data) => {
    if (settled) return;
    settled = true;
    clearCaseTimers();
    accumulator.observe({
      type: 'test:fail',
      data: {
        ...data,
        details: {
          error: {
            code: 'ERR_TEST_TIMEOUT',
            failureType: 'testTimeout',
            message: `test timed out after ${caseTimeoutMs}ms`,
          },
        },
      },
    });
    const evidence = accumulator.finish();
    evidence.processCleanup = process.platform === 'win32'
      ? {
        contract: PROCESS_CLEANUP_CONTRACT,
        platform: process.platform,
        status: 'platform_limitation',
        reason: 'native Windows process-tree termination is deferred to the task 12 process host',
      }
      : {
        contract: PROCESS_CLEANUP_CONTRACT,
        platform: process.platform,
        status: 'parent_reap_required',
        reason: 'the detached parent must reap the runner process group after case timeout',
      };
    await writeEvidence(options.outputPath, evidence);
    process.exit(1);
  };
  const timerKey = (data) => data.testId
    ?? `${data.name}\0${data.nesting ?? 0}`;
  const stream = run({
    files: [options.suitePath],
    concurrency: false,
  });
  for await (const event of stream) {
    if (['test:dequeue', 'test:start'].includes(event.type) && isLeafTestEvent(event.data)) {
      const key = timerKey(event.data);
      clearTimeout(caseTimers.get(key));
      caseTimers.set(key, setTimeout(() => {
        void finishCaseTimeout(event.data);
      }, caseTimeoutMs));
    } else if (['test:pass', 'test:fail'].includes(event.type) && isLeafTestEvent(event.data)) {
      const key = timerKey(event.data);
      clearTimeout(caseTimers.get(key));
      caseTimers.delete(key);
    }
    accumulator.observe(event);
    if (verbose && ['test:pass', 'test:fail'].includes(event.type) && isLeafTestEvent(event.data)) {
      const status = event.type === 'test:fail'
        ? 'fail'
        : event.data.skip !== undefined && event.data.skip !== false
          ? 'skip'
          : 'pass';
      const detail = status === 'skip' && typeof event.data.skip === 'string'
        ? ` # ${event.data.skip}`
        : status === 'fail'
          ? ` # ${String(event.data.details?.error?.code || '').slice(0, 80)}: ${
            String(event.data.details?.error?.message || '').split(/\r?\n/)[0].slice(0, 300)}`
          : '';
      process.stdout.write(`[${status}] ${event.data.name}${detail}\n`);
    }
    if (event.type === 'test:stdout') {
      process.stdout.write(String(event.data?.message || ''));
    } else if (event.type === 'test:stderr') {
      process.stderr.write(String(event.data?.message || ''));
    }
  }
  settled = true;
  clearCaseTimers();
  const evidence = accumulator.finish();
  await writeEvidence(options.outputPath, evidence);
  process.exitCode = evidence.summary?.success === true ? 0 : 1;
};

await main();
