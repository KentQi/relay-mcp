import * as moduleHooks from 'node:module';

const WORKTREES_URL = new URL(
  '../../../src/engines/collab/worktrees.mjs',
  import.meta.url,
).href;
const EXECUTION_FENCE_URL = new URL(
  '../../../src/engines/collab/execution-fence.mjs',
  import.meta.url,
).href;
const SYNTHETIC_FENCE_URL = new URL(
  './synthetic-execution-fence.mjs',
  import.meta.url,
).href;
const syntheticExecutionFenceWorktreesUrl = new URL(WORKTREES_URL);
syntheticExecutionFenceWorktreesUrl.searchParams.set(
  'execution-fence',
  'synthetic',
);
const STORE_URL = new URL(
  '../../../src/engines/collab/store.mjs',
  import.meta.url,
).href;
const WINDOWS_PRIVATE_MODE_FS_URL = new URL(
  './windows-private-mode-fs-promises.mjs',
  import.meta.url,
).href;

const redirect = (resolved, context, syntheticOnly = false) => {
  if (
    (
      context.parentURL === syntheticExecutionFenceWorktreesUrl.href
      || (!syntheticOnly && context.parentURL === WORKTREES_URL)
    )
    && resolved.url === EXECUTION_FENCE_URL
  ) {
    return { ...resolved, url: SYNTHETIC_FENCE_URL, shortCircuit: true };
  }
  if (
    !syntheticOnly
    && process.platform === 'win32'
    && context.parentURL === STORE_URL
    && resolved.url === 'node:fs/promises'
  ) {
    return { ...resolved, url: WINDOWS_PRIVATE_MODE_FS_URL, shortCircuit: true };
  }
  return resolved;
};

// Node 22.15+ can register this synchronously through module.registerHooks().
export const resolveBoundaryModule = (specifier, context, nextResolve) =>
  redirect(nextResolve(specifier, context), context);

// Node 22.0-22.14 use module.register() with this asynchronous loader hook.
const syntheticOnly = new URL(import.meta.url).searchParams.get('scope') === 'synthetic';

export async function resolve(specifier, context, nextResolve) {
  return redirect(await nextResolve(specifier, context), context, syntheticOnly);
}

let syntheticFencedWorktrees;
export const loadSyntheticFencedWorktrees = () => {
  if (!syntheticFencedWorktrees) {
    if (typeof moduleHooks.registerHooks === 'function') {
      moduleHooks.registerHooks({
        resolve: (specifier, context, nextResolve) => (
          redirect(nextResolve(specifier, context), context, true)
        ),
      });
    } else {
      moduleHooks.register(new URL('?scope=synthetic', import.meta.url), import.meta.url);
    }
    syntheticFencedWorktrees = import(syntheticExecutionFenceWorktreesUrl);
  }
  return syntheticFencedWorktrees;
};
