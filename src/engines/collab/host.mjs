import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  chmod,
  lstat,
  open,
  readFile,
  realpath,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collabConstraintsDigest } from './contract.mjs';

const COLLAB_HOST_CONFIG_ENV = 'RELAY_COLLAB_HOST_CONFIG';

const COLLAB_HOST_PROTOCOL_VERSION = 1;
const COLLAB_HOST_KEY_SUFFIX = '.key';
const COLLAB_HOST_KEY_BYTES = 32;
const MAX_CONFIG_BYTES = 1024 * 1024;
const BROKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const ROLES = new Set(['user', 'initiator', 'participant']);
const MODULE_PATH = fileURLToPath(import.meta.url);

const currentUid = () => process.getuid?.() ?? 0;

const canonicalValue = (value) => {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalValue(value[key])]),
  );
};

const canonicalJson = (value) => JSON.stringify(canonicalValue(value));
const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

class CollabHostError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CollabHostError';
    this.code = code;
  }
}

const hostFailure = (code, message) => {
  throw new CollabHostError(code, message);
};

const assertPrivateFile = async (target, label) => {
  const info = await lstat(target).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    hostFailure('invalid_host_config', `${label} must be a regular file`);
  }
  if (typeof process.getuid === 'function' && info.uid !== currentUid()) {
    hostFailure('invalid_host_config', `${label} must be owned by the current user`);
  }
  if ((info.mode & 0o077) !== 0) {
    hostFailure('invalid_host_config', `${label} must not be accessible by group or other users`);
  }
  return info;
};

const isInside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};

const assertString = (value, label) => {
  if (typeof value !== 'string' || value.trim() === '') {
    hostFailure('invalid_host_config', `${label} must be a non-empty string`);
  }
  return value.trim();
};

const assertExactFields = (value, allowed, label) => {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    hostFailure('invalid_host_config', `${label} has unsupported field(s): ${unknown.join(', ')}`);
  }
};

const normalizeCapabilities = (value, label) => {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    hostFailure('invalid_host_config', `${label} must be an object`);
  }
  return structuredClone(value);
};

const normalizeDigests = (value, label) => {
  if (value === undefined) return new Set();
  if (!Array.isArray(value)) {
    hostFailure('invalid_host_config', `${label} must be an array`);
  }
  const digests = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const digest = assertString(value[index], `${label}[${index}]`);
    if (!DIGEST_RE.test(digest)) {
      hostFailure('invalid_host_config', `${label}[${index}] must be a sha256 digest`);
    }
    digests.add(digest);
  }
  return digests;
};

const normalizeBinding = (binding, index, configVersion) => {
  const label = `bindings[${index}]`;
  if (!isPlainObject(binding)) {
    hostFailure('invalid_host_config', `${label} must be an object`);
  }
  const id = assertString(binding.id, `${label}.id`);
  if (!BROKER_ID_RE.test(id)) {
    hostFailure('invalid_host_config', `${label}.id contains unsupported characters`);
  }
  if (binding.version !== configVersion) {
    hostFailure('invalid_host_config', `${label}.version must match config version ${configVersion}`);
  }
  if (!ROLES.has(binding.role)) {
    hostFailure('invalid_host_config', `${label}.role must be user, initiator, or participant`);
  }

  if (binding.role === 'user') {
    assertExactFields(binding, new Set(['id', 'version', 'role']), label);
    return {
      id,
      version: configVersion,
      role: 'user',
    };
  }

  if (binding.role === 'initiator') {
    assertExactFields(
      binding,
      new Set([
        'id',
        'version',
        'role',
        'userId',
        'preAuthorizedStartDigests',
        'capabilities',
      ]),
      label,
    );
    return {
      id,
      version: configVersion,
      role: 'initiator',
      userId: assertString(binding.userId, `${label}.userId`),
      preAuthorizedStartDigests: normalizeDigests(
        binding.preAuthorizedStartDigests,
        `${label}.preAuthorizedStartDigests`,
      ),
      capabilities: normalizeCapabilities(binding.capabilities, `${label}.capabilities`),
    };
  }

  assertExactFields(
    binding,
    new Set(['id', 'version', 'role', 'participantId', 'adapterId', 'capabilities']),
    label,
  );
  return {
    id,
    version: configVersion,
    role: 'participant',
    participantId: assertString(binding.participantId, `${label}.participantId`),
    adapterId: assertString(binding.adapterId, `${label}.adapterId`),
    capabilities: normalizeCapabilities(binding.capabilities, `${label}.capabilities`),
  };
};

