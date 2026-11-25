import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function createManagedCheckout(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-managed-git-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const origin = path.join(tmp, 'upstream');
  const checkout = path.join(tmp, 'checkout');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(origin);
  fs.mkdirSync(home);
  for (const entry of ['bin', 'scripts', 'skills', 'src', 'index.ts', 'package.json', 'tsconfig.json']) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(origin, entry), { recursive: true });
  }

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'pi-hud test',
    GIT_AUTHOR_EMAIL: 'hud@example.invalid',
    GIT_COMMITTER_NAME: 'pi-hud test',
    GIT_COMMITTER_EMAIL: 'hud@example.invalid',
    PI_HUD_REPO_URL: pathToFileURL(origin).href,
    PI_HUD_INSTALL_DIR: checkout,
    PI_CODING_AGENT_DIR: '',
    OMP_AGENT_DIR: path.join(home, '.omp', 'agent'),
    OMP_HOME: path.join(home, '.omp'),
    PI_HUD_DIR: '',
    PI_HUB_DIR: '',
  });
  const options = { cwd: tmp, encoding: 'utf8' as const, env };
  const git = (dir: string, ...args: string[]) => {
    const result = spawnSync('git', ['-C', dir, ...args], options);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const install = (...flags: string[]) => spawnSync('bash', ['-s', '--', '--target=both', ...flags], {
    ...options,
    input: fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'install.sh'), 'utf8'),
  });
  const purge = (target = 'both') => {
    const result = spawnSync(process.execPath, [
      path.join(checkout, 'bin', 'pi-hud.mjs'), 'uninstall', '--purge', `--target=${target}`,
    ], options);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(home, '.pi', 'agent', 'extensions', 'pi-hud')), false);
  };

  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'initial release');
  git(origin, 'tag', 'upstream-release');
  const installed = install();
  assert.ifError(installed.error);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(git(checkout, 'rev-parse', '--is-shallow-repository'), 'true');
  return { origin, checkout, git, install, purge };
}

describe('Git data in installer-managed checkouts', { skip: process.platform === 'win32' }, () => {
  const localWork: Array<[string, (rig: ReturnType<typeof createManagedCheckout>) => void]> = [
    ['an unpushed commit', ({ checkout, git }) => {
      git(checkout, 'commit', '-q', '--allow-empty', '-m', 'local commit');
    }],
    ['a commit reachable only from the reflog', ({ checkout, git }) => {
      git(checkout, 'commit', '-q', '--allow-empty', '-m', 'local commit');
      git(checkout, 'reset', '--hard', 'origin/main');
    }],
    ['an extra branch', ({ checkout, git }) => {
      git(checkout, 'branch', 'user-branch');
    }],
    ['an extra tag', ({ checkout, git }) => {
      git(checkout, 'tag', 'user-tag');
    }],
    ['a stash', ({ checkout, git }) => {
      fs.appendFileSync(path.join(checkout, 'index.ts'), '\n// Local edit\n');
      git(checkout, 'stash', 'push', '-q', '-m', 'user stash');
    }],
  ];

  for (const [description, addLocalWork] of localWork) {
    it(`preserves a clean worktree containing ${description} on purge`, (t) => {
      const rig = createManagedCheckout(t);
      addLocalWork(rig);
      assert.equal(rig.git(rig.checkout, 'status', '--porcelain'), '');
      rig.purge();
      assert.ok(fs.existsSync(path.join(rig.checkout, '.git')), 'expected Git data to be preserved');
    });
  }

  it('purges a fresh shallow checkout once both hosts are removed', (t) => {
    const { checkout, purge } = createManagedCheckout(t);
    purge();
    assert.equal(fs.existsSync(checkout), false);
  });

  it('updates a clean shallow checkout and purges it after the last host is removed', (t) => {
    const { origin, checkout, git, install, purge } = createManagedCheckout(t);
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'next release');
    const updated = install();
    assert.ifError(updated.error);
    assert.equal(updated.status, 0, updated.stderr);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'HEAD'));
    assert.equal(git(checkout, 'rev-parse', '--is-shallow-repository'), 'true');

    purge('pi');
    assert.ok(fs.existsSync(checkout));
    purge('omp');
    assert.equal(fs.existsSync(checkout), false);
  });

  it('preserves an unpushed commit when a remote update uses --force', (t) => {
    const { origin, checkout, git, install } = createManagedCheckout(t);
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'local work');
    const localCommit = git(checkout, 'rev-parse', 'HEAD');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'next release');

    const updated = install('--force');
    assert.ifError(updated.error);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), localCommit);
    assert.notEqual(updated.status, 0);
    assert.match(updated.stderr, /local commits/i);
  });

  it('retries an update interrupted after fetching a new shallow tip', (t) => {
    const { origin, checkout, git, install } = createManagedCheckout(t);
    const previousTip = git(checkout, 'rev-parse', 'HEAD');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'next release');
    git(checkout, 'fetch', '--depth', '1', 'origin', 'main');
    const fetchedTip = git(checkout, 'rev-parse', 'refs/remotes/origin/main');
    assert.notEqual(fetchedTip, previousTip);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), previousTip);

    const updated = install();
    assert.ifError(updated.error);
    assert.equal(updated.status, 0, updated.stderr);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), fetchedTip);
    assert.equal(git(checkout, 'rev-parse', '--is-shallow-repository'), 'true');
  });

  it('preserves a local work branch when retrying after fetching a new shallow tip', (t) => {
    const { origin, checkout, git, install } = createManagedCheckout(t);
    git(checkout, 'switch', '-c', 'user-work');
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'local work');
    const localCommit = git(checkout, 'rev-parse', 'HEAD');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'next release');
    git(checkout, 'fetch', '--depth', '1', 'origin', 'main');

    const updated = install('--force');
    assert.ifError(updated.error);
    assert.notEqual(updated.status, 0);
    assert.match(updated.stderr, /local commits/i);
    assert.equal(git(checkout, 'symbolic-ref', '--short', 'HEAD'), 'user-work');
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), localCommit);
  });
});
