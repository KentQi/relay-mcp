#!/usr/bin/env node
if (Object.hasOwn(process.env, 'NODE_TEST_CONTEXT')) {
  console.error('Unset NODE_TEST_CONTEXT before running CI. Node can otherwise skip all test files.');
  process.exit(1);
}

const expected = {
  platform: process.env.EXPECTED_PLATFORM,
  arch: process.env.EXPECTED_ARCH,
  nodeMajor: process.env.EXPECTED_NODE_MAJOR,
};
const actual = {
  platform: process.platform,
  arch: process.arch,
  nodeMajor: process.versions.node.split('.')[0],
};

const failures = Object.keys(expected).filter((field) => {
  if (expected[field]) return actual[field] !== expected[field];
  return true;
});

console.log(JSON.stringify({ expected, actual, ok: failures.length === 0 }, null, 2));
if (failures.length > 0) {
  console.error(`Runner mismatch: ${failures.join(', ')}`);
  process.exitCode = 1;
}
