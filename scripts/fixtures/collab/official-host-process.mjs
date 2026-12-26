import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { loadConfiguredCoordinatorOptions } from '../../../src/engines/collab/host.mjs';
import { startCoordinator } from '../../../src/engines/collab/coordinator.mjs';

// Only the temporary fixture executables may use in-process transports.
// These functions are never serialized into a host profile.
export const fixtureHostOptions = async (fixture, root) => {
  const { defaultRunCommand } = await import(
    '../../../src/engines/collab/adapters/claude-permission-host.mjs'
  );
  const { createJsonlRpcChildTransportFactory } = await import(
    './jsonl-rpc-child-transport.mjs'
  );
  const { codex, kimi, claude } = fixture.binaries;
  return loadConfiguredCoordinatorOptions({
    configPath: fixture.configPath,
    controlRoot: root,
    transports: new Map([
      [await realpath(codex), {
        transportFactory: createJsonlRpcChildTransportFactory(),
        versionProbe: defaultRunCommand,
      }],
      [await realpath(kimi), {
        transportFactory: createJsonlRpcChildTransportFactory({
          command: kimi,
          args: ['acp'],
          env: { PATH: process.env.PATH },
        }),
      }],
      [await realpath(claude), {
        probeCommand: defaultRunCommand,
        runCommand: defaultRunCommand,
      }],
    ]),
  });
};

if (process.send && process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.once('message', async ({ fixture, root }) => {
    const options = await fixtureHostOptions(fixture, root);
    const handle = await startCoordinator(options);
    process.once('disconnect', () => handle.close('parent-exit'));
    process.send('ready');
    await handle.closed;
    if (process.connected) process.disconnect();
  });
}
