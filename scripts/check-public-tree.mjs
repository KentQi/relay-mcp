#!/usr/bin/env node
// Run from the repository root. Check tracked and publishable files, not ignored local state.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const gitText = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
const files = [...new Set(listed)].filter(existsSync).sort();

const [gitDir, commonDir] = gitText('rev-parse', '--git-dir', '--git-common-dir').split('\n');
const linkedWorktree = resolve(gitDir) !== resolve(commonDir);
const controlFiles = new Set(['TASKS.md', 'LOG.md']);

const runtime = /^(?:\.relay\/(?!manifest\.json$)|\.superpowers\/|\.claude\/|\.zcode\/|\.v2c\/|out\/)/;
const privateFile = /(?:^|\/)(?:\.env(?:\..+)?|\.npmrc|\.DS_Store|id_(?:rsa|ed25519)|[^/]+\.(?:p12|pfx|pem|key)|[^/]+\.relay-bak-[^/]+)$/i;
const home = /(?:\/(?:Users|home)\/[^/\s]+\/|[A-Za-z]:\\Users\\[^\\\s]+\\|\/var\/folders\/[^/\s]+\/[^/\s]+\/)/i;
const textFile = /\.(?:md|txt|html|svg|json|jsonl|mjs|js|yml|yaml|sh|tpl|toml)$/i;
const plainText = new Set(['LICENSE', 'verify']);

// Decode blocked marker strings at runtime so the checker does not republish them.
const decode = (value) => Buffer.from(value, 'base64').toString('utf8');
const blockedGenerator = decode('YXJjaGlmeQ==');
const blockedPattern = new RegExp(
  [
    blockedGenerator,
    `data-${blockedGenerator}-`,
    `${blockedGenerator}-diagram`,
    `${blockedGenerator}-software-notices`,
    `${blockedGenerator}-relay-`,
    decode('ZXhwbGFpbmVyLXJlYWRlcg=='),
    decode('Y29sb3Bob24='),
    `${decode('54K55Liq')}\\s*${decode('U3Rhcg==')}`,
    decode('ZGF0YS1jb3B5LWVtYWlsPQ=='),
  ].join('|'),
  'i'
);

const originalDiagrams = new Set([
  'docs/diagrams/architecture.svg',
  'docs/diagrams/workflow.svg',
]);
const report = (location, why) => {
  console.error(`${location} — ${why}`);
  process.exitCode = 1;
};

for (const file of files) {
  if (runtime.test(file) || privateFile.test(file)) report(file, 'local runtime or private file');
  if (file.toLowerCase().includes(blockedGenerator)) {
    report(file, 'remove third-party generator names from published paths');
  }

  const isText = textFile.test(file) || plainText.has(file);
  if (!isText) continue;
  const content = readFileSync(file, 'utf8');
  if (content.includes('\0')) continue;

  const skipBrandScan = linkedWorktree && controlFiles.has(file);
  if (!skipBrandScan && blockedPattern.test(content)) {
    report(file, 'remove third-party generator traces and feedback controls before publishing');
  }

  if (file === 'docs/index.html') {
    const title = content.match(/<title>([^<]*)<\/title>/i)?.[1] ?? '';
    if (!/^relay-mcp\b/i.test(title)) report(file, 'homepage title must start with relay-mcp');
    for (const [, href] of content.matchAll(/<a\s[^>]*?\bhref=["']([^"']+)["']/gi)) {
      if (!/^(?:#|https:\/\/github\.com\/KentQi\/relay-mcp(?:[/?#]|$))/i.test(href)) {
        report(file, 'homepage links must point to relay-mcp or a section on the page');
        break;
      }
    }
  }

  if (/\.(?:md|txt|html|svg)$/i.test(file)) {
    for (const [index, line] of content.split('\n').entries()) {
      if (home.test(line)) report(`${file}:${index + 1}`, 'use a repository-relative path or $HOME');
    }
  }
}

for (const file of files.filter((item) => item.startsWith('docs/diagrams/'))) {
  if (!originalDiagrams.has(file)) {
    report(file, 'keep only project-authored diagram SVGs in docs/diagrams');
  }
}

for (const file of originalDiagrams) {
  if (!files.includes(file)) {
    report(file, 'required project-authored diagram is missing');
    continue;
  }
  const content = readFileSync(file, 'utf8');
  if (!content.includes('data-relay-diagram="original"')) {
    report(file, 'diagram must keep the project-authored marker');
  }
  if (/<script\b|@font-face|<foreignObject\b|<iframe\b|<object\b|<embed\b|<metadata\b/i.test(content)) {
    report(file, 'diagram must not embed scripts, fonts, external documents, or generator metadata');
  }
}

const noticeFile = 'docs/legal/THIRD_PARTY_NOTICES.txt';
if (!files.includes(noticeFile)) {
  report(noticeFile, 'document the project-authored status of published assets');
} else {
  const notices = readFileSync(noticeFile, 'utf8');
  if (!/No third-party documentation assets/i.test(notices) || blockedPattern.test(notices)) {
    report(noticeFile, 'keep an accurate project-authored asset statement');
  }
}

if (!process.exitCode) console.log(`Public tree check passed for ${files.length} publishable files`);
