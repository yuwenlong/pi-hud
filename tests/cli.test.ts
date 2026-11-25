import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'pi-hud.mjs');

function buildCleanEnv(
  homeDir: string,
  extraEnv?: Record<string, string | undefined>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
  };
  delete env.PI_CODING_AGENT_DIR;
  delete env.OMP_AGENT_DIR;
  delete env.OMP_HOME;
  delete env.PI_HUD_DIR;
  delete env.PI_HUB_DIR;

  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }
  return env;
}

function runCli(
  args: string[],
  homeDir: string,
  extraEnv?: Record<string, string | undefined>
): string {
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: buildCleanEnv(homeDir, extraEnv),
  });
}

function runCliResult(
  args: string[],
  homeDir: string,
  extraEnv?: Record<string, string | undefined>
) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: buildCleanEnv(homeDir, extraEnv),
  });
}

describe('bin/pi-hud.mjs CLI', () => {
  it('outputs version 0.1.2 and help message with install/uninstall/doctor/config', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-cli-test-'));
    try {
      const verOut = runCli(['--version'], tmpHome).trim();
      assert.equal(verOut, '0.1.2');

      const shortVerOut = runCli(['-V'], tmpHome).trim();
      assert.equal(shortVerOut, '0.1.2');

      const helpOut = runCli(['--help'], tmpHome);
      assert.match(helpOut, /install/);
      assert.match(helpOut, /uninstall/);
      assert.match(helpOut, /doctor/);
      assert.match(helpOut, /config/);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('installs to both pi and omp, warns on @liziy/token-stats coexistence without deleting it, manages config/doctor, and uninstalls cleanly with --purge', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-cli-test-'));
    try {
      const piAgentDir = path.join(tmpHome, '.pi', 'agent');
      const ompAgentDir = path.join(tmpHome, '.omp', 'agent');
      fs.mkdirSync(piAgentDir, { recursive: true });
      fs.mkdirSync(ompAgentDir, { recursive: true });

      const piSettingsPath = path.join(piAgentDir, 'settings.json');
      fs.writeFileSync(
        piSettingsPath,
        JSON.stringify({ packages: ['npm:@liziy/token-stats'] }, null, 2),
        'utf8'
      );
      fs.writeFileSync(
        path.join(piAgentDir, 'auth.json'),
        JSON.stringify({
          anthropic: { type: 'oauth', access: 'sk-ant-secret-token-do-not-leak' },
        }),
        'utf8'
      );
      fs.writeFileSync(path.join(ompAgentDir, 'config.yml'), 'theme: dark\n', 'utf8');

      // 1. Install --target=both
      const installOut = runCli(['install', '--target=both'], tmpHome);
      assert.match(installOut, /@liziy\/token-stats/);

      const piLink = path.join(piAgentDir, 'extensions', 'pi-hud');
      const ompLink = path.join(ompAgentDir, 'extensions', 'pi-hud');
      assert.equal(fs.lstatSync(piLink).isSymbolicLink(), true);
      assert.equal(fs.lstatSync(ompLink).isSymbolicLink(), true);

      const piConfigPath = path.join(piAgentDir, 'pi-hud', 'config.json');
      const ompConfigPath = path.join(ompAgentDir, 'pi-hud', 'config.json');
      assert.equal(fs.existsSync(piConfigPath), true);
      assert.equal(fs.existsSync(ompConfigPath), true);

      // Verify @liziy/token-stats is untouched in .pi/agent/settings.json
      const afterInstallSettings = JSON.parse(fs.readFileSync(piSettingsPath, 'utf8'));
      assert.deepEqual(afterInstallSettings.packages, ['npm:@liziy/token-stats']);

      // 2. Config preset, set, and get
      const presetOut = runCli(['config', 'preset', 'minimal', '--target=pi'], tmpHome);
      assert.match(presetOut, /Applied preset "minimal"/);

      const setOut = runCli(['config', 'set', 'placement', 'widget', '--target=pi'], tmpHome);
      assert.match(setOut, /Updated placement = "widget"/);

      const getOut = runCli(['config', 'get', 'placement', '--target=pi'], tmpHome);
      assert.match(getOut, /widget/);

      const savedPiConfig = JSON.parse(fs.readFileSync(piConfigPath, 'utf8'));
      assert.equal(savedPiConfig.preset, 'minimal');
      assert.equal(savedPiConfig.placement, 'widget');

      // Prototype pollution attempt via config set must be blocked
      runCli(['config', 'set', '__proto__.polluted', 'true', '--target=pi'], tmpHome);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      const afterProtoAttempt = JSON.parse(fs.readFileSync(piConfigPath, 'utf8'));
      assert.equal(afterProtoAttempt.polluted, undefined);

      // 3. Doctor --json returns valid JSON and never leaks secret token plaintext
      const doctorRaw = runCli(['doctor', '--json'], tmpHome, {
        DEEPSEEK_API_KEY: 'sk-deepseek-super-secret-value',
      });
      const doctorJson = JSON.parse(doctorRaw);
      assert.equal(doctorJson.version, '0.1.2');
      assert.equal(doctorJson.targets.pi.extensionLink.installed, true);
      assert.equal(doctorJson.targets.omp.extensionLink.installed, true);
      assert.equal(doctorJson.targets.pi.coexistence.tokenStats, true);
      assert.equal(doctorRaw.includes('sk-ant-secret-token-do-not-leak'), false);
      assert.equal(doctorRaw.includes('sk-deepseek-super-secret-value'), false);

      // 4. Uninstall --target=both --purge removes symlinks and pi-hud data directories
      const uninstallOut = runCli(['uninstall', '--target=both', '--purge'], tmpHome);
      assert.match(uninstallOut, /uninstall complete/i);
      assert.equal(fs.existsSync(piLink), false);
      assert.equal(fs.existsSync(ompLink), false);
      assert.equal(fs.existsSync(path.join(piAgentDir, 'pi-hud')), false);
      assert.equal(fs.existsSync(path.join(ompAgentDir, 'pi-hud')), false);

      // @liziy/token-stats must still be preserved after uninstall
      const afterUninstallSettings = JSON.parse(fs.readFileSync(piSettingsPath, 'utf8'));
      assert.deepEqual(afterUninstallSettings.packages, ['npm:@liziy/token-stats']);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('exits non-zero on invalid --target, --placement, or --quota flags', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-cli-test-'));
    try {
      const invalidTargetInstall = runCliResult(['install', '--target=invalid'], tmpHome);
      assert.notEqual(invalidTargetInstall.status, 0);
      assert.match(invalidTargetInstall.stderr, /Invalid --target/i);

      const invalidPlacement = runCliResult(['install', '--placement=invalid'], tmpHome);
      assert.notEqual(invalidPlacement.status, 0);
      assert.match(invalidPlacement.stderr, /Invalid --placement/i);

      const invalidQuota = runCliResult(['install', '--quota=invalid'], tmpHome);
      assert.notEqual(invalidQuota.status, 0);
      assert.match(invalidQuota.stderr, /Invalid --quota/i);

      const invalidTargetUninstall = runCliResult(['uninstall', '--target=invalid'], tmpHome);
      assert.notEqual(invalidTargetUninstall.status, 0);
      assert.match(invalidTargetUninstall.stderr, /Invalid --target/i);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('refuses to add a second extension alongside a legacy Pi link or Oh My Pi plugin registration', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-upgrade-test-'));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      const oldRepo = path.join(tmpHome, 'custom-checkout');
      fs.mkdirSync(oldRepo);
      fs.writeFileSync(path.join(oldRepo, 'package.json'), JSON.stringify({
        name: 'pi-hub',
        pi: { extensions: ['./index.ts'] },
      }));
      const piExtensions = path.join(tmpHome, '.pi', 'agent', 'extensions');
      const newPiLink = path.join(piExtensions, 'pi-hud');
      fs.mkdirSync(piExtensions, { recursive: true });
      const oldLink = path.join(piExtensions, 'my-manual-hud');
      fs.symlinkSync(oldRepo, oldLink, linkType);

      const piResult = runCliResult(['install', '--target=both'], tmpHome);
      assert.equal(piResult.status, 1);
      assert.ok(piResult.stderr.includes(oldLink));
      assert.equal(fs.lstatSync(oldLink).isSymbolicLink(), true);
      assert.equal(fs.existsSync(newPiLink), false);
      fs.unlinkSync(oldLink);

      const ompPlugins = path.join(tmpHome, '.omp', 'plugins');
      const oldOmpLink = path.join(ompPlugins, 'node_modules', 'pi-hub');
      fs.mkdirSync(path.dirname(oldOmpLink), { recursive: true });
      fs.symlinkSync(oldRepo, oldOmpLink, linkType);
      const lockPath = path.join(ompPlugins, 'omp-plugins.lock.json');
      const lock = '{"plugins":{"pi-hub":{"version":"0.1.1","enabled":true}}}';
      fs.writeFileSync(lockPath, lock);

      const customOmpEnv = { OMP_HOME: path.join(tmpHome, 'custom-omp') };
      const ompResult = runCliResult(['install', '--target=both'], tmpHome, customOmpEnv);
      assert.equal(ompResult.status, 1);
      assert.ok(ompResult.stderr.includes(oldOmpLink));
      assert.equal(fs.lstatSync(oldOmpLink).isSymbolicLink(), true);
      assert.equal(fs.existsSync(newPiLink), false);

      fs.renameSync(oldRepo, path.join(tmpHome, 'relocated-checkout'));
      assert.equal(runCliResult(['install', '--target=both'], tmpHome, customOmpEnv).status, 0);
      assert.equal(fs.lstatSync(newPiLink).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(lockPath, 'utf8'), lock);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('uses legacy configuration without replacing it or any existing new configuration', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-upgrade-test-'));
    try {
      const agentDir = path.join(tmpHome, '.pi', 'agent');
      const legacyConfig = path.join(agentDir, 'pi-hub', 'config.json');
      const newConfig = path.join(agentDir, 'pi-hud', 'config.json');
      const original = '{"placement":"widget","language":"zh-Hant"}\n';
      fs.mkdirSync(path.dirname(legacyConfig), { recursive: true });
      fs.writeFileSync(legacyConfig, original);

      runCli(['install', '--target=pi'], tmpHome);
      assert.equal(fs.existsSync(newConfig), false);
      assert.match(runCli(['config', 'get', 'placement', '--target=pi'], tmpHome), /widget/);
      runCli(['config', 'set', 'placement', 'footer', '--target=pi'], tmpHome);
      assert.equal(fs.readFileSync(legacyConfig, 'utf8'), original);
      const saved = fs.readFileSync(newConfig, 'utf8');
      assert.equal(JSON.parse(saved).language, 'zh-Hant');
      runCli(['install', '--target=pi'], tmpHome);
      assert.equal(fs.readFileSync(newConfig, 'utf8'), saved);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('identifies Pi package registrations by source and preserves similarly named packages on uninstall', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-cli-test-'));
    try {
      const piAgentDir = path.join(tmpHome, '.pi', 'agent');
      fs.mkdirSync(piAgentDir, { recursive: true });
      const piSettingsPath = path.join(piAgentDir, 'settings.json');
      const unrelated = [
        'npm:@liziy/token-stats',
        { name: 'pi-hud-local' },
        { source: 'git:github.com/another-owner/pi-hud' },
      ];
      fs.writeFileSync(piSettingsPath, JSON.stringify({
        packages: [...unrelated, { source: 'git:github.com/yuwenlong/pi-hub@v0.1.1' }],
      }));

      const result = runCliResult(['install', '--target=pi'], tmpHome);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(piSettingsPath));
      runCli(['uninstall', '--target=pi'], tmpHome);

      const after = JSON.parse(fs.readFileSync(piSettingsPath, 'utf8'));
      assert.deepEqual(after.packages, unrelated);
      runCli(['install', '--target=pi'], tmpHome);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('preserves an unmanaged extension path and unrelated files in a custom data directory', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-cleanup-test-'));
    try {
      const extension = path.join(tmpHome, '.pi', 'agent', 'extensions', 'pi-hud');
      const customDir = path.join(tmpHome, 'shared-configs');
      fs.mkdirSync(extension, { recursive: true });
      fs.mkdirSync(customDir);
      fs.writeFileSync(path.join(extension, 'keep.txt'), 'unmanaged');
      fs.writeFileSync(path.join(customDir, 'keep.txt'), 'unrelated');
      fs.writeFileSync(path.join(customDir, 'config.json'), '{}');

      const env = { PI_HUD_DIR: customDir };
      assert.equal(runCliResult(['install', '--target=pi'], tmpHome, env).status, 1);
      runCli(['uninstall', '--target=pi', '--purge'], tmpHome, env);
      assert.equal(fs.readFileSync(path.join(extension, 'keep.txt'), 'utf8'), 'unmanaged');
      assert.equal(fs.readFileSync(path.join(customDir, 'keep.txt'), 'utf8'), 'unrelated');
      assert.equal(fs.existsSync(path.join(customDir, 'config.json')), false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('respects OMP_HOME and gives OMP_AGENT_DIR precedence over OMP_HOME', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-cli-test-'));
    try {
      const customOmpHome = path.join(tmpHome, 'custom-omp-home');
      const customOmpAgentDir = path.join(customOmpHome, 'agent');
      fs.mkdirSync(customOmpAgentDir, { recursive: true });

      // 1. OMP_HOME only -> auto-detects omp at OMP_HOME/agent
      runCli(['install', '--target=auto'], tmpHome, {
        OMP_HOME: customOmpHome,
      });

      const ompLink = path.join(customOmpAgentDir, 'extensions', 'pi-hud');
      const ompConfig = path.join(customOmpAgentDir, 'pi-hud', 'config.json');
      assert.equal(fs.lstatSync(ompLink).isSymbolicLink(), true);
      assert.equal(fs.existsSync(ompConfig), true);
      assert.equal(fs.existsSync(path.join(tmpHome, '.omp', 'agent', 'extensions', 'pi-hud')), false);

      const doctorRaw = runCli(['doctor', '--json'], tmpHome, {
        OMP_HOME: customOmpHome,
      });
      const doctorJson = JSON.parse(doctorRaw);
      assert.equal(doctorJson.targets.omp.installed, true);
      assert.equal(doctorJson.targets.omp.extensionLink.installed, true);

      runCli(['uninstall', '--target=omp', '--purge'], tmpHome, {
        OMP_HOME: customOmpHome,
      });
      assert.equal(fs.existsSync(ompLink), false);
      assert.equal(fs.existsSync(path.join(customOmpAgentDir, 'pi-hud')), false);

      // 2. OMP_AGENT_DIR takes precedence over OMP_HOME
      const explicitOmpAgentDir = path.join(tmpHome, 'explicit-omp-agent');
      fs.mkdirSync(explicitOmpAgentDir, { recursive: true });
      runCli(['install', '--target=omp'], tmpHome, {
        OMP_HOME: customOmpHome,
        OMP_AGENT_DIR: explicitOmpAgentDir,
      });
      assert.equal(
        fs.lstatSync(path.join(explicitOmpAgentDir, 'extensions', 'pi-hud')).isSymbolicLink(),
        true
      );
      assert.equal(fs.existsSync(ompLink), false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('does not swallow negative numeric arguments as flags in config set', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-cli-test-'));
    try {
      const piAgentDir = path.join(tmpHome, '.pi', 'agent');
      fs.mkdirSync(piAgentDir, { recursive: true });

      runCli(['install', '--target=pi'], tmpHome);

      const colRes = runCliResult(
        ['config', 'set', 'display.columnWidth', '-5', '--target=pi'],
        tmpHome
      );
      assert.equal(colRes.status, 0);
      assert.match(colRes.stdout, /Updated display\.columnWidth = -5/);

      const maxWidthRes = runCliResult(
        ['config', 'set', 'maxWidth', '-10', '--target=pi'],
        tmpHome
      );
      assert.equal(maxWidthRes.status, 0);
      assert.match(maxWidthRes.stdout, /Updated maxWidth = -10/);

      const piConfigPath = path.join(piAgentDir, 'pi-hud', 'config.json');
      const cfg = JSON.parse(fs.readFileSync(piConfigPath, 'utf8'));
      assert.equal(cfg.maxWidth, 0);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('atomically resets config.json with 0600 permissions and leaves no temp files', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-cli-test-'));
    try {
      const piAgentDir = path.join(tmpHome, '.pi', 'agent');
      const piDataDir = path.join(piAgentDir, 'pi-hud');
      const piConfigPath = path.join(piDataDir, 'config.json');
      fs.mkdirSync(piDataDir, { recursive: true });

      runCli(['config', 'preset', 'minimal', '--target=pi'], tmpHome);
      runCli(['config', 'set', 'placement', 'widget', '--target=pi'], tmpHome);

      const resetOut = runCli(['config', 'reset', '--target=pi'], tmpHome);
      assert.match(resetOut, /Reset configuration to defaults/);

      const cfg = JSON.parse(fs.readFileSync(piConfigPath, 'utf8'));
      assert.equal(cfg.preset, 'full');
      assert.equal(cfg.placement, 'auto');

      if (process.platform !== 'win32') {
        const mode = fs.statSync(piConfigPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      const files = fs.readdirSync(piDataDir);
      assert.equal(
        files.some((f) => f.endsWith('.tmp')),
        false
      );
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('static regression check: uninstall.ps1 safely deletes junctions/reparse points and respects env dirs', () => {
    const uninstallPs1 = fs.readFileSync(
      path.join(REPO_ROOT, 'uninstall.ps1'),
      'utf8'
    );

    assert.equal(/Remove-Item[^\r\n]*-Recurse[^\r\n]*\$Link\b/i.test(uninstallPs1), false);
    assert.equal(/Remove-Item[^\r\n]*\$Link\b[^\r\n]*-Recurse/i.test(uninstallPs1), false);
    assert.match(uninstallPs1, /Get-Item\s+-LiteralPath\s+\$Link\s+-Force/);
    assert.match(uninstallPs1, /ReparsePoint/);
    assert.match(uninstallPs1, /\[System\.IO\.Directory\]::Delete\(\$Link,\s*\$false\)/);
    assert.match(uninstallPs1, /PI_CODING_AGENT_DIR/);
    assert.match(uninstallPs1, /OMP_AGENT_DIR/);
    assert.match(uninstallPs1, /OMP_HOME/);
  });

  it('static regression check: install scripts check Node >=22.18.0 and update safely', () => {
    const installSh = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts', 'install.sh'),
      'utf8'
    );
    const installPs1 = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts', 'install.ps1'),
      'utf8'
    );

    assert.match(installSh, /22\.18\.0/);
    assert.equal(/fetch[^\r\n]*\|\|\s*true/.test(installSh), false);
    assert.equal(/FETCH_HEAD/.test(installSh), false);
    assert.match(installSh, /fetch --depth 1 origin main && git -C "\$INSTALL_DIR" reset --hard origin\/main/);

    assert.match(installPs1, /22\.18\.0/);
    assert.match(installPs1, /fetch --depth 1 origin main/);
    assert.match(installPs1, /reset --hard origin\/main/);
  });
});
