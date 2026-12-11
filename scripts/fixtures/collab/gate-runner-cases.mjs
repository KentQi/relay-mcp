import test from 'node:test';

const mode = process.env.RELAY_GATE_FIXTURE_MODE || 'passed';

if (mode !== 'empty') {
  test('gate_fixture_required_pass', () => {});
}

if (mode === 'skipped') {
  test('gate_fixture_required_skip', { skip: 'controlled skip' }, () => {});
}

if (mode === 'todo') {
  test('gate_fixture_required_todo', { todo: 'controlled todo' }, () => {});
}

if (mode === 'duplicate') {
  test('gate_fixture_duplicate', () => {});
  test('gate_fixture_duplicate', () => {});
}

if (mode === 'timeout') {
  test('gate_fixture_required_timeout', { timeout: 30_000 }, async () => {
    await new Promise(() => {});
  });
}

if (mode === 'signal') {
  test('gate_fixture_required_signal', () => {
    process.kill(process.pid, 'SIGTERM');
  });
}
