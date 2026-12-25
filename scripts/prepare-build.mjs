// prepare: build for installs. GitHub (git) installs run `prepare` in a
// fresh clone where devDependencies are not installed, so `tsc` is missing
// and `npm run build` fails. When TypeScript is absent, fetch the pinned
// devDependency version (--no-save, build-time only) and then build; when
// it is present (local clone installs), just build. Zero runtime deps.
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const npmBin = isWin ? 'npm.cmd' : 'npm';

function run(args) {
  const result = spawnSync(npmBin, args, {
    cwd: root,
    stdio: 'inherit',
    shell: isWin,
  });
  if (result.error) {
    console.error(`prepare-build: failed to run ${args.join(' ')}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!existsSync(path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'))) {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const range = String(pkg.devDependencies?.typescript || '5.7.3');
  const pin = range.match(/\d+\.\d+\.\d+/)?.[0] || range;
  run(['install', '--no-save', '--ignore-scripts', `typescript@${pin}`]);
}

run(['run', 'build']);
