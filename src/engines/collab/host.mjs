import { createHash, createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import {
  link,
  lstat,
  open,
  readFile,
  realpath,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collabConstraintsDigest,
  normalizeAdapterCapability,
} from './contract.mjs';
import {
  CODEX_APP_SERVER_TRANSPORT,
  createCodexAppServerAdapter,
} from './adapters/codex-app-server.mjs';
import { createClaudePermissionHostAdapter } from './adapters/claude-permission-host.mjs';
import {
  KIMI_ACP_ADAPTER_ID,
  KIMI_ACP_TRANSPORT,
  createKimiAcpAdapter,
  createMiniMaxAcpAdapter,
  createDshAcpAdapter,
} from './adapters/acp.mjs';
import { minimalAdapterEnvironment } from './adapters/registry.mjs';
import {
  adapterOwnOperation,
  restrictCapabilityOperations,
} from './adapter-facade.mjs';
import {
  registeredCollabAdapterAuthority,
} from './adapter-authority.mjs';
import { TASK_LINE_RE } from '../verify.mjs';
import { scanSecrets } from '../../util.mjs';
import {
  applyWindowsPrivateFileAcl,
  assertWindowsPrivateFile,
} from './windows-security.mjs';

const COLLAB_HOST_CONFIG_ENV = 'RELAY_COLLAB_HOST_CONFIG';
const COLLAB_HOST_MANAGED_ENV = 'RELAY_COLLAB_HOST_MANAGED';
const COLLAB_HOST_CONFIG_GENERATION_ENV =
  'RELAY_COLLAB_HOST_CONFIG_GENERATION';

const COLLAB_HOST_PROTOCOL_VERSION = 1;
const COLLAB_HOST_KEY_SUFFIX = '.key';
const COLLAB_HOST_KEY_BYTES = 32;
const MAX_CONFIG_BYTES = 1024 * 1024;
const BROKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ROLES = new Set(['user', 'initiator', 'participant']);
const START_MODES = new Set(['result', 'worktree']);
const MODULE_PATH = fileURLToPath(import.meta.url);
const OFFICIAL_ADAPTER_FACTORIES = Object.freeze({
  'codex-app-server': Object.freeze({
    kind: 'codex-app-server',
    adapterId: 'codex',
    transport: CODEX_APP_SERVER_TRANSPORT,
    fields: new Set(['factory', 'binary', 'profile', 'workspaceRoot', 'permissionProfile']),
    create: (options) => createCodexAppServerAdapter(options),
  }),
  'kimi-acp': Object.freeze({
    kind: 'kimi-acp',
    adapterId: KIMI_ACP_ADAPTER_ID,
    transport: KIMI_ACP_TRANSPORT,
    fields: new Set(['factory', 'binary', 'profile', 'workspaceRoot']),
    create: (options) => createKimiAcpAdapter(options),
  }),
  'minimax-acp': Object.freeze({
    kind: 'minimax-acp',
    adapterId: 'minimax-code',
    transport: 'minimax-acp-jsonl',
    fields: new Set(['factory', 'binary', 'profile', 'workspaceRoot']),
    create: createMiniMaxAcpAdapter,
  }),
  'dsh-acp': Object.freeze({
    kind: 'dsh-acp',
    adapterId: 'dsh',
    transport: 'dsh-acp-jsonl',
    fields: new Set(['factory', 'binary', 'profile', 'workspaceRoot']),
    create: createDshAcpAdapter,
  }),
  'claude-permission-host': Object.freeze({
    kind: 'claude-permission-host',
    adapterId: 'claude-code-permission-host',
    transport: 'permission-host-stream-json',
    fields: new Set(['factory', 'binary', 'profile', 'workspaceRoot']),
    create: (options) => createClaudePermissionHostAdapter(options),
  }),
});
const OFFICIAL_EVIDENCE_ORIGINS = Object.freeze({
  'codex-app-server': 'https://learn.chatgpt.com',
  'kimi-acp': 'https://moonshotai.github.io',
  'minimax-acp': 'https://agent.minimaxi.com',
  'dsh-acp': 'https://github.com/deepseek-ai/deepseek-harness/',
  'claude-permission-host': 'https://code.claude.com',
});

const PROFILE_CAPABILITY_FIELDS = Object.freeze([
  'version',
  'verified',
  'evidenceRef',
  'operations',
  'models',
  'supportsEffort',
  'efforts',
  'transport',
  'authentication',
  'catalogEvidenceRef',
  'modelEfforts',
  'defaultModel',
  'defaultEffort',
  'effectiveConfigurations',
  'configurationEvidenceRef',
]);
const COMMON_PROFILE_FIELDS = Object.freeze([
  ...PROFILE_CAPABILITY_FIELDS,
  'status',
]);
const PROFILE_FIELDS_BY_FACTORY = Object.freeze({
  'codex-app-server': new Set([
    ...COMMON_PROFILE_FIELDS,
    'ok',
    'permissionProfile',
  ]),
  'kimi-acp': new Set([...COMMON_PROFILE_FIELDS, 'ok']),
  'minimax-acp': new Set([...COMMON_PROFILE_FIELDS, 'ok']),
  'dsh-acp': new Set([...COMMON_PROFILE_FIELDS, 'ok']),
  'claude-permission-host': new Set([
    ...COMMON_PROFILE_FIELDS,
    'allowedTools',
  ]),
});
const SENSITIVE_FIELD_PARTS = Object.freeze([
  'apikey',
  'accesskey',
  'credential',
  'password',
  'passwd',
  'privatekey',
  'secret',
  'token',
]);
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_READ_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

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

const assertPrivateInfo = (info, label) => {
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    hostFailure('invalid_host_config', `${label} must be a regular file`);
  }
  if (typeof process.getuid === 'function' && info.uid !== currentUid()) {
    hostFailure('invalid_host_config', `${label} must be owned by the current user`);
  }
  if (process.platform !== 'win32' && (info.mode & 0o777) !== PRIVATE_FILE_MODE) {
    hostFailure('invalid_host_config', `${label} must have mode 0600`);
  }
  return info;
};

