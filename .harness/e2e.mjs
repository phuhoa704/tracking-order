// Runs the globally installed Playwright (not a project dependency).
// Usage: node .harness/e2e.mjs <playwright test args...>. Sets NODE_PATH so configs can import @playwright/test.
// Strips the POSIX single quotes the harness adds around files (cmd.exe passes them on literally).
import { spawnSync, execSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

const root = execSync('npm root -g', { encoding: 'utf8' }).trim();
const env = { ...process.env, NODE_PATH: [root, process.env.NODE_PATH].filter(Boolean).join(path.delimiter) };
// Playwright reads file arguments as regular expressions: backslashes in Windows paths would never match.
const args = process.argv.slice(2).map((a) => a.replace(/^'(.*)'$/, '$1')).map((a) => (fs.existsSync(a) ? a.replace(/\\/g, '/') : a));
const r = spawnSync('playwright', ['test', ...args], { stdio: 'inherit', shell: true, env });
process.exit(r.status ?? 1);
