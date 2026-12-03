// Runs the API's Jest on the given test files.
// The harness wraps each file in POSIX single quotes; cmd.exe (Windows) passes them on literally, so strip them.
import { spawnSync } from 'node:child_process';

const files = process.argv.slice(2).map((a) => a.replace(/^'(.*)'$/, '$1'));
const r = spawnSync('pnpm', ['--filter', '@oms/api', 'exec', 'jest', ...files], { stdio: 'inherit', shell: true });
process.exit(r.status ?? 1);
