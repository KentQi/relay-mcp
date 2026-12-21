#!/usr/bin/env node
// Run from the repository root. Check the files Git will publish, not ignored local work.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const runtime = /^(?:\.relay\/(?!manifest\.json$)|\.archify\/|\.superpowers\/|\.claude\/|\.zcode\/|\.v2c\/|out\/)/;
const privateFile = /(?:^|\/)(?:\.env(?:\..+)?|\.npmrc|\.DS_Store|id_(?:rsa|ed25519)|[^/]+\.(?:p12|pfx|pem|key)|[^/]+\.relay-bak-[^/]+)$/i;
const home = /(?:\/(?:Users|home)\/[^/\s]+\/|[A-Za-z]:\\Users\\[^\\\s]+\\|\/var\/folders\/[^/\s]+\/[^/\s]+\/)/i;
const report = (location, why) => {
  console.error(`${location} — ${why}`);
  process.exitCode = 1;
};

for (const file of files) {
  if (runtime.test(file) || privateFile.test(file)) report(file, 'local runtime or private file');
  if (!/\.(?:md|txt|html|svg)$/i.test(file)) continue;
  const content = readFileSync(file, 'utf8');
  if (file === 'docs/index.html') {
    // Homepage is project-authored; generated diagram notices live in their own assets.
    const title = content.match(/<title>([^<]*)<\/title>/i)?.[1] ?? '';
    if (
      !/^relay-mcp\b/i.test(title)
      || /archify|data-archify-|explainer-reader|colophon|点个\s*Star|data-copy-email=/i.test(content)
    ) {
      report(file, 'remove generator branding and feedback controls before publishing');
    }
    for (const [, href] of content.matchAll(/<a\s[^>]*?\bhref=["']([^"']+)["']/gi)) {
      if (!/^(?:#|https:\/\/github\.com\/KentQi\/relay-mcp(?:[/?#]|$))/i.test(href)) {
        report(file, 'homepage links must point to relay-mcp or a section on the page');
        break;
      }
    }
  }
  const lines = content.split('\n');
  for (const [i, line] of lines.entries()) {
    if (home.test(line)) report(`${file}:${i + 1}`, 'use a repository-relative path or $HOME');
  }
}
if (files.includes('docs/legal/THIRD_PARTY_NOTICES.txt')) {
  const notices = readFileSync('docs/legal/THIRD_PARTY_NOTICES.txt', 'utf8');
  if (!/archify/i.test(notices) || !/SIL Open Font License/i.test(notices)) {
    report('docs/legal/THIRD_PARTY_NOTICES.txt', 'retain generator and font notices for the diagram assets');
  }
}
if (!process.exitCode) console.log(`Public tree check passed for ${files.length} tracked files`);
