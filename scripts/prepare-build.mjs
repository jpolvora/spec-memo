// prepare: build for installs. GitHub (git) installs run `prepare` in a
// fresh clone where devDependencies are not installed, so `tsc` is missing
// and `npm run build` fails. When TypeScript is absent, fetch it through
// npx's cache (outside the package tree, so the clone pacote packs stays
// clean) at the pinned devDependency version and build with it; when it
// is present (local clone installs), just build. Zero runtime deps.
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const npmBin = isWin ? 'npm.cmd' : 'npm';

// Pacote leaks the target install prefix as npm_config_prefix into
// prepare scripts; strip npm_config_* so tooling stays in this package.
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
  run(npmBin, ['exec', '--yes', `--package=typescript@${pin}`, '--', 'tsc']);
  run(process.execPath, [path.join('scripts', 'copy-wiki-template.mjs')]);
}
