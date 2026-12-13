import { gitRun as rawGitRun } from '../../util.mjs';

export const LITERAL_GIT_ENV = Object.freeze({
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_OPTIONAL_LOCKS: '0',
});

export const NO_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';
export const NULL_CONFIG_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

const rawLiteralGitOptions = {
  __gitOpts: true,
  env: {
    ...LITERAL_GIT_ENV,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: NULL_CONFIG_PATH,
  },
};

export const trustedGitEnvironment = (
  extra = {},
  { literalLast = false } = {},
) => ({
  ...process.env,
  ...(literalLast ? extra : LITERAL_GIT_ENV),
  ...(literalLast ? LITERAL_GIT_ENV : extra),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: NULL_CONFIG_PATH,
});

export const disabledFilterArgs = async (root) => {
  const configured = await rawGitRun(
    root,
    'config',
    '--local',
    '--name-only',
    '--get-regexp',
    '^filter\\..*\\.(clean|smudge|process)$',
    rawLiteralGitOptions,
  );
  if (!configured.ok) return [];
  const drivers = new Set();
  for (const key of configured.stdout.split('\n').map((line) => line.trim()).filter(Boolean)) {
    const match = key.match(/^filter\.(.+)\.(?:clean|smudge|process)$/);
    if (match) drivers.add(match[1]);
  }
  return [...drivers].flatMap((driver) => [
    '-c', `filter.${driver}.clean=`,
    '-c', `filter.${driver}.smudge=`,
    '-c', `filter.${driver}.process=`,
    '-c', `filter.${driver}.required=false`,
  ]);
};

export const trustedGitArgs = async (root) => [
  '-c', `core.hooksPath=${NO_HOOKS_PATH}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', `core.attributesFile=${NULL_CONFIG_PATH}`,
  '-c', 'submodule.recurse=false',
  '-c', 'diff.external=',
  ...await disabledFilterArgs(root),
];

export const trustedGitRun = async (root, ...input) => {
  const args = [...input];
  const options = args.at(-1)?.__gitOpts === true ? args.pop() : {};
  return rawGitRun(
    root,
    ...await trustedGitArgs(root),
    ...args,
    {
      ...options,
      __gitOpts: true,
      env: {
        ...process.env,
        ...(options.env || {}),
        ...LITERAL_GIT_ENV,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: NULL_CONFIG_PATH,
      },
    },
  );
};
