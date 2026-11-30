import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const source = 'https://github.com/kubernetes-sigs/controller-tools/releases/download/envtest-v1.34.0/envtest-v1.34.0-linux-amd64.tar.gz';
const image = 'node:22-bookworm@sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e';
const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = join(root, 'tests', 'fixtures');
const temp = await mkdtemp(join(tmpdir(), 'neuralops-envtest-'));
const archive = join(temp, 'envtest.tgz');

function run(program, args, input) {
  const result = spawnSync(program, args, { input, stdio: [input ? 'pipe' : 'ignore', 'inherit', 'inherit'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(program + ' exited with ' + (result.signal || result.status));
}

try {
  run(process.platform === 'win32' ? 'curl.exe' : 'curl',
    ['--fail', '--show-error', '--silent', '--location', '--max-time', '300', '--output', archive, source]);
  // Normalize possible Windows checkout line endings before passing this script to bash.
  const script = (await readFile(join(fixture, 'kubernetes-scale-envtest.sh'), 'utf8')).replaceAll('\r\n', '\n');
  run('docker', [
    'run', '--rm', '-i', '--platform', 'linux/amd64', '--network', 'none',
    '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt=no-new-privileges',
    '--read-only', '--memory', '2g', '--cpus', '2', '--pids-limit', '160',
    '--tmpfs', '/tmp:rw,exec,size=600m,mode=1777',
    '--mount', 'type=bind,source=' + archive + ',target=/fixture/envtest.tgz,readonly',
    '--mount', 'type=bind,source=' + join(root, 'sdk', 'javascript') + ',target=/suite/sdk/javascript,readonly',
    '--mount', 'type=bind,source=' + join(fixture, 'kubernetes-scale-envtest.mjs') + ',target=/suite/tests/fixtures/kubernetes-scale-envtest.mjs,readonly',
    image, 'bash', '-s',
  ], script);
} finally {
  // Only the single temporary archive and private directory created above are removed.
  await rm(archive, { force: true });

  await rmdir(temp);
}