const assertPrivateFile = async (target, label) => {
  const info = assertPrivateInfo(
    await lstat(target).catch(() => null),
    label,
  );
  if (process.platform === 'win32') {
    const verdict = await assertWindowsPrivateFile(target);
    if (!verdict.ok) {
      hostFailure('invalid_host_config', `${label}: ${verdict.reason}`);
    }
  }
  return info;
};

const sameFile = (left, right) =>
  left.dev === right.dev && left.ino === right.ino;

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

const sensitiveField = (key) => {
  const normalized = String(key).replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  return SENSITIVE_FIELD_PARTS.some((part) => normalized.includes(part));
};

const assertJsonValue = (value, label, ancestors = new WeakSet()) => {
  if (
    value === null
    || typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'string') {
    const hits = scanSecrets(value);
    if (hits.length > 0) {
      hostFailure(
        'invalid_host_config',
        `${label} contains secret-like content (${hits[0].rule})`,
      );
    }
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      hostFailure('invalid_host_config', `${label} must contain only finite JSON numbers`);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      hostFailure('invalid_host_config', `${label} must be a plain JSON array`);
    }
    if (ancestors.has(value)) {
      hostFailure('invalid_host_config', `${label} must not contain cyclic values`);
    }
    ancestors.add(value);
    for (const [index, item] of value.entries()) {
      assertJsonValue(item, `${label}[${index}]`, ancestors);
    }
    ancestors.delete(value);
    return;
  }
  const prototype = Object.getPrototypeOf(value);
  if (
    !isPlainObject(value)
    || (prototype !== Object.prototype && prototype !== null)
  ) {
    hostFailure('invalid_host_config', `${label} must contain only JSON-compatible values`);
  }
  if (ancestors.has(value)) {
    hostFailure('invalid_host_config', `${label} must not contain cyclic values`);
  }
  ancestors.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (sensitiveField(key)) {
      hostFailure('invalid_host_config', `${label}.${key} is a forbidden secret field`);
    }
    assertJsonValue(item, `${label}.${key}`, ancestors);
  }
  ancestors.delete(value);
};

const expectedInstallCapability = (profile, definition, label) => {
  if (
    profile.transport !== undefined
    && profile.transport !== definition.transport
  ) {
    hostFailure(
      'invalid_host_config',
      `${label}.profile.transport must be ${definition.transport}`,
    );
  }
  const raw = {
    adapterId: definition.adapterId,
    transport: definition.transport,
    verified: profile.verified === true,
  };
  for (const field of PROFILE_CAPABILITY_FIELDS) {
    if (Object.hasOwn(profile, field)) raw[field] = structuredClone(profile[field]);
  }
  const normalized = normalizeAdapterCapability(raw);
  if (!normalized.ok) {
    hostFailure(
      'invalid_host_config',
      `${label}.profile is not a valid adapter capability: ${
        normalized.receipt?.error?.message || 'invalid profile'
      }`,
    );
  }
  return normalized.capability;
};

