import test from 'node:test';

const mode = process.env.RELAY_GATE_FIXTURE_MODE || 'passed';

// A loaded runner must never spend the timeout budget on a preceding decoy.
if (mode !== 'empty' && mode !== 'timeout') {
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
  test('gate_fixture_required_timeout', { timeout: 30_000 }, async (t) => {
    await new Promise((resolve, reject) => {
      const keepAlive = setInterval(() => {}, 1_000);
      const stop = () => {
        clearInterval(keepAlive);
        reject(t.signal.reason || new Error('controlled timeout'));
      };
      if (t.signal.aborted) stop();
      else t.signal.addEventListener('abort', stop, { once: true });
    });
  });
}

if (mode === 'signal') {
  test('gate_fixture_required_signal', () => {
    process.kill(process.pid, 'SIGTERM');
  });
}
