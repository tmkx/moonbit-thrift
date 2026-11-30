import { spawnSync } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const result = spawnSync('moon', ['build', '--target', 'js', '--release', '--deny-warn', '--output-json'], {
  cwd: root,
  encoding: 'utf8',
});
if (result.error || result.status !== 0) {
  process.stderr.write(result.stderr ?? '');
  process.stderr.write(result.stdout ?? '');
  throw result.error ?? new Error(`MoonBit build exited with ${result.status}`);
}
const artifacts = result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
const bridge = artifacts.find((item) => item.$message_type === 'artifact' && item.package === 'tmkx/moonbit-thrift/bridge');
if (!bridge) throw new Error('The MoonBit build did not produce the bridge artifact.');
await mkdir(new URL('../.build/', import.meta.url), { recursive: true });
await copyFile(bridge.path, new URL('../.build/thrift-core.mjs', import.meta.url));
process.stdout.write('Built MoonBit Thrift core.\n');
