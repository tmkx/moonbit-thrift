import { build } from 'esbuild';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const bundles = await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: ['extension/src/extension.ts'],
    outfile: 'dist/extension.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    sourcemap: true,
    metafile: true,
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['extension/src/server.ts'],
    outfile: 'dist/server.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: true,
    metafile: true,
  }),
]);

const packages = new Set();
for (const bundle of bundles) {
  for (const input of Object.keys(bundle.metafile.inputs)) {
    const index = input.lastIndexOf('node_modules/');
    if (index < 0) continue;
    const parts = input.slice(index + 'node_modules/'.length).split('/');
    const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    packages.add(input.slice(0, index) + 'node_modules/' + name);
  }
}
const notices = [
  'Third-party software bundled with MoonBit Thrift.\n',
  'MoonBit standard library (moonbitlang/core)\nCopyright International Digital Economy Academy\nLicense: Apache-2.0\n',
  await readFile(join(root, 'licenses/moonbit-core.txt'), 'utf8'),
];
for (const packagePath of [...packages].sort()) {
  const directory = join(root, packagePath);
  const metadata = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  notices.push(`\n${metadata.name}@${metadata.version}\nLicense: ${metadata.license}\n`);
  const files = (await readdir(directory)).filter((name) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(name));
  if (!files.length) throw new Error(`No license file found for bundled dependency ${metadata.name}.`);
  for (const file of files.sort()) notices.push(await readFile(join(directory, file), 'utf8'));
}
await writeFile(join(root, 'dist/THIRD_PARTY_NOTICES.txt'), notices.join('\n'));
process.stdout.write('Built VS Code extension and language server.\n');
