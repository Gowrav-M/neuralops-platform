import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const source = 'https://github.com/kubernetes-sigs/controller-tools/releases/download/envtest-v1.34.0/envtest-v1.34.0-linux-amd64.tar.gz';
const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = join(root, 'tests', 'fixtures');
const temp = await mkdtemp(join(tmpdir(), 'neuralops-envtest-'));
const archive = join(temp, 'envtest.tgz');

const context = join(temp, 'image-context');
const requirements = join(context, 'requirements.txt');
const imageId = join(temp, 'image-id');

function run(program, args, input) {
  const result = spawnSync(program, args, { input, stdio: [input ? 'pipe' : 'ignore', 'inherit', 'inherit'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(program + ' exited with ' + (result.signal || result.status));
}

try {
  await mkdir(context);
  await copyFile(join(root, 'backend', 'requirements.txt'), requirements);
  run('docker', ['build', '--platform', 'linux/amd64', '--iidfile', imageId,
    '--file', join(fixture, 'kubernetes-scale.Dockerfile'), context]);
  const image = (await readFile(imageId, 'utf8')).trim();
  run(process.platform === 'win32' ? 'curl.exe' : 'curl',
    ['--fail', '--show-error', '--silent', '--location', '--max-time', '300', '--output', archive, source]);
  // Normalize possible Windows checkout line endings before passing this script to bash.
  const script = (await readFile(join(fixture, 'kubernetes-scale-envtest.sh'), 'utf8')).replaceAll('\r\n', '\n');
  run('docker', [
    'run', '--rm', '-i', '--platform', 'linux/amd64', '--network', 'none',
    '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt=no-new-privileges',
    '--read-only', '--memory', '2g', '--cpus', '2', '--pids-limit', '160',
    '--tmpfs', '/tmp:rw,exec,size=600m,mode=1777',
    '--tmpfs', '/suite/backend/data:rw,noexec,size=32m,mode=0700,uid=1000,gid=1000',
    '--mount', 'type=bind,source=' + archive + ',target=/fixture/envtest.tgz,readonly',
    '--mount', 'type=bind,source=' + join(root, 'backend', 'app') + ',target=/suite/backend/app,readonly',
    '--mount', 'type=bind,source=' + join(root, 'sdk', 'javascript') + ',target=/suite/sdk/javascript,readonly',
    '--mount', 'type=bind,source=' + join(fixture, 'kubernetes-scale-envtest.mjs') + ',target=/suite/tests/fixtures/kubernetes-scale-envtest.mjs,readonly',
    image, 'bash', '-s',
  ], script);
} finally {
  await rm(imageId, { force: true });
  await rm(requirements, { force: true });
  await rmdir(context);
  await rm(archive, { force: true });

  await rmdir(temp);
}