const assertOfficialEvidenceRef = (value, label, officialOrigin) => {
  const evidence = assertString(value, label);
  const allowed = new URL(officialOrigin);
  let parsed;
  try {
    parsed = new URL(evidence);
  } catch {
    hostFailure('invalid_host_config', `${label} must be an official HTTPS evidence URL`);
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.port !== ''
    || parsed.origin !== allowed.origin
    || !parsed.pathname.startsWith(allowed.pathname)
  ) {
    hostFailure(
      'invalid_host_config',
      `${label} must use the official HTTPS origin ${officialOrigin} without userinfo or a custom port`,
    );
  }
};

const assertProfileEvidence = (profile, label, officialOrigin) => {
  assertOfficialEvidenceRef(profile.evidenceRef, `${label}.evidenceRef`, officialOrigin);
  assertOfficialEvidenceRef(
    profile.authentication?.evidenceRef,
    `${label}.authentication.evidenceRef`,
    officialOrigin,
  );
  for (const field of ['catalogEvidenceRef', 'configurationEvidenceRef']) {
    if (profile[field] !== undefined) {
      assertOfficialEvidenceRef(profile[field], `${label}.${field}`, officialOrigin);
    }
  }
  for (const [index, configuration] of (
    Array.isArray(profile.effectiveConfigurations)
      ? profile.effectiveConfigurations
      : []
  ).entries()) {
    assertOfficialEvidenceRef(
      configuration?.evidenceRef,
      `${label}.effectiveConfigurations[${index}].evidenceRef`,
      officialOrigin,
    );
  }
};

const assertMeasuredCapabilityMatches = (measured, expected, label) => {
  if (measured.adapterId !== expected.adapterId) {
    hostFailure(
      'adapter_capability_unavailable',
      `${label}: measured adapterId ${
        measured.adapterId || 'missing'
      } does not match ${expected.adapterId}`,
    );
  }
  for (const key of [
    'version',
    'transport',
    'models',
    'supportsEffort',
    'efforts',
    'modelEfforts',
    'defaultModel',
    'defaultEffort',
  ]) {
    if (
      Object.hasOwn(expected, key)
      && canonicalJson(measured[key]) !== canonicalJson(expected[key])
    ) {
      hostFailure(
        'adapter_capability_unavailable',
        `${label}: measured ${key} does not match the trusted configured profile`,
      );
    }
  }
  if (Object.hasOwn(expected, 'operations')) {
    const measuredOperations = new Set(measured.operations);
    const missingOperations = [...new Set(expected.operations)].filter(
      (operation) => !measuredOperations.has(operation),
    );
    if (missingOperations.length > 0) {
      hostFailure(
        'adapter_capability_unavailable',
        `${label}: measured operations are missing required operation(s): ${
          missingOperations.join(', ')
        }`,
      );
    }
  }
};

const normalizeStartScope = (value, index, label) => {
  if (!isPlainObject(value)) {
    hostFailure('invalid_host_config', `${label}[${index}] must be an object`);
  }
  assertExactFields(
    value,
    new Set(['mode', 'task', 'taskTitle', 'constraints']),
    `${label}[${index}]`,
  );
  if (!START_MODES.has(value.mode)) {
    hostFailure('invalid_host_config', `${label}[${index}].mode must be result or worktree`);
  }
  const task = value.task === undefined || value.task === null
    ? null
    : assertString(value.task, `${label}[${index}].task`);
  if (task !== null && !/^T\d+$/.test(task)) {
    hostFailure('invalid_host_config', `${label}[${index}].task must use the T### form`);
  }
  if (value.mode === 'worktree' && task === null) {
    hostFailure('invalid_host_config', `${label}[${index}].task is required for worktree starts`);
  }
  const taskTitle = task === null
    ? null
    : assertString(value.taskTitle, `${label}[${index}].taskTitle`);
  if (!isPlainObject(value.constraints)) {
    hostFailure('invalid_host_config', `${label}[${index}].constraints must be an object`);
  }
  return {
    mode: value.mode,
    task,
    taskTitle,
    constraints: structuredClone(value.constraints),
  };
};

const normalizeStartScopes = (value, label) => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    hostFailure('invalid_host_config', `${label} must be an array`);
  }
  return value.map((scope, index) => normalizeStartScope(scope, index, label));
};

