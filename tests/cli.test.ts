import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDefaultConfig } from '../src/config/defaults.ts';
import { resolveHomeDir, resolveOmpPaths } from '../src/config/reader.ts';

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
  delete env.OMP_PROFILE;
  delete env.PI_PROFILE;
  delete env.PI_CONFIG_DIR;
  delete env.XDG_DATA_HOME;
  delete env.XDG_CONFIG_HOME;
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
  extraEnv?: Record<string, string | undefined>,
  cwd = REPO_ROOT
) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    env: buildCleanEnv(homeDir, extraEnv),
  });
}

describe('resolveHomeDir', () => {
  it('prefers USERPROFILE on win32 and HOME on POSIX, trimming blanks', () => {
    assert.equal(
      resolveHomeDir({ USERPROFILE: 'C:\\Users\\Alice', HOME: '/home/alice' }, 'win32'),
      'C:\\Users\\Alice'
    );
    assert.equal(
      resolveHomeDir({ USERPROFILE: '  C:\\Users\\Alice  ', HOME: '/home/alice' }, 'win32'),
      'C:\\Users\\Alice'
    );
    assert.equal(
      resolveHomeDir({ USERPROFILE: 'C:\\Users\\Alice', HOME: '/home/alice' }, 'linux'),
      '/home/alice'
    );
    assert.equal(
      resolveHomeDir({ USERPROFILE: 'C:\\Users\\Alice', HOME: '   ' }, 'linux'),
      'C:\\Users\\Alice'
    );
    // 两者皆空时回落 os.homedir()
    assert.equal(resolveHomeDir({}, 'linux').length > 0, true);
  });

  it('trims PI_CONFIG_DIR and compares PI_CODING_AGENT_DIR with legacy profile path after normalization', () => {
    const env: NodeJS.ProcessEnv = { HOME: '/home/alice', PI_CONFIG_DIR: '  .myomp  ' };
    assert.equal(resolveOmpPaths(env).configName, '.myomp');
    assert.equal(resolveOmpPaths(env).configRoot, path.join('/home/alice', '.myomp'));

    const normalized = resolveOmpPaths({
      HOME: '/home/alice',
      PI_CONFIG_DIR: ' .myomp ',
      PI_PROFILE: 'work',
      PI_CODING_AGENT_DIR: '/home/alice/.myomp/profiles/work/../work/agent',
    });
    // 规范化后与 legacy profile agent 相同 -> 不当作 nativeAgent 覆盖
    assert.equal(normalized.nativeAgent, path.join('/home/alice', '.myomp', 'profiles', 'work', 'agent'));
  });
});

