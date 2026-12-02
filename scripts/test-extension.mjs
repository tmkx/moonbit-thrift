import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const root = fileURLToPath(new URL('../', import.meta.url));
// Keep macOS Unix socket paths below the OS limit when TMPDIR is long.
const profile = await mkdtemp(join(tmpdir(), 'mbt-'));
let executable = process.env.VSCODE_EXECUTABLE_PATH;
if (!executable && process.platform === 'darwin') {
  for (const binary of ['Code', 'Electron']) {
    const installed = `/Applications/Visual Studio Code.app/Contents/MacOS/${binary}`;
    try { await access(installed); executable = installed; break; } catch { /* Try the next app layout. */ }
  }
}
try {
  const workspace = join(profile, 'workspace');
  await mkdir(workspace);
  await runTests({
    vscodeExecutablePath: executable,
    extensionDevelopmentPath: root,
    extensionTestsPath: join(root, 'tests/extension-host/suite.cjs'),
    launchArgs: [
      workspace,
      '--user-data-dir', join(profile, 'user-data'),
      '--extensions-dir', join(profile, 'extensions'),
      '--disable-extensions',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-workspace-trust',
    ],
  });
} finally {
  await rm(profile, { recursive: true, force: true });
}
