import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as container from '../../pool/vm/container.mjs';
import { jobRunArgs } from '../../pool/vm/run.mjs';

for (const [scenario, repo, present, expected, label = repo] of [
  ['repository image baked', 'SSFSKIM/MAWS', true, 'ci-kit-job/ssfskim-maws:latest'],
  ['repository without a baked declaration', 'SSFSKIM/ci-kit-sandbox', false, 'ci-kit-runner:latest'],
  ['launcher first, image predates repository images', 'SSFSKIM/MAWS', false, 'ci-kit-runner:latest'],
  ['image first, old launcher omits repository', undefined, true, 'ci-kit-runner:latest'],
  ['GCE metadata 404 from old launcher', null, true, 'ci-kit-runner:latest'],
  ['a normalized alias cannot use another repository image', 'SSFSKIM/tool-box', true, 'ci-kit-runner:latest', 'SSFSKIM/tool.box'],
  ['an unlabeled old image falls back to base', 'SSFSKIM/MAWS', true, 'ci-kit-runner:latest', ''],
  ['GitHub repository identity is case insensitive', 'SSFSKIM/MAWS', true, 'ci-kit-job/ssfskim-maws:latest', 'ssfskim/maws'],
]) {
  test(scenario, async () => {
    const calls = [], logs = [];
    const image = await container.selectJobImage(repo, { exec: async (cmd, args, options) => {
      calls.push([cmd, ...args]);
      assert.ok(options.timeout > 0);
      if (!present) throw new Error('No such image');
      return { stdout: `${label}\n` };
    }, log: message => logs.push(message) });
    assert.equal(image, expected);
    assert.ok(logs.some(line => line.startsWith(`job image ${expected}`)));
    if (repo && present && label?.toLowerCase() !== repo.toLowerCase()) assert.match(logs[0], /lacks matching CI_KIT_REPO/);
    assert.deepEqual(calls, repo ? [['docker', 'image', 'inspect', '--format', '{{index .Config.Labels "CI_KIT_REPO"}}', `ci-kit-job/${repo.toLowerCase().replace('/', '-')}:latest`]] : []);
    const args = jobRunArgs({ name: 'job', cpus: 2, image });
    assert.equal(args.at(-1), expected);
    assert.ok(!args.some(arg => arg.startsWith('CI_KIT_SETUP_HASH')), 'inherit hash from the selected image, not the host');
    assert.ok(!args.includes('--pull'), 'only baked local images are eligible');
  });
}

test('repository punctuation uses the same identity as the bake', async () => {
  const calls = [];
  assert.equal(await container.selectJobImage('Owner/Some.Repo_name', {
    exec: async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: 'Owner/Some.Repo_name' }; },
    log: () => {},
  }), 'ci-kit-job/owner-some-repo-name:latest');
  assert.deepEqual(calls, [['docker', 'image', 'inspect', '--format', '{{index .Config.Labels "CI_KIT_REPO"}}', 'ci-kit-job/owner-some-repo-name:latest']]);
});

for (const [scenario, repo, present, smoke, expected, label = repo] of [
  ['both deployed', 'SSFSKIM/MAWS', true, undefined, 'ci-kit-job/ssfskim-maws:latest'],
  ['image first', undefined, true, undefined, 'ci-kit-runner:latest'],
  ['launcher first', 'SSFSKIM/MAWS', false, undefined, 'ci-kit-runner:latest'],
  ['smoke', 'SSFSKIM/MAWS', true, { expectCpus: 2 }, 'ci-kit-runner:latest'],
  ['alias image', 'SSFSKIM/tool-box', true, undefined, 'ci-kit-runner:latest', 'SSFSKIM/tool.box'],
  ['unlabeled image', 'SSFSKIM/MAWS', true, undefined, 'ci-kit-runner:latest', ''],
]) {
  test(`EC2 container ${scenario}: lookup, log, start, attach and wait keep the selected image`, async () => {
    const calls = [];
    const result = await container.runContainer({ name: 'job', repo, jit: 'secret-jit', cpus: 2, smoke,
      log: message => calls.push(['log', message]), onStarted: async () => calls.push(['started']),
    }, {
      exec: async (cmd, args, options) => {
        calls.push([cmd, args]);
        if (args[0] === 'image') {
          if (!present) throw new Error('No such image');
          return { stdout: `${label}\n` };
        }
        if (args[0] === 'run') {
          assert.equal(args.at(-1), expected);
          // Only a job's own repository's seed is mounted, and never into a smoke container.
          assert.equal(args.includes(`/seeds/${repo}.git:/var/lib/ci-kit/seed.git:ro`), Boolean(repo && !smoke));
          assert.equal(options.env.CI_KIT_JIT, 'secret-jit');
          assert.ok(!args.includes('secret-jit'));
          return { stdout: 'container-id\n' };
        }
        assert.equal(args[0], 'wait');
        return { stdout: '7\n' };
      },
      runDocker: async args => { calls.push(['attach', args]); return { code: 0, out: 'output' }; },
      watch: (name, options) => { calls.push(['watch', name, options.log]); return async () => calls.push(['unwatch', name]); },
      seedFor: async (r) => { calls.push(['seed', r]); return r ? `/seeds/${r}.git` : null; },
    });
    assert.deepEqual(result, { code: 7, out: 'output' });
    assert.equal(calls.some(c => c[0] === 'seed'), !smoke);
    const runIndex = calls.findIndex(c => c[0] === 'docker' && c[1][0] === 'run');
    const logIndex = calls.findIndex(c => c[0] === 'log' && c[1].startsWith(`job image ${expected}`));
    assert.ok(logIndex >= 0 && logIndex < runIndex);
    if (repo && present && !smoke && label?.toLowerCase() !== repo.toLowerCase()) assert.match(calls[logIndex][1], /lacks matching CI_KIT_REPO/);
    assert.ok(calls.findIndex(c => c[0] === 'started') > runIndex);
    assert.ok(calls.findIndex(c => c[0] === 'attach') > runIndex);
    if (smoke || !repo) assert.ok(!calls.some(c => c[0] === 'docker' && c[1][0] === 'image'));
    // A job container's git transfers are watched from its start until Docker reports its exit; a smoke one's never.
    const watched = calls.filter(c => ['watch', 'unwatch'].includes(c[0]));
    if (smoke) assert.deepEqual(watched, []);
    else {
      assert.deepEqual(watched, [['watch', 'job', calls.find(c => c[0] === 'watch')[2]], ['unwatch', 'job']]);
      assert.ok(calls.findIndex(c => c[0] === 'watch') > runIndex);
      assert.ok(calls.findIndex(c => c[0] === 'unwatch') > calls.findIndex(c => c[0] === 'docker' && c[1][0] === 'wait'));
    }
  });
}

test('a job container\'s watchdog records reach the guest as they are made', async () => {
  const handed = [];
  const record = ['git watchdog: pid 1 (git-remote-https) in job: no io for 180 s', 'git watchdog 1: killed (SIGKILL)'];
  await container.runContainer({ name: 'job', jit: 'j', cpus: 2, log: () => {}, onStarted: async () => {},
    onGitRecord: (r) => handed.push(r) }, {
    exec: async (cmd, args) => ({ stdout: args[0] === 'wait' ? '0\n' : 'id\n' }),
    runDocker: async () => ({ code: 0, out: '' }),
    watch: (name, { onRecord }) => { onRecord(record); return async () => {}; },
  });
  assert.deepEqual(handed, [record]);
});
