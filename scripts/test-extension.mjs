import { execFile } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';

const root = fileURLToPath(new URL('../', import.meta.url));
const vsix = join(root, 'dist', 'moonbit-thrift.vsix');
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
await access(vsix);
// Keep macOS Unix socket paths below the OS limit when TMPDIR is long.
const profile = await mkdtemp(join(tmpdir(), 'mbt-'));
try {
  const version = process.env.VSCODE_TEST_VERSION;
  let executable = process.env.VSCODE_EXECUTABLE_PATH;
  if (!executable && !version && process.platform === 'darwin') {
    for (const binary of ['Code', 'Electron']) {
      const installed = `/Applications/Visual Studio Code.app/Contents/MacOS/${binary}`;
      try { await access(installed); executable = installed; break; } catch { /* Try the next app layout. */ }
    }
  }
  executable ??= await downloadAndUnzipVSCode({ version: version ?? 'stable' });
  const extensions = join(profile, 'extensions');
  const profileArgs = ['--user-data-dir', join(profile, 'user-data'), '--extensions-dir', extensions];
  const installArgs = [...profileArgs, '--install-extension', vsix];
  const run = promisify(execFile);
  if (process.platform === 'win32') {
    // code.cmd invokes Code.exe in Node mode. Use the same entry point without a shell.
    await run(executable, [join(dirname(executable), 'resources', 'app', 'out', 'cli.js'), ...installArgs], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
  } else {
    const [cli] = resolveCliArgsFromVSCodeExecutablePath(executable, { reuseMachineInstall: true });
    await run(cli, installArgs);
  }

  const workspace = join(profile, 'workspace');
  // The VS Code runner needs a development extension for the test entry point.
  const harness = join(profile, 'harness');
  await Promise.all([mkdir(workspace), mkdir(harness)]);
  const suite = join(harness, 'suite.cjs');
  await Promise.all([
    writeFile(join(harness, 'package.json'), JSON.stringify({
      name: 'moonbit-thrift-test-harness', publisher: 'test', version: '0.0.0', engines: manifest.engines,
    })),
    copyFile(join(root, 'tests/extension-host/suite.cjs'), suite),
  ]);
  await runTests({
    vscodeExecutablePath: executable,
    extensionDevelopmentPath: harness,
    extensionTestsPath: suite,
    extensionTestsEnv: { MOONBIT_THRIFT_TEST_EXTENSIONS: extensions, MOONBIT_THRIFT_TEST_VERSION: manifest.version },
    launchArgs: [workspace, ...profileArgs],
  });
} finally {
  await rm(profile, { recursive: true, force: true });
}