const normalizeAdapterInstall = (value, label) => {
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    hostFailure('invalid_host_config', `${label} must be an object`);
  }
  assertJsonValue(value, label);
  const factory = assertString(value.factory, `${label}.factory`);
  if (!Object.hasOwn(OFFICIAL_ADAPTER_FACTORIES, factory)) {
    hostFailure(
      'invalid_host_config',
      `${label}.factory must name a known official adapter factory`,
    );
  }
  const definition = OFFICIAL_ADAPTER_FACTORIES[factory];
  assertExactFields(value, definition.fields, label);
  const profile = value.profile;
  if (!isPlainObject(profile)) {
    hostFailure('invalid_host_config', `${label}.profile must be an object`);
  }
  assertJsonValue(profile, `${label}.profile`);
  assertExactFields(
    profile,
    PROFILE_FIELDS_BY_FACTORY[factory],
    `${label}.profile`,
  );
  for (const field of [
    'version',
    'evidenceRef',
    'operations',
    'transport',
    'models',
    'supportsEffort',
    'authentication',
  ]) {
    if (!Object.hasOwn(profile, field)) {
      hostFailure(
        'invalid_host_config',
        `${label}.profile.${field} is required for a measured capability`,
      );
    }
  }
  assertProfileEvidence(
    profile,
    `${label}.profile`,
    OFFICIAL_EVIDENCE_ORIGINS[factory],
  );
  const workspaceRoot = assertString(value.workspaceRoot, `${label}.workspaceRoot`);
  if (!path.isAbsolute(workspaceRoot)) {
    hostFailure('invalid_host_config', `${label}.workspaceRoot must be an absolute path`);
  }
  const permissionProfile = factory === 'codex-app-server'
    ? assertString(value.permissionProfile, `${label}.permissionProfile`)
    : null;
  if (
    permissionProfile
    && profile.permissionProfile !== undefined
    && profile.permissionProfile !== permissionProfile
  ) {
    hostFailure(
      'invalid_host_config',
      `${label}.profile.permissionProfile must match ${label}.permissionProfile`,
    );
  }
  return {
    factory,
    adapterId: definition.adapterId,
    transport: definition.transport,
    binary: assertString(value.binary, `${label}.binary`),
    profile: structuredClone(profile),
    workspaceRoot,
    ...(permissionProfile ? { permissionProfile } : {}),
    expectedCapability: expectedInstallCapability(profile, definition, label),
  };
};

export const validateOfficialAdapterInstallForPreflight = (
  value,
  { label = 'adapter' } = {},
) => {
  const install = normalizeAdapterInstall(value, label);
  const definition = OFFICIAL_ADAPTER_FACTORIES[install.factory];
  try {
    const adapter = definition.create({
      binary: install.binary,
      profile: structuredClone(install.profile),
      workspaceRoot: install.workspaceRoot,
      ...(install.permissionProfile
        ? { permissionProfile: install.permissionProfile }
        : {}),
    });
    return {
      factory: install.factory,
      adapterId: adapter.adapterId,
      transport: install.transport,
      version: install.profile.version,
    };
  } catch (error) {
    hostFailure(
      'adapter_capability_unavailable',
      `${label}: official adapter construction failed: ${error?.message || String(error)}`,
    );
  }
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
        'preAuthorizedStarts',
        'managedParticipantId',
      ]),
      label,
    );
    return {
      id,
      version: configVersion,
      role: 'initiator',
      userId: assertString(binding.userId, `${label}.userId`),
      preAuthorizedStarts: normalizeStartScopes(
        binding.preAuthorizedStarts,
        `${label}.preAuthorizedStarts`,
      ),
      ...(Object.hasOwn(binding, 'managedParticipantId') ? {
        managedParticipantId: assertString(binding.managedParticipantId, `${label}.managedParticipantId`),
      } : {}),
    };
  }

  assertExactFields(
    binding,
    new Set(['id', 'version', 'role', 'participantId', 'adapterId', 'adapter']),
    label,
  );
  const adapterId = assertString(binding.adapterId, `${label}.adapterId`);
  const adapter = normalizeAdapterInstall(binding.adapter, `${label}.adapter`);
  if (adapter && adapter.adapterId !== adapterId) {
    hostFailure(
      'invalid_host_config',
      `${label}.adapter factory ${adapter.factory} maps to ${adapter.adapterId}, not adapterId ${adapterId}`,
    );
  }
  return {
    id,
    version: configVersion,
    role: 'participant',
    participantId: assertString(binding.participantId, `${label}.participantId`),
    adapterId,
    adapter,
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
  const installsByAdapterId = new Map();
  for (const binding of bindings) {
    if (binding.managedParticipantId && !participantIds.has(binding.managedParticipantId)) {
      hostFailure('invalid_host_config', `initiator ${binding.id} references an unknown managed participant`);
    }
  }
  for (const binding of bindings.filter((item) => item.role === 'participant' && item.adapter)) {
    const previous = installsByAdapterId.get(binding.adapterId);
    const current = canonicalJson(binding.adapter);
    if (previous !== undefined && previous !== current) {
      hostFailure(
        'invalid_host_config',
        `participants sharing adapterId ${binding.adapterId} must use the same adapter install`,
      );
    }
    installsByAdapterId.set(binding.adapterId, current);
  }
  return {
    version: COLLAB_HOST_PROTOCOL_VERSION,
    controlRoot: assertString(value.controlRoot, 'host config controlRoot'),
    bindings,
  };
};

