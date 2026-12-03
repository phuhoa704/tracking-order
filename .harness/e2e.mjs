// Runs the globally installed Playwright (not a project dependency).
// Usage: node .harness/e2e.mjs <playwright test args...>. Sets NODE_PATH so configs can import @playwright/test.
import { spawnSync, execSync } from 'node:child_process';
import path from 'node:path';

const root = execSync('npm root -g', { encoding: 'utf8' }).trim();
const env = { ...process.env, NODE_PATH: [root, process.env.NODE_PATH].filter(Boolean).join(path.delimiter) };
const r = spawnSync('playwright', ['test', ...process.argv.slice(2)], { stdio: 'inherit', shell: true, env });
process.exit(r.status ?? 1);