const normalizeConfig = (value) => {
  if (!isPlainObject(value)) {
    hostFailure('invalid_host_config', 'host config must be an object');
  }
  assertExactFields(value, new Set(['version', 'controlRoot', 'bindings']), 'host config');
  if (value.version !== COLLAB_HOST_PROTOCOL_VERSION) {
    hostFailure(
      'invalid_host_config',
      `host config version must be ${COLLAB_HOST_PROTOCOL_VERSION}`,
    );
  }
  if (!Array.isArray(value.bindings) || value.bindings.length === 0) {
    hostFailure('invalid_host_config', 'host config bindings must be a non-empty array');
  }
  const bindings = value.bindings.map((binding, index) =>
    normalizeBinding(binding, index, COLLAB_HOST_PROTOCOL_VERSION));
  const ids = new Set();
  for (const binding of bindings) {
    if (ids.has(binding.id)) {
      hostFailure('invalid_host_config', `duplicate broker binding id: ${binding.id}`);
    }
    ids.add(binding.id);
  }
  const users = new Set(bindings.filter((binding) => binding.role === 'user').map((binding) => binding.id));
  if (users.size === 0) {
    hostFailure('invalid_host_config', 'host config requires a user binding');
  }
  for (const binding of bindings) {
    if (binding.role === 'initiator' && !users.has(binding.userId)) {
      hostFailure(
        'invalid_host_config',
        `initiator ${binding.id} references an unknown user binding`,
      );
    }
  }
  const participantIds = new Set();
  for (const binding of bindings.filter((item) => item.role === 'participant')) {
    if (participantIds.has(binding.participantId)) {
      hostFailure(
        'invalid_host_config',
        `duplicate participant binding: ${binding.participantId}`,
      );
    }
    participantIds.add(binding.participantId);
  }
  return {
    version: COLLAB_HOST_PROTOCOL_VERSION,
    controlRoot: assertString(value.controlRoot, 'host config controlRoot'),
    bindings,
  };
};

const ensureHostKey = async (configPath) => {
  const keyPath = `${configPath}${COLLAB_HOST_KEY_SUFFIX}`;
  let handle = null;
  try {
    handle = await open(keyPath, 'wx', 0o600);
    const key = randomBytes(COLLAB_HOST_KEY_BYTES);
    await handle.writeFile(key.toString('hex'), 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await chmod(keyPath, 0o600);
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error?.code !== 'EEXIST') throw error;
  }
  await assertPrivateFile(keyPath, 'host key');
  const encoded = (await readFile(keyPath, 'utf8')).trim();
  if (!new RegExp(`^[a-f0-9]{${COLLAB_HOST_KEY_BYTES * 2}}$`).test(encoded)) {
    hostFailure('invalid_host_config', 'host key is invalid');
  }
  return Buffer.from(encoded, 'hex');
};

const brokerToken = (key, configVersion, controlRoot, binding) =>
  createHmac('sha256', key)
    .update('relay-collab-host-broker-v1\0')
    .update(canonicalJson({
      version: configVersion,
      controlRoot,
      binding,
    }))
    .digest('hex');

const brokerForBinding = (binding, userId) => {
  if (binding.role === 'user') {
    return {
      id: binding.id,
      identity: {
        kind: 'user',
        id: binding.id,
      },
      capabilities: {},
    };
  }
  if (binding.role === 'initiator') {
    return {
      id: binding.id,
      identity: {
        kind: 'initiator',
        id: binding.id,
      },
      capabilities: binding.capabilities,
      userId,
      approveStart: async ({ request }) =>
        request?.action === 'start'
        && binding.preAuthorizedStartDigests.has(collabConstraintsDigest(request.constraints)),
    };
  }
  return {
    id: binding.id,
    identity: {
      kind: 'participant',
      id: binding.participantId,
      participantId: binding.participantId,
      adapterId: binding.adapterId,
    },
    capabilities: binding.capabilities,
  };
};

const loadInstalledHostState = async ({ configPath, controlRoot = null } = {}) => {
  const requestedConfigPath = path.resolve(assertString(configPath, 'configPath'));
  const configInfo = await assertPrivateFile(requestedConfigPath, 'host config');
  if (configInfo.size > MAX_CONFIG_BYTES) {
    hostFailure('invalid_host_config', 'host config exceeds the size limit');
  }
  const configRealPath = await realpath(requestedConfigPath);
  let parsed;
  try {
    parsed = JSON.parse(await readFile(configRealPath, 'utf8'));
  } catch (error) {
    if (error instanceof CollabHostError) throw error;
    hostFailure('invalid_host_config', `cannot parse host config: ${error?.message || String(error)}`);
  }
  const config = normalizeConfig(parsed);
  const canonicalRoot = await realpath(path.resolve(assertString(config.controlRoot, 'controlRoot')))
    .catch((error) => hostFailure(
      'invalid_host_config',
      `cannot resolve configured controlRoot: ${error?.message || String(error)}`,
    ));
  if (controlRoot !== null && await realpath(path.resolve(String(controlRoot))) !== canonicalRoot) {
    hostFailure('invalid_host_config', 'host config controlRoot does not match the requested root');
  }
  if (isInside(canonicalRoot, configRealPath)) {
    hostFailure('invalid_host_config', 'host config must be installed outside the controlRoot');
  }

  const key = await ensureHostKey(configRealPath);
  const userByInitiator = new Map();
  for (const binding of config.bindings) {
    if (binding.role === 'initiator') userByInitiator.set(binding.id, binding.userId);
  }
  const tokens = new Map();
  const brokers = config.bindings.map((binding) => {
    const token = brokerToken(key, config.version, canonicalRoot, binding);
    tokens.set(binding.id, token);
    return {
      ...brokerForBinding(binding, userByInitiator.get(binding.id)),
      brokerToken: token,
    };
  });
  return {
    config,
    configPath: configRealPath,
    controlRoot: canonicalRoot,
    brokers,
    tokens,
  };
};