const publishFirstHostKey = async (keyPath) => {
  const temporaryKeyPath = path.join(
    path.dirname(keyPath),
    `.${path.basename(keyPath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  const handle = await open(temporaryKeyPath, 'wx', PRIVATE_FILE_MODE);
  try {
    await handle.chmod(PRIVATE_FILE_MODE);
    if (process.platform === 'win32') {
      const verdict = await applyWindowsPrivateFileAcl(temporaryKeyPath);
      if (!verdict.ok) {
        hostFailure('invalid_host_config', `cannot secure host key: ${verdict.reason}`);
      }
    }
    const key = randomBytes(COLLAB_HOST_KEY_BYTES);
    await handle.writeFile(key.toString('hex'), 'utf8');
    await handle.sync();
    try {
      await link(temporaryKeyPath, keyPath);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  } finally {
    try {
      await handle.close();
    } finally {
      await rm(temporaryKeyPath, { force: true });
    }
  }
};

const ensureHostKey = async (configPath) => {
  const keyPath = `${configPath}${COLLAB_HOST_KEY_SUFFIX}`;
  try {
    await lstat(keyPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    await publishFirstHostKey(keyPath);
  }
  const before = await assertPrivateFile(keyPath, 'host key');
  let readHandle = null;
  let encoded;
  try {
    readHandle = await open(keyPath, PRIVATE_READ_FLAGS).catch(() => hostFailure(
      'invalid_host_config',
      'host key was replaced or is not a regular file',
    ));
    const opened = assertPrivateInfo(await readHandle.stat(), 'host key');
    if (process.platform === 'win32') {
      const verdict = await assertWindowsPrivateFile(keyPath);
      if (!verdict.ok) {
        hostFailure('invalid_host_config', `host key: ${verdict.reason}`);
      }
    }
    if (!sameFile(before, opened)) {
      hostFailure('invalid_host_config', 'host key was replaced while it was being read');
    }
    encoded = (await readHandle.readFile('utf8')).trim();
    const after = await assertPrivateFile(keyPath, 'host key');
    if (!sameFile(opened, after)) {
      hostFailure('invalid_host_config', 'host key was replaced while it was being read');
    }
  } finally {
    await readHandle?.close().catch(() => {});
  }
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

const taskTitleFromTasks = async (controlRoot, task) => {
  try {
    const lines = (await readFile(path.join(controlRoot, 'TASKS.md'), 'utf8')).split(/\r?\n/);
    for (const line of lines) {
      const match = line.match(TASK_LINE_RE);
      if (match?.[2] === task) return match[3].trim();
    }
  } catch {
    return null;
  }
  return null;
};

const approvedStartScope = async (binding, controlRoot, request) => {
  if (request?.action !== 'start') return null;
  const task = request.task || null;
  const taskTitle = task ? await taskTitleFromTasks(controlRoot, task) : null;
  if (task && taskTitle === null) return null;
  const requestConstraints = canonicalJson(request.constraints);
  const matched = binding.preAuthorizedStarts.find((scope) =>
    scope.mode === request.mode
    && scope.task === task
    && scope.taskTitle === taskTitle
    && canonicalJson(scope.constraints) === requestConstraints);
  if (!matched) return null;
  return {
    mode: matched.mode,
    task: matched.task,
    taskTitle: matched.taskTitle,
    constraintsDigest: collabConstraintsDigest(matched.constraints),
  };
};

const brokerForBinding = (binding, userId, controlRoot, capabilities = {}) => {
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
      capabilities,
      userId,
      approveStart: async ({ request }) => {
        const startScope = await approvedStartScope(binding, controlRoot, request);
        return startScope ? { approved: true, startScope } : { approved: false };
      },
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
    capabilities,
  };
};

const canonicalizeAdapterBinary = async (binding) => {
  const configured = binding.adapter?.binary;
  if (!configured) return;
  if (!path.isAbsolute(configured)) {
    hostFailure(
      'invalid_host_config',
      `${binding.id}.adapter.binary must be an absolute path`,
    );
  }
  const canonical = await realpath(configured).catch((error) => hostFailure(
    'invalid_host_config',
    `cannot resolve ${binding.id}.adapter.binary: ${error?.message || String(error)}`,
  ));
  const metadata = await stat(canonical);
  if (
    !metadata.isFile()
    || (process.platform !== 'win32' && (metadata.mode & 0o111) === 0)
  ) {
    hostFailure(
      'invalid_host_config',
      `${binding.id}.adapter.binary must resolve to an executable regular file`,
    );
  }
  if (
    typeof process.getuid === 'function'
    && metadata.uid !== currentUid()
    && metadata.uid !== 0
  ) {
    hostFailure(
      'invalid_host_config',
      `${binding.id}.adapter.binary must be owned by the current user or root`,
    );
  }
  if (process.platform !== 'win32' && (metadata.mode & 0o002) !== 0) {
    hostFailure(
      'invalid_host_config',
      `${binding.id}.adapter.binary must not be world-writable`,
    );
  }
  binding.adapter.binary = canonical;
};

const loadInstalledHostState = async ({ configPath, controlRoot = null } = {}) => {
  const requestedConfigPath = path.resolve(assertString(configPath, 'configPath'));
  const configInfo = await assertPrivateFile(requestedConfigPath, 'host config');
  if (configInfo.size > MAX_CONFIG_BYTES) {
    hostFailure('invalid_host_config', 'host config exceeds the size limit');
  }
  const configRealPath = await realpath(requestedConfigPath);
  let parsed;
  let rawConfig;
  try {
    rawConfig = await readFile(configRealPath, 'utf8');
    parsed = JSON.parse(rawConfig);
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
  for (const binding of config.bindings) {
    if (!binding.adapter) continue;
    await canonicalizeAdapterBinary(binding);
    const workspaceRoot = await realpath(path.resolve(binding.adapter.workspaceRoot))
      .catch((error) => hostFailure(
        'invalid_host_config',
        `cannot resolve ${binding.id}.adapter.workspaceRoot: ${error?.message || String(error)}`,
      ));
    const workspaceInfo = await stat(workspaceRoot);
    if (!workspaceInfo.isDirectory()) {
      hostFailure(
        'invalid_host_config',
        `${binding.id}.adapter.workspaceRoot must be a directory`,
      );
    }
    binding.adapter.workspaceRoot = workspaceRoot;
  }
  if (controlRoot !== null && await realpath(path.resolve(String(controlRoot))) !== canonicalRoot) {
    hostFailure('invalid_host_config', 'host config controlRoot does not match the requested root');
  }
  if (isInside(canonicalRoot, configRealPath)) {
    hostFailure('invalid_host_config', 'host config must be installed outside the controlRoot');
  }

  const key = await ensureHostKey(configRealPath);
  const configGeneration = `sha256:${createHash('sha256')
    .update('relay-collab-host-generation-v1\0')
    .update(rawConfig)
    .update('\0')
    .update(key)
    .digest('hex')}`;
  const tokens = new Map();
  for (const binding of config.bindings) {
    const token = brokerToken(key, config.version, canonicalRoot, binding);
    tokens.set(binding.id, token);
  }
  return {
    config,
    configPath: configRealPath,
    configGeneration,
    controlRoot: canonicalRoot,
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
  transports = new Map(),
  schedulerLimits = {},
  runtimeFactory = null,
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
  const installedAdapters = {};
  const capabilityByParticipant = new Map();
  for (const binding of state.config.bindings.filter((item) => item.role === 'participant')) {
    let adapter = adapters[binding.id]
      || adapters[binding.participantId]
      || adapters[binding.adapterId]
      || null;
    const install = binding.adapter;
    if (install) {
      const profile = install.profile;
      const profileAuthentication = String(
        profile.authentication?.status
        || profile.authentication
        || '',
      ).trim().toLowerCase();
      if (
        profile.status !== 'ready'
        || profile.verified !== true
        || profileAuthentication !== 'authenticated'
      ) {
        hostFailure(
          'adapter_capability_unavailable',
          `${binding.adapterId}: trusted profile must be ready, verified, and authenticated`,
        );
      }
    }
    let factoryInstall = false;
    if (!adapter && install) {
      const definition = OFFICIAL_ADAPTER_FACTORIES[install.factory];
      const profile = install.profile;
      try {
        // Programmatic transport bindings are keyed by canonical executable.
        // No entry in the private JSON profile can supply executable functions.
        const transport = transports.get(install.binary);
        adapter = definition.create({
          transportFactory: transport?.transportFactory,
          versionProbe: transport?.versionProbe,
          probeCommand: transport?.probeCommand,
          runCommand: transport?.runCommand,
          binary: install.binary,
          profile: structuredClone(profile),
          workspaceRoot: install.workspaceRoot,
          ...(install.permissionProfile
            ? { permissionProfile: install.permissionProfile }
            : {}),
        });
      } catch (error) {
        hostFailure(
          'adapter_capability_unavailable',
          `${binding.adapterId}: official adapter construction failed: ${
            error?.message || String(error)
          }`,
        );
      }
      factoryInstall = true;
    }
    if (install && !factoryInstall) {
      hostFailure(
        'adapter_capability_unavailable',
        `${binding.participantId}: installed adapters must be created by the configured core factory`,
      );
    }
    if (!adapter) {
      hostFailure(
        'adapter_install_required',
        `${binding.participantId}: production participants require an adapter install`,
      );
    }
    let probe;
    try {
      const probeAdapter = adapterOwnOperation(adapter, 'probe');
      probe = probeAdapter
        ? await probeAdapter.call(adapter, {
            runVerification: true,
            ...(factoryInstall
              ? {
                  profile: structuredClone(binding.adapter.profile),
                  workspaceRoot: binding.adapter.workspaceRoot,
                  ...(binding.adapter.permissionProfile
                    ? { permissionProfile: binding.adapter.permissionProfile }
                    : {}),
                }
              : {}),
          })
        : { status: 'capability_unavailable', message: 'adapter probe is unavailable' };
    } catch (error) {
      probe = {
        status: 'capability_unavailable',
        message: error?.message || String(error),
      };
    }
    const rawCapability = factoryInstall
      ? probe?.capability
      : probe?.capability || probe;
    const normalized = normalizeAdapterCapability(rawCapability);
    const ready = factoryInstall
      ? probe?.ok === true && probe?.status === 'ready'
      : probe?.status === 'ready' || probe?.verified === true;
    if (!ready || !normalized.ok || normalized.capability.verified !== true) {
      hostFailure(
        'adapter_capability_unavailable',
        `${binding.adapterId}: ${
          probe?.message
          || probe?.result?.message
          || normalized.receipt?.error?.message
          || 'measured capability verification is not ready'
        }`,
      );
    }
    if (adapter.adapterId !== binding.adapterId) {
      hostFailure(
        'adapter_capability_unavailable',
        `${binding.adapterId}: adapter reported adapterId ${
          adapter.adapterId || 'missing'
        }`,
      );
    }
    if (install) {
      assertMeasuredCapabilityMatches(
        normalized.capability,
        install.expectedCapability,
        binding.adapterId,
      );
    }
    const controllerCapability = restrictCapabilityOperations(
      normalized.capability,
      install?.expectedCapability?.operations || normalized.capability.operations,
    );
    const createRestrictedFacade = adapterOwnOperation(
      adapter,
      'createRestrictedFacade',
    );
    if (install && !createRestrictedFacade) {
      hostFailure(
        'adapter_capability_unavailable',
        `${binding.participantId}: core adapter factory did not provide a restricted facade`,
      );
    }
    if (install) {
      const definition = OFFICIAL_ADAPTER_FACTORIES[install.factory];
      const authority = registeredCollabAdapterAuthority(adapter);
      if (
        !authority
        || authority.kind !== definition.kind
        || authority.adapterId !== definition.adapterId
      ) {
        hostFailure(
          'adapter_capability_unavailable',
          `${binding.participantId}: adapter authority does not match the configured factory`,
        );
      }
    }
    installedAdapters[binding.participantId] = install
      ? createRestrictedFacade.call(adapter, controllerCapability.operations)
      : adapter;
    capabilityByParticipant.set(binding.participantId, {
      [binding.adapterId]: controllerCapability,
    });
  }
  const allCapabilities = Object.assign(
    {},
    ...capabilityByParticipant.values(),
  );
  const userByInitiator = new Map();
  for (const binding of state.config.bindings) {
    if (binding.role === 'initiator') userByInitiator.set(binding.id, binding.userId);
  }
  const brokers = state.config.bindings.map((binding) => {
    const capabilities = binding.role === 'participant'
      ? capabilityByParticipant.get(binding.participantId) || {}
      : binding.role === 'initiator'
        ? allCapabilities
        : {};
    const managed = binding.managedParticipantId
      ? state.config.bindings.find((item) => item.participantId === binding.managedParticipantId)
      : null;
    return {
      ...brokerForBinding(
        binding,
        userByInitiator.get(binding.id),
        state.controlRoot,
        capabilities,
      ),
      brokerToken: state.tokens.get(binding.id),
      ...(managed ? {
        managedInitiator: { adapterId: managed.adapterId, adapterBinding: managed.participantId },
      } : {}),
    };
  });
  return {
    controlRoot: state.controlRoot,
    hostConfigGeneration: state.configGeneration,
    brokers,
    adapters: installedAdapters,
    schedulerLimits,
    ...(typeof runtimeFactory === 'function' ? { runtimeFactory } : {}),
  };
};

export const startConfiguredCoordinator = async ({
  configPath,
  controlRoot = null,
  adapters = {},
  schedulerLimits = {},
  runtimeBaseDir = null,
  worktreeManager = null,
  runtimeFactory = null,
} = {}) => {
  const options = await loadConfiguredCoordinatorOptions({
    configPath,
    controlRoot,
    adapters,
    schedulerLimits,
    runtimeFactory,
  });
  const { startCoordinator } = await import('./coordinator.mjs');
  return startCoordinator({
    ...options,
    runtimeBaseDir,
    worktreeManager,
  });
};

const runBrokerCommand = async ({
  configPath,
  brokerId,
  command,
  runtimeBaseDir = null,
}) => {
  if (command.length === 0) {
    hostFailure('invalid_request', 'a command is required after --');
  }
  const state = await resolveBrokerToken({ configPath, brokerId });
  const binding = state.config.bindings.find((item) => item.id === brokerId);
  const previousConfigEnv = process.env[COLLAB_HOST_CONFIG_ENV];
  process.env[COLLAB_HOST_CONFIG_ENV] = state.configPath;
  try {
    const {
      DEFAULT_STARTUP_PROGRESS_WAIT_MS,
      callCoordinator,
      ensureCoordinator,
    } = await import('./coordinator.mjs');
    const endpoint = await ensureCoordinator(state.controlRoot, {
      runtimeBaseDir,
      timeoutMs: DEFAULT_STARTUP_PROGRESS_WAIT_MS,
    });
    const broker = await callCoordinator(state.controlRoot, {
      kind: 'broker_connect',
      brokerToken: state.token,
      hostConfigGeneration: state.configGeneration,
    }, {
      runtimeBaseDir,
      timeoutMs: 2_000,
    });
    if (!broker.ok) {
      if (broker.code === 'host_config_generation_mismatch') {
        hostFailure(
          broker.code,
          `${broker.message}; the active daemon was left running. Restart it explicitly before loading the rotated Host config.`,
        );
      }
      hostFailure(
        'configured_daemon_unavailable',
        `configured daemon rejected broker binding ${brokerId}`,
      );
    }
    try {
      if (endpoint.controlRoot !== state.controlRoot) {
        hostFailure('configured_daemon_unavailable', 'configured daemon root mismatch');
      }
    } finally {
      await callCoordinator(state.controlRoot, {
        kind: 'broker_disconnect',
        connectionToken: broker.connectionToken,
      }, {
        runtimeBaseDir,
        timeoutMs: 2_000,
      });
    }
  } finally {
    if (previousConfigEnv === undefined) delete process.env[COLLAB_HOST_CONFIG_ENV];
    else process.env[COLLAB_HOST_CONFIG_ENV] = previousConfigEnv;
  }
  const baseEnv = binding.role === 'participant'
    ? minimalAdapterEnvironment()
    : { ...process.env };
  for (const key of Object.keys(baseEnv)) {
    if (key.startsWith('RELAY_COLLAB_')) delete baseEnv[key];
  }
  const child = spawn(command[0], command.slice(1), {
    env: {
      ...baseEnv,
      RELAY_COLLAB_BROKER_TOKEN: state.token,
      [COLLAB_HOST_CONFIG_GENERATION_ENV]: state.configGeneration,
      [COLLAB_HOST_MANAGED_ENV]: '1',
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
        process.exitCode = await runBrokerCommand({
          ...args,
          runtimeBaseDir: args.runtimeBaseDir || null,
        });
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
