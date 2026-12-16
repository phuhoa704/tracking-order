// Runs the API's Jest on the given test files.
// The harness wraps each file in POSIX single quotes; cmd.exe (Windows) passes them on literally, so strip them.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

// Jest reads file arguments as regular expressions: backslashes in Windows paths would never match.
const files = process.argv.slice(2).map((a) => a.replace(/^'(.*)'$/, '$1')).map((a) => (fs.existsSync(a) ? a.replace(/\\/g, '/') : a));
const r = spawnSync('pnpm', ['--filter', '@oms/api', 'exec', 'jest', '--maxWorkers=2', ...files], { stdio: 'inherit', shell: true });
process.exit(r.status ?? 1);
