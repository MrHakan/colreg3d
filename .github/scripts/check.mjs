import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const files = ['sw.js', ...['js', 'tests', '.github/scripts'].flatMap((directory) =>
  readdirSync(directory).filter((name) => /\.(m?js)$/.test(name)).map((name) => `${directory}/${name}`))];
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`Syntax checked ${files.length} modules.`);
