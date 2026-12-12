import assert from 'node:assert/strict';

export const expandScript = (scripts, name, stack = []) => {
  assert.ok(scripts[name], `missing package script: ${name}`);
  assert.ok(!stack.includes(name), `recursive package script: ${[...stack, name].join(' -> ')}`);
  return scripts[name].split(' && ').flatMap((part) => {
    const invocation = /^npm run ([\w:-]+)$/.exec(part.trim());
    return invocation === null
      ? [part.trim()]
      : expandScript(scripts, invocation[1], [...stack, name]);
  });
};
