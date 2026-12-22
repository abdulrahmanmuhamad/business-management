import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bm-staging-status-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['bin', 'evidence', 'backups', 'receipts']) mkdirSync(join(root, dir));
  for (const file of ['status.sh', 'recovery-status.sh']) {
    copyFileSync(resolve('infra/staging/bin', file), join(root, file));
    chmodSync(join(root, file), 0o644);
  }
  // Isolate host credentials, Docker and systemd. Run the actual archived status
  // and recovery scripts; only their environmental boundary is replaced.
  writeFileSync(join(root, 'common.sh'), `
SCRIPT_DIR="$(cd -- "$(dirname -- "\${BASH_SOURCE[0]}")" && pwd -P)"
DEPLOYMENT_FILE="$SCRIPT_DIR/profile.env"
BACKUP_RECEIPTS="$SCRIPT_DIR/receipts"
require_files() { :; }
env_value() {
  case "$2" in
    BM_EVIDENCE_HOST_PATH) echo "$SCRIPT_DIR/evidence" ;;
    BM_BACKUP_HOST_PATH) echo "$SCRIPT_DIR/backups" ;;
    *) return 1 ;;
  esac
}
compose() {
  printf '%s\\n' "$*" >> "$SCRIPT_DIR/compose.calls"
  if [ "\${BM_TEST_FAIL_MIGRATION:-}" = true ] && [ "$1" = run ]; then return 42; fi
}
`);
  writeFileSync(join(root, 'bin/systemctl'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
  return root;
}

test('archived status runs a non-executable recovery report through Bash', t => {
  const root = fixture(t);
  const result = spawnSync('bash', [join(root, 'status.sh')], {
    encoding: 'utf8', env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Container status, evidence readability and read-only migration head verified/);
  assert.match(result.stdout, /Recovery position report \(read-only\)/);
  assert.match(result.stdout, /NOT installed \(no scheduled run exists\)/);
  assert.match(result.stdout, /Total sets: 0/);
  assert.equal(readFileSync(join(root, 'compose.calls'), 'utf8'), 'ps\nrun --rm --no-deps migration-status\n');
});

test('status preserves a recovery failure instead of reporting successful completion', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'recovery-status.sh'), 'exit 73\n', { mode: 0o644 });
  const result = spawnSync('bash', [join(root, 'status.sh')], { encoding: 'utf8' });
  assert.equal(result.status, 73, result.stderr);
});

test('status stops at migration failure before the recovery report', t => {
  const root = fixture(t);
  const result = spawnSync('bash', [join(root, 'status.sh')], {
    encoding: 'utf8', env: { ...process.env, BM_TEST_FAIL_MIGRATION: 'true' },
  });
  assert.equal(result.status, 42, result.stderr);
  assert.doesNotMatch(result.stdout, /Recovery position report|migration head verified/);
});

test('recovery-status workflow uses the existing installed status privilege', t => {
  const root = fixture(t);
  const yaml = readFileSync('.github/workflows/staging-deploy.yml', 'utf8');
  const step = yaml.split('      - name: Run on the server\n')[1]?.split('\n      - name: Remove key')[0];
  assert.ok(step, 'workflow server step must exist');
  const script = step.split('        run: |\n')[1]?.split('\n').map(line => line.replace(/^ {10}/u, '')).join('\n');
  assert.ok(script, 'workflow server script must exist');
  // Review M2: the workflow sends one fixed command line (the last ssh argument) for the server's SSH gate.
  writeFileSync(join(root, 'bin/ssh'), '#!/usr/bin/env bash\nprintf "%s\\n" "${@: -1}" > "$BM_TEST_REMOTE_SCRIPT"\n', { mode: 0o755 });
  const sha = 'a'.repeat(40);
  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf8', env: { ...process.env, STEP: 'recovery-status', SHA: sha, HOST: 'synthetic.invalid',
      USER_NAME: 'synthetic', BM_TEST_REMOTE_SCRIPT: join(root, 'remote.sh'), PATH: `${join(root, 'bin')}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(root, 'remote.sh'), 'utf8'), `sudo -n /usr/local/sbin/laila26-release status ${sha}\n`);
});
