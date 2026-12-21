import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

// Security and performance review M2: the deploy key's forced command allows only fixed release steps.
const gate = resolve('infra/staging/bin/laila26-ssh-gate');
const sha = 'b'.repeat(40);
function run(request, input = '') {
  const root = mkdtempSync(join(tmpdir(), 'bm-gate-'));
  const bin = join(root, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  // A fake sudo records what would run as root instead of running it.
  writeFileSync(join(bin, 'sudo'), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$HOME/sudo.log"\n', { mode: 0o755 });
  writeFileSync(join(bin, 'logger'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  const result = spawnSync('bash', [gate], { input, encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, SSH_ORIGINAL_COMMAND: request } });
  const read = (name) => { try { return readFileSync(join(root, name), 'utf8'); } catch { return null; } };
  const out = { status: result.status, sudo: read('sudo.log'), staged: read('laila26-release.new'), stdout: result.stdout };
  rmSync(root, { recursive: true, force: true });
  return out;
}

test('allows the release helper steps with a full commit', () => {
  for (const step of ['receive', 'status', 'recovery-status', 'backup', 'prune', 'build', 'preflight', 'deploy', 'health']) {
    const result = run(`sudo -n /usr/local/sbin/laila26-release ${step} ${sha}`);
    assert.equal(result.status, 0, step);
    assert.equal(result.sudo, `-n /usr/local/sbin/laila26-release ${step} ${sha}\n`);
  }
  assert.equal(run(`sudo -n /usr/local/sbin/laila26-release verify-backup ${sha} 20261221T010203Z-abc`).sudo,
    `-n /usr/local/sbin/laila26-release verify-backup ${sha} 20261221T010203Z-abc\n`);
});

test('stages an upload in the home folder only', () => {
  const result = run('stage laila26-release', '#!/usr/bin/env bash\necho synthetic\n');
  assert.equal(result.status, 0);
  assert.equal(result.staged, '#!/usr/bin/env bash\necho synthetic\n');
  assert.match(result.stdout, /laila26-release\.new/u);
});

test('refuses everything else', () => {
  for (const request of ['', 'bash -s', 'id', 'probe; id', `sudo -n /usr/local/sbin/laila26-release deploy ${sha}; id`,
    `sudo -n /usr/local/sbin/laila26-release deploy ${sha.slice(1)}`, `sudo -n /usr/local/sbin/laila26-release shell ${sha}`,
    `sudo -n /usr/local/sbin/laila26-release verify-backup ${sha} ../../etc`, `sudo -n /usr/local/sbin/laila26-release deploy ${sha}\nid`,
    'stage ../../.ssh/authorized_keys', 'cat > laila26-release.new && chmod 0644 laila26-release.new && sha256sum laila26-release.new']) {
    const result = run(request);
    assert.equal(result.status, 126, JSON.stringify(request));
    assert.equal(result.sudo, null, JSON.stringify(request));
  }
});