const resolveBrokerToken = async ({ configPath, brokerId }) => {
  const state = await loadInstalledHostState({ configPath });
  const token = state.tokens.get(brokerId);
  if (!token) hostFailure('unknown_broker', `unknown broker binding: ${brokerId}`);
  return { ...state, token };
};

export const loadConfiguredCoordinatorOptions = async ({
  configPath,
  controlRoot = null,
  adapters = {},
  schedulerLimits = {},
} = {}) => {
  const state = await loadInstalledHostState({ configPath, controlRoot });
  if (adapters instanceof Map) adapters = Object.fromEntries(adapters);
  if (!isPlainObject(adapters)) {
    hostFailure('invalid_host_config', 'adapters must be an object or Map');
  }
  const participantIds = new Set(
    state.config.bindings
      .filter((binding) => binding.role === 'participant')
      .flatMap((binding) => [binding.id, binding.participantId, binding.adapterId]),
  );
  for (const adapterId of Object.keys(adapters)) {
    if (!participantIds.has(adapterId)) {
      hostFailure('invalid_host_config', `adapter ${adapterId} is not a configured participant`);
    }
  }
  return {
    controlRoot: state.controlRoot,
    brokers: state.brokers,
    adapters,
    schedulerLimits,
  };
};

export const startConfiguredCoordinator = async ({
  configPath,
  controlRoot = null,
  adapters = {},
  schedulerLimits = {},
  runtimeBaseDir = null,
} = {}) => {
  const options = await loadConfiguredCoordinatorOptions({
    configPath,
    controlRoot,
    adapters,
    schedulerLimits,
  });
  const { startCoordinator } = await import('./coordinator.mjs');
  return startCoordinator({
    ...options,
    runtimeBaseDir,
  });
};

const runBrokerCommand = async ({ configPath, brokerId, command }) => {
  if (command.length === 0) {
    hostFailure('invalid_request', 'a command is required after --');
  }
  const state = await resolveBrokerToken({ configPath, brokerId });
  const child = spawn(command[0], command.slice(1), {
    env: {
      ...process.env,
      [COLLAB_HOST_CONFIG_ENV]: state.configPath,
      RELAY_COLLAB_BROKER_TOKEN: state.token,
    },
    shell: false,
    stdio: 'inherit',
  });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      resolve(code ?? 1);
    });
  });
};

const parseEntryArgs = (argv) => {
  const parsed = {
    mode: argv[0] || null,
    command: [],
  };
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') {
      parsed.command = argv.slice(index + 1);
      break;
    }
    if (token === '--config') parsed.configPath = argv[++index];
    else if (token === '--broker') parsed.brokerId = argv[++index];
    else if (token === '--root') parsed.controlRoot = argv[++index];
    else if (token === '--runtime-base-dir') parsed.runtimeBaseDir = argv[++index];
    else hostFailure('invalid_request', `unknown argument: ${token}`);
  }
  return parsed;
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(MODULE_PATH);
if (isMain) {
  try {
    const args = parseEntryArgs(process.argv.slice(2));
    if (args.mode === 'run') {
      if (!args.configPath || !args.brokerId) {
        process.stderr.write(
          'usage: node host.mjs run --config <private-config> --broker <binding> -- <command...>\n',
        );
        process.exitCode = 2;
      } else {
        process.exitCode = await runBrokerCommand(args);
      }
    } else if (args.mode === 'serve') {
      if (!args.configPath) {
        process.stderr.write(
          'usage: node host.mjs serve --config <private-config> [--root <controlRoot>] '
          + '[--runtime-base-dir <dir>]\n',
        );
        process.exitCode = 2;
      } else {
        const handle = await startConfiguredCoordinator({
          configPath: args.configPath,
          controlRoot: args.controlRoot || null,
          runtimeBaseDir: args.runtimeBaseDir || null,
        });
        const shutdown = async () => {
          await handle.close('signal');
          process.exit(0);
        };
        process.on('SIGTERM', shutdown);
        process.on('SIGINT', shutdown);
      }
    } else {
      process.stderr.write(
        'usage: node host.mjs <run|serve> --config <private-config>\n',
      );
      process.exitCode = 2;
    }
  } catch (error) {
    process.stderr.write(`[relay-collab-host] ${error?.message || String(error)}\n`);
    process.exitCode = 1;
  }
}
