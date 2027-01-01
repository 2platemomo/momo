import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

let commit = process.env.CF_PAGES_COMMIT_SHA || process.env.GITHUB_SHA || '';
if (!commit) {
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    commit = '';
  }
}
writeFileSync('dist/build-info.json', JSON.stringify({ commit: /^[a-f0-9]{40}$/i.test(commit) ? commit : null }) + '\n');
