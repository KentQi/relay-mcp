import { readFileSync } from 'node:fs';

const original = JSON.parse(readFileSync(new URL('./legacy-tools-v1.json', import.meta.url), 'utf8')).tools;
const withReadOnly = structuredClone(original);
const start = withReadOnly.find(tool => tool.name === 'relay_session_start');
start.description += ' Use readOnly=true for review without cleanup or lease updates.';
start.inputSchema.properties.readOnly = { type: 'boolean' };

// T095 is reviewed independently. Select between two fixed contracts, never
// copy a description, type, required list or other field from the observed tool.
export const legacyToolsFor = tools => {
  const session = tools.find(tool => tool.name === 'relay_session_start');
  return Object.hasOwn(session?.inputSchema?.properties ?? {}, 'readOnly') ? withReadOnly : original;
};