describe('bin/pi-hud.mjs CLI', () => {
  it('outputs version 0.1.3 and help message with install/uninstall/doctor/config', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-cli-test-'));
    try {
      const verOut = runCli(['--version'], tmpHome).trim();
      assert.equal(verOut, '0.1.3');

      const shortVerOut = runCli(['-V'], tmpHome).trim();
      assert.equal(shortVerOut, '0.1.3');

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
      const otherSkill = path.join(piAgentDir, 'skills', 'hud', 'SKILL.md');
      fs.mkdirSync(path.dirname(otherSkill), { recursive: true });
      fs.writeFileSync(otherSkill, 'User skill');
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
      for (const agentDir of [piAgentDir, ompAgentDir]) {
        for (const skill of ['hud', 'hud-config']) {
          const installed = path.join(agentDir, 'skills', `pi-${skill}`, 'SKILL.md');
          assert.equal(fs.realpathSync(installed), path.join(REPO_ROOT, 'skills', skill, 'SKILL.md'));
        }
      }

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
      assert.equal(doctorJson.version, '0.1.3');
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
      assert.equal(fs.existsSync(path.join(piAgentDir, 'skills', 'pi-hud')), false);
      assert.equal(fs.existsSync(path.join(ompAgentDir, 'skills', 'pi-hud')), false);
      assert.equal(fs.existsSync(path.join(piAgentDir, 'skills', 'pi-hud-config')), false);
      assert.equal(fs.existsSync(path.join(ompAgentDir, 'skills', 'pi-hud-config')), false);
      assert.equal(fs.readFileSync(otherSkill, 'utf8'), 'User skill');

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
      const legacyDir = path.join(tmpHome, 'legacy checkout');
      fs.mkdirSync(legacyDir);
      fs.writeFileSync(path.join(legacyDir, 'package.json'), JSON.stringify({
        name: 'pi-hub', pi: { extensions: ['./index.ts'] },
        repository: 'https://github.com/yuwenlong/pi-hub.git',
      }));
      const unrelatedDir = path.join(piAgentDir, 'github.com', 'yuwenlong', 'pi-hub');
      fs.mkdirSync(unrelatedDir, { recursive: true });
      fs.writeFileSync(path.join(unrelatedDir, 'package.json'), '{"name":"other-local-package"}');
      const unrelated = [
        'npm:@liziy/token-stats',
        { name: 'pi-hud-local' },
        { source: 'git:github.com/another-owner/pi-hud' },
        'github.com/yuwenlong/pi-hub',
      ];
      for (const source of [
        'git:github.com/yuwenlong/pi-hub@v0.1.1',
        'ssh://git@github.com:22/yuwenlong/pi-hub.git',
        pathToFileURL(legacyDir).href,
      ]) {
        fs.writeFileSync(piSettingsPath, JSON.stringify({ packages: [...unrelated, { source }] }));
        const result = runCliResult(['install', '--target=pi'], tmpHome);
        assert.equal(result.status, 1);
        assert.ok(result.stderr.includes(piSettingsPath));
        runCli(['uninstall', '--target=pi'], tmpHome);
        assert.deepEqual(JSON.parse(fs.readFileSync(piSettingsPath, 'utf8')).packages, unrelated);
      }
      runCli(['install', '--target=pi'], tmpHome);
      const otherHud = path.join(tmpHome, 'same named external HUD');
      fs.mkdirSync(otherHud);
      fs.writeFileSync(path.join(otherHud, 'package.json'), JSON.stringify({
        name: 'pi-hud', pi: { extensions: ['./index.ts'] },
        repository: { type: 'git', url: 'https://github.com/another-owner/pi-hud.git' },
      }));
      const external = { source: pathToFileURL(otherHud).href };
      fs.writeFileSync(piSettingsPath, JSON.stringify({ packages: [...unrelated, external] }));
      runCli(['uninstall', '--target=pi'], tmpHome);
      assert.deepEqual(JSON.parse(fs.readFileSync(piSettingsPath, 'utf8')).packages, [...unrelated, external]);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('preserves an unmanaged extension path and unrelated files in a custom data directory', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-cleanup-test-'));
    try {
      const extension = path.join(tmpHome, '.pi', 'agent', 'extensions', 'pi-hud');
      const otherSkill = path.join(tmpHome, '.pi', 'agent', 'skills', 'pi-hud-config', 'SKILL.md');
      const customDir = path.join(tmpHome, 'shared-configs');
      fs.mkdirSync(extension, { recursive: true });
      fs.mkdirSync(customDir);
      fs.writeFileSync(path.join(extension, 'keep.txt'), 'unmanaged');
      fs.mkdirSync(path.dirname(otherSkill), { recursive: true });
      fs.writeFileSync(otherSkill, 'User skill');
      fs.writeFileSync(path.join(customDir, 'keep.txt'), 'unrelated');
      fs.writeFileSync(path.join(customDir, 'config.json'), '{}');

      const env = { PI_HUD_DIR: customDir };
      assert.equal(runCliResult(['install', '--target=pi'], tmpHome, env).status, 1);
      runCli(['uninstall', '--target=pi', '--purge'], tmpHome, env);
      assert.equal(fs.readFileSync(path.join(extension, 'keep.txt'), 'utf8'), 'unmanaged');
      assert.equal(fs.readFileSync(otherSkill, 'utf8'), 'User skill');
      assert.equal(fs.readFileSync(path.join(customDir, 'keep.txt'), 'utf8'), 'unrelated');
      assert.equal(fs.readFileSync(path.join(customDir, 'config.json'), 'utf8'), '{}');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('preserves external data when the configured directory is a symlink', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-data-link-test-'));
    try {
      const externalDir = path.join(tmpHome, 'external-settings');
      fs.mkdirSync(externalDir);
      runCli(['install', '--target=both'], tmpHome, { PI_HUD_DIR: externalDir });
      for (const file of ['config.json', 'quota-cache.json']) {
        fs.writeFileSync(path.join(externalDir, file), 'external');
      }
      const dataLink = path.join(tmpHome, 'data-link');
      fs.symlinkSync(externalDir, dataLink, process.platform === 'win32' ? 'junction' : 'dir');
      runCli(['uninstall', '--target=both', '--purge'], tmpHome, { PI_HUD_DIR: dataLink });
      assert.equal(fs.lstatSync(dataLink).isSymbolicLink(), true);
      for (const file of ['config.json', 'quota-cache.json']) {
        assert.equal(fs.readFileSync(path.join(externalDir, file), 'utf8'), 'external');
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('leaves existing unmanaged data unchanged when asked to override install settings', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-install-data-safety-'));
    try {
      const externalDir = path.join(tmpHome, 'external-settings');
      const configPath = path.join(externalDir, 'config.json');
      const original = '{"privateAppSetting":"keep"}\n';
      fs.mkdirSync(externalDir);
      fs.writeFileSync(configPath, original);
      const dataLink = path.join(tmpHome, 'data-link');
      fs.symlinkSync(externalDir, dataLink, process.platform === 'win32' ? 'junction' : 'dir');
      for (const PI_HUD_DIR of [dataLink, externalDir]) {
        assert.equal(runCliResult(['install', '--target=pi', '--placement=widget'], tmpHome, { PI_HUD_DIR }).status, 1);
        assert.equal(runCliResult(['config', 'set', 'placement', 'widget', '--target=pi'], tmpHome, { PI_HUD_DIR }).status, 1);
        assert.equal(fs.readFileSync(configPath, 'utf8'), original);
        assert.equal(fs.existsSync(path.join(tmpHome, '.pi', 'agent', 'extensions', 'pi-hud')), false);
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('updates configuration created by the CLI and adopts the complete legacy config', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-config-ownership-'));
    try {
      for (const kind of ['fresh-cli', 'legacy-fallback', 'legacy-custom']) {
        const home = path.join(tmpHome, kind);
        const agent = path.join(home, '.pi', 'agent');
        const legacy = path.join(agent, 'pi-hub', 'config.json');
        const legacyData = path.join(home, 'custom legacy data');
        const env = kind === 'legacy-custom' ? { PI_HUB_DIR: legacyData } : {};
        const configPath = path.join(kind === 'legacy-custom' ? legacyData : path.join(agent, 'pi-hud'), 'config.json');
        const preferences = createDefaultConfig();
        preferences.language = 'zh-Hant';
        preferences.display.customLine = 'keep this setting';
        if (kind === 'legacy-fallback') {
          fs.mkdirSync(path.dirname(legacy), { recursive: true });
          fs.writeFileSync(legacy, JSON.stringify(preferences));
          runCli(['install', '--target=pi'], home);
          assert.equal(fs.existsSync(configPath), false);
        }
        if (kind === 'legacy-custom') {
          fs.mkdirSync(legacyData, { recursive: true });
          fs.writeFileSync(configPath, JSON.stringify(preferences));
        } else {
          runCli(['config', 'set', 'language', 'zh-Hant', '--target=pi'], home);
          runCli(['config', 'set', 'display.customLine', 'keep this setting', '--target=pi'], home);
          assert.ok(fs.existsSync(path.join(path.dirname(configPath), '.pi-hud-managed')));
        }
        runCli(['install', '--target=pi', '--placement=widget'], home, env);
        const updated = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        assert.equal(updated.placement, 'widget');
        assert.equal(updated.language, preferences.language);
        assert.equal(updated.display.customLine, preferences.display.customLine);
        if (kind === 'legacy-fallback') assert.equal(fs.readFileSync(legacy, 'utf8'), JSON.stringify(preferences));
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('preserves the other host when both agent paths resolve to one directory', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-shared-agent-test-'));
    try {
      const physical = path.join(tmpHome, 'physical-agent');
      const alias = path.join(tmpHome, 'agent-alias');
      fs.mkdirSync(physical);
      fs.symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const env = { PI_CODING_AGENT_DIR: physical, OMP_AGENT_DIR: alias };
      runCli(['install', '--target=both'], tmpHome, env);
      const entries = ['extensions/pi-hud', 'skills/pi-hud', 'skills/pi-hud-config'];
      for (const target of ['pi', 'omp']) {
        runCli(['uninstall', `--target=${target}`, '--purge'], tmpHome, env);
        for (const entry of entries) assert.equal(fs.lstatSync(path.join(physical, entry)).isSymbolicLink(), true);
      }
      runCli(['uninstall', '--target=both', '--purge'], tmpHome, env);
      for (const entry of entries) assert.equal(fs.existsSync(path.join(physical, entry)), false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('only purges owned shared data after both hosts have been unlinked in either order', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-shared-data-test-'));
    try {
      for (const [first, last] of [['pi', 'omp'], ['omp', 'pi']] as const) {
        const home = path.join(tmpHome, first);
        const shared = path.join(home, 'shared');
        const agents = { pi: path.join(home, 'pi-agent'), omp: path.join(home, 'omp-agent') };
        const environment = {
          pi: { PI_CODING_AGENT_DIR: agents.pi },
          omp: { OMP_AGENT_DIR: agents.omp },
        };
        const sharedEnv = { PI_HUD_DIR: shared };
        const installEnv = { ...sharedEnv, ...environment.pi, ...environment.omp };
        runCli(['install', '--target=both'], home, installEnv);
        runCli(['install', '--target=both'], home, installEnv);
        runCli(['install', '--target=omp'], home, installEnv);
        const configPath = path.join(shared, 'config.json');
        const config = fs.readFileSync(configPath, 'utf8');

        const uninstallEnv = { pi: installEnv, omp: { ...sharedEnv, ...environment.omp } };
        runCli(['uninstall', `--target=${first}`, '--purge'], home, uninstallEnv[first]);
        assert.equal(fs.readFileSync(configPath, 'utf8'), config);
        const remaining = agents[last];
        assert.equal(fs.lstatSync(path.join(remaining, 'extensions', 'pi-hud')).isSymbolicLink(), true);
        assert.equal(fs.lstatSync(path.join(remaining, 'skills', 'pi-hud')).isSymbolicLink(), true);

        runCli(['uninstall', `--target=${last}`, '--purge'], home, uninstallEnv[last]);
        assert.equal(fs.existsSync(configPath), false);
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('records both hosts when installing over an unchanged legacy shared configuration', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-shared-legacy-'));
    try {
      for (const [first, last] of [['pi', 'omp'], ['omp', 'pi']] as const) {
        const home = path.join(tmpHome, first);
        const shared = path.join(home, 'legacy custom data');
        const piDir = path.join(home, 'custom-pi');
        const ompDir = path.join(home, 'custom-omp');
        const links = { pi: path.join(piDir, 'extensions', 'pi-hud'), omp: path.join(ompDir, 'extensions', 'pi-hud') };
        const config = path.join(shared, 'config.json');
        const cache = path.join(shared, 'quota-cache.json');
        const marker = path.join(shared, '.pi-hud-managed');
        const original = JSON.stringify(createDefaultConfig());
        const sharedEnv = { PI_HUB_DIR: shared };
        const installEnv = { ...sharedEnv, PI_CODING_AGENT_DIR: piDir, OMP_AGENT_DIR: ompDir };
        const uninstallEnv = {
          pi: { ...sharedEnv, PI_CODING_AGENT_DIR: piDir, OMP_AGENT_DIR: path.join(home, 'unselected-omp') },
          omp: { ...sharedEnv, OMP_AGENT_DIR: ompDir },
        };
        fs.mkdirSync(shared, { recursive: true });
        fs.writeFileSync(config, original);
        if (first === 'omp') fs.writeFileSync(cache, 'pre-existing other application data');

        runCli(['install', '--target=both'], home, installEnv);
        assert.equal(fs.readFileSync(config, 'utf8'), original);
        const initialMarker = fs.readFileSync(marker, 'utf8');
        assert.ok(initialMarker.includes(JSON.stringify(links.pi)));
        assert.ok(initialMarker.includes(JSON.stringify(links.omp)));
        runCli(['config', 'set', 'language', 'zh-Hant', '--target=pi'], home, installEnv);
        const updatedConfig = fs.readFileSync(config, 'utf8');
        assert.equal(fs.readFileSync(marker, 'utf8'), initialMarker);

        runCli(['uninstall', `--target=${first}`, '--purge'], home, uninstallEnv[first]);
        assert.equal(fs.readFileSync(config, 'utf8'), updatedConfig);
        assert.equal(fs.lstatSync(links[last]).isSymbolicLink(), true);
        runCli(['uninstall', `--target=${last}`, '--purge'], home, uninstallEnv[last]);
        assert.equal(fs.existsSync(config), false);
        if (first === 'omp') assert.equal(fs.readFileSync(cache, 'utf8'), 'pre-existing other application data');
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('writes managed partial config but preserves private fields outside the HUD schema', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-managed-partial-'));
    try {
      const env = { PI_HUD_DIR: path.join(tmpHome, 'managed config directory') };
      const config = path.join(env.PI_HUD_DIR, 'config.json');
      const partial = { display: { customLine: 'owned HUD text' }, language: 'zh-Hant' };
      runCli(['install', '--target=pi'], tmpHome, env);
      const actions = [
        ['config', 'set', 'placement', 'widget', '--target=pi'],
        ['install', '--placement=widget', '--target=pi'],
      ];
      for (const action of actions) {
        fs.writeFileSync(config, JSON.stringify(partial));
        assert.match(runCli(['config', 'get', 'display.customLine', '--target=pi'], tmpHome, env), /owned HUD text/);
        runCli(action, tmpHome, env);
        const result = JSON.parse(fs.readFileSync(config, 'utf8'));
        assert.equal(result.placement, 'widget');
        assert.equal(result.language, partial.language);
        assert.equal(result.display.customLine, partial.display.customLine);
      }

      const external = JSON.stringify({ ...partial, privateSetting: 'other application' });
      fs.writeFileSync(config, external);
      for (const action of actions) assert.equal(runCliResult(action, tmpHome, env).status, 1);
      runCli(['uninstall', '--purge', '--target=pi'], tmpHome, env);
      assert.equal(fs.readFileSync(config, 'utf8'), external);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('finds Oh My Pi registrations from settings, YAML, an ancestor workspace, and XDG', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-omp-discovery-test-'));
    try {
      const oldRepo = path.join(tmpHome, 'different checkout');
      fs.mkdirSync(oldRepo);
      fs.writeFileSync(path.join(oldRepo, 'package.json'), JSON.stringify({
        name: 'pi-hub', omp: { extensions: ['./index.ts'] },
      }));
      const root = path.join(tmpHome, 'workspace');
      const cwd = path.join(root, 'nested', 'folder');
      const agent = path.join(tmpHome, '.omp', 'agent');
      const xdgData = path.join(tmpHome, 'xdg-data');
      fs.mkdirSync(agent, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      const env = { XDG_DATA_HOME: xdgData };
      const checkConflict = (file: string) => {
        const result = runCliResult(['install', '--target=omp'], tmpHome, env, cwd);
        assert.equal(result.status, 1);
        assert.ok(result.stderr.includes(file), result.stderr);
        assert.equal(fs.existsSync(path.join(agent, 'extensions', 'pi-hud')), false);
        fs.unlinkSync(file);
      };
      const settings = path.join(agent, 'settings.json');
      fs.writeFileSync(settings, JSON.stringify({ extensions: [oldRepo] }));
      checkConflict(settings);
      const config = path.join(agent, 'config.yaml');
      fs.writeFileSync(config, `extensions:\n  - ${JSON.stringify(oldRepo)}\n`);
      checkConflict(config);
      fs.mkdirSync(path.join(root, '.omp'));
      const projectConfig = path.join(root, '.omp', 'config.yml');
      fs.writeFileSync(projectConfig, `extensions: [${JSON.stringify(oldRepo)}]\n`);
      checkConflict(projectConfig);

      for (const plugins of [path.join(root, '.omp', 'plugins'), path.join(xdgData, 'omp', 'plugins')]) {
        const link = path.join(plugins, 'node_modules', 'pi-hub');
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(oldRepo, link, process.platform === 'win32' ? 'junction' : 'dir');
        checkConflict(link);
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('uses Oh My Pi profile and config-directory paths for discovery and installation', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-omp-profile-test-'));
    try {
      const oldRepo = path.join(tmpHome, 'old-checkout');
      fs.mkdirSync(oldRepo);
      fs.writeFileSync(path.join(oldRepo, 'package.json'), JSON.stringify({
        name: 'pi-hub', omp: { extensions: ['./index.ts'] },
      }));
      const agent = path.join(tmpHome, '.myomp', 'profiles', 'work', 'agent');
      fs.mkdirSync(agent, { recursive: true });
      const config = path.join(agent, 'config.yaml');
      const env = { OMP_PROFILE: 'work', PI_CONFIG_DIR: '.myomp' };
      fs.writeFileSync(config, `extensions: [${JSON.stringify(oldRepo)}]\n`);
      const conflict = runCliResult(['install', '--target=omp'], tmpHome, env);
      assert.equal(conflict.status, 1);
      assert.ok(conflict.stderr.includes(config));
      fs.unlinkSync(config);
      runCli(['install', '--target=omp'], tmpHome, env);
      assert.equal(fs.lstatSync(path.join(agent, 'extensions', 'pi-hud')).isSymbolicLink(), true);
      assert.equal(fs.existsSync(path.join(agent, 'pi-hud', 'config.json')), true);
      assert.equal(fs.existsSync(path.join(tmpHome, '.omp', 'agent', 'extensions', 'pi-hud')), false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('uses PI_PROFILE as the fallback and checks the active XDG profile plugins', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-omp-xdg-profile-'));
    try {
      const legacy = path.join(tmpHome, 'old-checkout');
      fs.mkdirSync(legacy);
      fs.writeFileSync(path.join(legacy, 'package.json'), '{"name":"pi-hub","omp":{"extensions":["./index.ts"]}}');
      const XDG_DATA_HOME = path.join(tmpHome, 'data');
      const xdgPlugin = path.join(XDG_DATA_HOME, 'omp', 'profiles', 'work', 'plugins', 'node_modules', 'pi-hub');
      fs.mkdirSync(path.dirname(xdgPlugin), { recursive: true });
      fs.symlinkSync(legacy, xdgPlugin, process.platform === 'win32' ? 'junction' : 'dir');
      const agent = path.join(tmpHome, '.myomp', 'profiles', 'work', 'agent');
      const env = { PI_PROFILE: 'work', PI_CONFIG_DIR: '.myomp', XDG_DATA_HOME };
      const nativeEnv = { ...env, OMP_PROFILE: 'work', PI_PROFILE: 'ignored' };
      for (const profileEnv of [env, nativeEnv]) {
        const result = runCliResult(['install', '--target=omp'], tmpHome, profileEnv);
        assert.equal(result.status, 1);
        assert.ok(result.stderr.includes(xdgPlugin));
      }
      fs.unlinkSync(xdgPlugin);
      const project = path.join(tmpHome, 'project');
      const projectConfig = path.join(project, '.omp', 'config.yml');
      fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
      fs.writeFileSync(projectConfig, `extensions: [${JSON.stringify(legacy)}]\n`);
      const projectResult = runCliResult(['install', '--target=omp'], tmpHome, env, project);
      assert.equal(projectResult.status, 1);
      assert.ok(projectResult.stderr.includes(projectConfig));
      fs.unlinkSync(projectConfig);
      runCli(['install', '--target=omp'], tmpHome, env);
      assert.equal(fs.lstatSync(path.join(agent, 'extensions', 'pi-hud')).isSymbolicLink(), true);
      const unscoped = runCli(['config', 'path', '--target=omp'], tmpHome, {
        ...env, OMP_PROFILE: 'default', PI_CODING_AGENT_DIR: agent,
      });
      assert.ok(unscoped.includes(path.join(tmpHome, '.myomp', 'agent', 'pi-hud', 'config.json')));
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
