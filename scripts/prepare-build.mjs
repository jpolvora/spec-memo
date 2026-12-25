// prepare: build for installs. GitHub (git) installs run `prepare` in a
// fresh clone where devDependencies are not installed, so `tsc` is missing
// and `npm run build` fails. When TypeScript is absent, install the pinned
// devDependency tree inside the clone, build, then remove the installed
// tree and restore lockfiles so the clone pacote packs contains only the
// built `dist/` added. When TypeScript is present (local installs), just
// build. Zero runtime deps: the fallback tree is build-time only.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const npmBin = isWin ? 'npm.cmd' : 'npm';

// Pacote leaks the target install prefix as npm_config_prefix into
// prepare scripts; strip npm_config_* so installs land in this package.
const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) {
  if (key.startsWith('npm_config_')) delete cleanEnv[key];
}

function run(bin, args) {
  const result = spawnSync(bin, args, {
    cwd: root,
    env: cleanEnv,
    stdio: 'inherit',
    shell: isWin,
  });
  if (result.error) {
    console.error(`prepare-build: failed to run ${bin} ${args.join(' ')}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (existsSync(path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'))) {
  run(npmBin, ['run', 'build']);
} else {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const range = String(pkg.devDependencies?.typescript || '5.7.3');
  const pin = range.match(/\d+\.\d+\.\d+/)?.[0] || range;
  run(npmBin, ['install', '--no-save', '--ignore-scripts', '--prefix', root, `typescript@${pin}`]);
  run(npmBin, ['run', 'build']);
  rmSync(path.join(root, 'node_modules'), { recursive: true, force: true });
  spawnSync('git', ['-C', root, 'checkout', '--', 'package.json', 'package-lock.json'], {
    env: cleanEnv,
    stdio: 'ignore',
  });
}
