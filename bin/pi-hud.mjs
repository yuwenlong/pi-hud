#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const VERSION = "0.1.2";
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;

const [nodeMajor, nodeMinor] = process.versions.node
  .split(".")
  .map((n) => Number.parseInt(n, 10));
if (
  Number.isNaN(nodeMajor) ||
  nodeMajor < MIN_NODE_MAJOR ||
  (nodeMajor === MIN_NODE_MAJOR &&
    (Number.isNaN(nodeMinor) || nodeMinor < MIN_NODE_MINOR))
) {
  console.error(
    `❌ Error: pi-hud requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 (native TypeScript type stripping), current version is v${process.versions.node}.`
  );
  process.exit(1);
}

// npm packs the compiled config modules and leaves the source tsconfig out.
const [configDir, configExt] = fs.existsSync(new URL("../tsconfig.json", import.meta.url))
  ? ["../src/config", "ts"]
  : ["../dist/config", "js"];
const [
  { createDefaultConfig },
  { applyPreset, CONFIG_PRESETS },
  { loadHudConfig, resolveHudPaths, saveHudConfig },
] = await Promise.all([
  import(`${configDir}/defaults.${configExt}`),
  import(`${configDir}/presets.${configExt}`),
  import(`${configDir}/reader.${configExt}`),
]);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const IS_WIN = process.platform === "win32";

const SHORT_FLAGS = new Set(["-h", "-v", "-V", "-y", "-f"]);
const BOOLEAN_LONG_FLAGS = new Set([
  "help",
  "version",
  "purge",
  "json",
  "yes",
  "force",
]);
const VALID_TARGETS = new Set(["auto", "pi", "omp", "both"]);
const HUD_PACKAGE_NAMES = ["pi-hud", "pi-hub"];
const MANAGED_MARKER = "pi-hud-managed";

function skillLinks(agentDir) {
  return ["hud", "hud-config"].map((name) => ({
    name,
    link: path.join(agentDir, "skills", `pi-${name}`),
    source: path.join(REPO_ROOT, "skills", name),
  }));
}

function ompProjectDirs(configName) {
  const dirs = [];
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const configDir = path.join(dir, configName);
    if (fs.existsSync(configDir)) dirs.push(configDir);
    if (path.dirname(dir) === dir) return dirs;
  }
}

function resolveTargetPaths(env = process.env) {
  const homeDir =
    (env.HOME && env.HOME.trim()) ||
    (env.USERPROFILE && env.USERPROFILE.trim()) ||
    os.homedir();
  const piPaths = resolveHudPaths("pi", env);
  const ompPaths = resolveHudPaths("omp", env);
  const { agentDir: piAgentDir } = piPaths;
  const { agentDir: ompAgentDir } = ompPaths;
  const ompConfigName = env.PI_CONFIG_DIR?.trim() || ".omp";
  const ompHome = path.join(homeDir, ompConfigName);
  const ompBaseDir = env.OMP_HOME?.trim() ? path.resolve(env.OMP_HOME.trim()) : path.dirname(ompAgentDir);
  const scopedProfile = env.OMP_PROFILE?.trim() && env.OMP_PROFILE.trim() !== "default";
  const ompGlobalDirs = new Set([
    ompAgentDir,
    scopedProfile ? ompBaseDir : ompHome,
    ...(!scopedProfile ? [path.join(ompHome, "agent")] : []),
    ...(!scopedProfile && env.PI_CODING_AGENT_DIR?.trim() ? [path.resolve(env.PI_CODING_AGENT_DIR.trim())] : []),
    ...(!scopedProfile && env.XDG_CONFIG_HOME?.trim() ? [path.resolve(env.XDG_CONFIG_HOME.trim(), "omp")] : []),
  ]);
  const ompProjects = ompProjectDirs(ompConfigName);
  const xdgData = env.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share");

  return {
    homeDir,
    pi: {
      name: "pi",
      agentDir: piAgentDir,
      extensionsDir: path.join(piAgentDir, "extensions"),
      linkPath: path.join(piAgentDir, "extensions", "pi-hud"),
      skills: skillLinks(piAgentDir),
      paths: piPaths,
      settingsPath: path.join(piAgentDir, "settings.json"),
      authJsonPath: path.join(piAgentDir, "auth.json"),
      modelsJsonPath: path.join(piAgentDir, "models.json"),
    },
    omp: {
      name: "omp",
      agentDir: ompAgentDir,
      extensionsDir: path.join(ompAgentDir, "extensions"),
      linkPath: path.join(ompAgentDir, "extensions", "pi-hud"),
      skills: skillLinks(ompAgentDir),
      paths: ompPaths,
      authJsonPath: path.join(ompAgentDir, "auth.json"),
      modelsJsonPath: path.join(ompAgentDir, "models.json"),
      agentDbPath: path.join(ompAgentDir, "agent.db"),
      configDirs: [
        ...Array.from(ompGlobalDirs, (dir) => ({ dir, scope: "global" })),
        ...ompProjects.map((dir) => ({ dir, scope: "project" })),
      ],
      pluginsDirs: new Set([
        path.join(ompBaseDir, "plugins"),
        ...(!scopedProfile ? [path.join(ompHome, "plugins"), path.resolve(xdgData, "omp", "plugins")] : []),
        ...ompProjects.map((dir) => path.join(dir, "plugins")),
      ]),
    },
  };
}

function commandExists(cmd) {
  const checker = IS_WIN ? "where" : "which";
  const res = spawnSync(checker, [cmd], { stdio: "ignore" });
  return res.status === 0;
}

function detectInstalledTargets() {
  const targetPaths = resolveTargetPaths();
  const piInstalled =
    fs.existsSync(targetPaths.pi.agentDir) || commandExists("pi");
  const ompInstalled =
    fs.existsSync(targetPaths.omp.agentDir) || commandExists("omp");
  return { pi: piInstalled, omp: ompInstalled };
}

function resolveTargets(targetFlag) {
  const rawTarget = targetFlag === undefined ? "auto" : targetFlag;
  if (typeof rawTarget !== "string") {
    console.error(
      `❌ Error: Invalid --target value. Expected one of: auto, pi, omp, both.`
    );
    process.exit(1);
  }
  const normalized = rawTarget.trim().toLowerCase();
  if (!VALID_TARGETS.has(normalized)) {
    console.error(
      `❌ Error: Invalid --target "${rawTarget}". Expected one of: auto, pi, omp, both.`
    );
    process.exit(1);
  }
  if (normalized === "pi") return ["pi"];
  if (normalized === "omp") return ["omp"];
  if (normalized === "both") return ["pi", "omp"];

  const detected = detectInstalledTargets();
  const list = [];
  if (detected.pi) list.push("pi");
  if (detected.omp) list.push("omp");
  if (list.length === 0) {
    // Fallback to pi if neither directory nor binary is detected yet
    return ["pi"];
  }
  return list;
}

function isOptionToken(token) {
  if (!token) return false;
  if (token === "--") return true;
  if (token.startsWith("--") && token.length > 2) return true;
  if (SHORT_FLAGS.has(token)) return true;
  return false;
}

function parseFlags(args) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        flags[key] = val;
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (
          !BOOLEAN_LONG_FLAGS.has(key) &&
          next !== undefined &&
          !isOptionToken(next)
        ) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (SHORT_FLAGS.has(arg)) {
      const key = arg.slice(1);
      flags[key] = true;
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;
  const content = JSON.stringify(data, null, 2) + "\n";
  try {
    const writeOpts =
      mode !== undefined ? { encoding: "utf8", mode } : { encoding: "utf8" };
    fs.writeFileSync(tmpFile, content, writeOpts);
    if (mode !== undefined && !IS_WIN) {
      fs.chmodSync(tmpFile, mode);
    }
    fs.renameSync(tmpFile, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) {
        fs.unlinkSync(tmpFile);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

function isLinkTo(linkPath, source) {
  try {
    return fs.lstatSync(linkPath).isSymbolicLink() && isSameDirectory(linkPath, source);
  } catch {
    return false;
  }
}

function isSameDirectory(left, right) {
  if (left === right) return true;
  try {
    const leftStat = fs.statSync(left, { bigint: true });
    const rightStat = fs.statSync(right, { bigint: true });
    if (!leftStat.isDirectory() || !rightStat.isDirectory()) return false;
    return (leftStat.ino !== 0n && leftStat.ino === rightStat.ino && leftStat.dev === rightStat.dev) ||
      fs.realpathSync.native(left) === fs.realpathSync.native(right);
  } catch {
    return false;
  }
}

function createDirectoryLink(linkPath, source) {
  if (isLinkTo(linkPath, source)) return;
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(source, linkPath, IS_WIN ? "junction" : "dir");
  } catch (err) {
    if (err?.code !== "EEXIST" || !isLinkTo(linkPath, source)) throw err;
  }
}

function checkPiTokenStatsInstalled() {
  const targetPaths = resolveTargetPaths();
  const settings = readJsonSafe(targetPaths.pi.settingsPath, {});
  const packages = Array.isArray(settings?.packages) ? settings.packages : [];
  const inPackages = packages.some(
    (pkg) =>
      typeof pkg === "string" && pkg.includes("@liziy/token-stats")
  );
  const extDir = path.join(targetPaths.pi.extensionsDir, "token-stats");
  const inExtensions = fs.existsSync(extDir);
  return inPackages || inExtensions;
}

function checkExtensionExists(target, extName) {
  const targetPaths = resolveTargetPaths();
  const info = targetPaths[target];
  if (!info) return false;
  return (
    fs.existsSync(path.join(info.extensionsDir, extName)) ||
    fs.existsSync(path.join(info.extensionsDir, `${extName}.ts`)) ||
    fs.existsSync(path.join(info.extensionsDir, `${extName}.js`))
  );
}

function readLocalHudPackage(sourcePath) {
  try {
    const resolved = fs.realpathSync.native(sourcePath);
    const file = fs.statSync(resolved).isFile();
    const parent = path.dirname(resolved);
    const root = file ? (path.basename(parent) === "dist" ? path.dirname(parent) : parent) : resolved;
    const pkg = readJsonSafe(path.join(root, "package.json"));
    const matches = HUD_PACKAGE_NAMES.includes(pkg?.name) &&
      [pkg.pi, pkg.omp].some((manifest) =>
        Array.isArray(manifest?.extensions) && manifest.extensions.some((entry) =>
          typeof entry === "string" && /^\.\/(dist\/)?index\.[jt]s$/.test(entry) &&
          (!file || path.resolve(root, entry) === resolved)));
    return matches ? { root, pkg } : undefined;
  } catch {
    return undefined;
  }
}

function isLocalHudSource(sourcePath) {
  return Boolean(readLocalHudPackage(sourcePath));
}

function matchesOfficialHudRepo(source) {
  if (typeof source !== "string") return false;
  const explicit = /^(?:git:\s*)?(?:https?|ssh|git):\/\/(?:[^/]+@)?github\.com(?::\d+)?\/yuwenlong\/pi-hu[bd](?:\.git)?\/?(?:[@#].+)?$/i;
  const gitPrefixed = /^git:\s*(?:github\.com\/|git@github\.com:|github:)?yuwenlong\/pi-hu[bd](?:\.git)?\/?(?:[@#].+)?$/i;
  return explicit.test(source) || gitPrefixed.test(source);
}

function ownsLocalHudSource(sourcePath) {
  const local = readLocalHudPackage(sourcePath);
  if (!local) return false;
  if (isSameDirectory(local.root, REPO_ROOT)) return true;
  const repository = local.pkg.repository;
  const metadataUrl = typeof repository === "string" ? repository : repository?.url;
  const officialManifest = typeof metadataUrl === "string" && matchesOfficialHudRepo(metadataUrl.replace(/^git\+/, ""));
  if (metadataUrl && !officialManifest) return false;
  if (lstatIfPresent(path.join(local.root, ".git"))) {
    const origin = spawnSync("git", ["-C", local.root, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 2000 });
    if (origin.status === 0) return matchesOfficialHudRepo(origin.stdout.trim().replace(/^git@github\.com:/, "git:git@github.com:"));
  }
  return officialManifest;
}

function matchesHudPath(source, baseDir, homeDir, checkPath = isLocalHudSource) {
  if (typeof source !== "string" || !source.trim()) return false;
  try {
    const value = source.trim();
    const resolved = value.startsWith("file://") ? fileURLToPath(value)
      : /^~[\\/]/.test(value) ? path.resolve(homeDir, value.slice(2))
      : path.resolve(baseDir, value);
    return checkPath(resolved);
  } catch {
    return false;
  }
}

function matchesPiHudSource(entry, settingsPath, homeDir, checkPath = isLocalHudSource) {
  const raw = typeof entry === "string" ? entry : entry?.source;
  const source = typeof raw === "string" ? raw.trim() : "";
  if (!source) return false;
  return matchesOfficialHudRepo(source) || matchesHudPath(source, path.dirname(settingsPath), homeDir, checkPath);
}

function findOmpPlugin(pluginsDirs) {
  for (const dir of pluginsDirs) {
    const manifestPath = path.join(dir, "package.json");
    const manifest = readJsonSafe(manifestPath);
    for (const name of HUD_PACKAGE_NAMES) {
      // OMP needs a present package to load a linked plugin. A lock entry can outlive the link target.
      for (const candidate of [path.join(dir, name), path.join(dir, "node_modules", name)]) {
        if (fs.existsSync(candidate)) return candidate;
      }
      if ([manifest?.dependencies, manifest?.devDependencies].some((deps) => Object.hasOwn(deps ?? {}, name))) {
        return manifestPath;
      }
    }
  }
}

function readOmpYamlExtensions(configPath, scope) {
  const configDir = path.dirname(configPath);
  const result = spawnSync("omp", ["config", "list", `--scope=${scope}`, "--json"], {
    encoding: "utf8",
    cwd: scope === "project" ? path.dirname(configDir) : process.cwd(),
    env: scope === "global" ? { ...process.env, OMP_PROFILE: "default", PI_CODING_AGENT_DIR: configDir } : process.env,
    timeout: 2500,
  });
  if (result.status === 0) {
    try {
      const entries = JSON.parse(result.stdout)?.extensions?.value;
      if (Array.isArray(entries)) return entries;
      if (entries !== undefined) return [];
    } catch {
      // Some older releases do not support scoped JSON output.
    }
  }

  // The native command handles YAML. This fallback covers ordinary path lists before omp is installed.
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const field = /^(?:extensions|"extensions"|'extensions')[ \t]*:[ \t]*(.*)$/m.exec(raw);
    if (!field) return [];
    const inline = field[1].split(/\s+#/)[0].trim();
    if (inline) return JSON.parse(inline) ?? [];
    const entries = [];
    for (const line of raw.slice(field.index + field[0].length).split(/\r?\n/).slice(1)) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      const item = /^\s*-\s+(.+)$/.exec(line);
      if (!item) return /^\s/.test(line) ? null : entries;
      const value = item[1].split(/\s+#/)[0].trim();
      if (value.startsWith('"')) entries.push(JSON.parse(value));
      else if (/^'[^']*'$/.test(value)) entries.push(value.slice(1, -1));
      else if (/^[^!&*'\[\]{>|]/.test(value)) entries.push(value);
      else return null;
    }
    return entries;
  } catch {
    return null;
  }
}

function findOmpRegistration(info, homeDir) {
  const plugin = findOmpPlugin(info.pluginsDirs);
  if (plugin) return plugin;
  for (const { dir, scope } of info.configDirs) {
    const bases = [dir, scope === "project" ? path.dirname(dir) : process.cwd()];
    const matches = (entries) => Array.isArray(entries) && entries.some((entry) => {
      const source = typeof entry === "string" ? entry : entry?.path ?? entry?.source;
      return bases.some((base) => matchesHudPath(source, base, homeDir));
    });
    const settingsPath = path.join(dir, "settings.json");
    if (matches(readJsonSafe(settingsPath)?.extensions)) return settingsPath;
    for (const filename of ["config.yml", "config.yaml"]) {
      const configPath = path.join(dir, filename);
      if (fs.existsSync(configPath)) {
        const entries = readOmpYamlExtensions(configPath, scope);
        if (entries === null || matches(entries)) return configPath;
      }
    }
  }
}

function findHudRegistration(info, homeDir, allowedLinks) {
  const projectDir = path.resolve(".pi");
  const configDirs = info.name === "pi" ? [projectDir] : info.configDirs.map(({ dir }) => dir);
  for (const dir of new Set([info.extensionsDir, ...configDirs.map((dir) => path.join(dir, "extensions"))])) {
    for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const candidate = path.join(dir, entry);
      if (allowedLinks?.has(candidate) && isLinkTo(candidate, REPO_ROOT)) continue;
      if (HUD_PACKAGE_NAMES.includes(entry.replace(/\.[jt]s$/, "")) || isLocalHudSource(candidate)) return candidate;
    }
  }

  if (info.name === "omp") return findOmpRegistration(info, homeDir);

  for (const settingsPath of [info.settingsPath, path.join(projectDir, "settings.json")]) {
    const settings = readJsonSafe(settingsPath);
    const packages = Array.isArray(settings?.packages) ? settings.packages : [];
    const extensions = Array.isArray(settings?.extensions) ? settings.extensions : [];
    if ([...packages, ...extensions].some((entry) =>
      matchesPiHudSource(entry, settingsPath, homeDir) ||
      /^npm:pi-hu[bd](?:@.+)?$/.test(typeof entry === "string" ? entry : entry?.source))) {
      return settingsPath;
    }
  }
}

function existingConfigPath(paths) {
  return [paths.configFile, paths.legacyConfigFile].find((file) => file && fs.existsSync(file));
}

function lstatIfPresent(file) {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return undefined;
    throw err;
  }
}

function managedLinks(marker) {
  if (!marker || !lstatIfPresent(path.dirname(marker))?.isDirectory() || !lstatIfPresent(marker)?.isFile()) return null;
  try {
    const [owner, ...records] = fs.readFileSync(marker, "utf8").trimEnd().split(/\r?\n/);
    if (owner !== "pi-hud") return null;
    const links = records.map((entry) => JSON.parse(entry));
    return links.every((link) => typeof link === "string" && path.isAbsolute(link)) ? links : null;
  } catch {
    return null;
  }
}

function recordManagedLinks(marker, links) {
  const recorded = managedLinks(marker);
  if (recorded === null) return;
  const missing = links.filter((link) => !recorded.includes(link));
  if (missing.length) fs.appendFileSync(marker, missing.map((link) => `${JSON.stringify(link)}\n`).join(""));
}

function managedDataMarker(paths) {
  return path.join(paths.dataDir, `.${MANAGED_MARKER}`);
}

function managedCheckoutMarker() {
  return path.join(REPO_ROOT, ".git", MANAGED_MARKER);
}

function findInstallConfigConflict(paths, placement, quotaMode) {
  if (existingConfigPath(paths) && !placement && !quotaMode) return;
  const data = lstatIfPresent(paths.dataDir);
  if (data && !data.isDirectory()) return paths.dataDir;
  const config = lstatIfPresent(paths.configFile);
  if (config && (!config.isFile() || managedLinks(managedDataMarker(paths)) === null)) return paths.configFile;
}

function initInstallConfig(info, placement, quotaMode) {
  const { paths } = info;
  const configPath = existingConfigPath(paths);
  if (configPath && !placement && !quotaMode) {
    console.log(`[${info.name}] Preserved existing config: ${configPath}`);
    return;
  }
  const mayClaim = !lstatIfPresent(paths.configFile) && !lstatIfPresent(paths.quotaCacheFile);
  const overrides = {};
  if (placement) overrides.placement = placement;
  if (quotaMode) overrides.display = { quotaStyle: quotaMode };
  saveHudConfig(paths, overrides);
  if (mayClaim && lstatIfPresent(paths.dataDir)?.isDirectory()) {
    try {
      fs.writeFileSync(managedDataMarker(paths), "pi-hud\n", { mode: 0o600, flag: "wx" });
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  console.log(`[${info.name}] Initialized config: ${paths.configFile}`);
}

function runInstall(flags) {
  const targetPaths = resolveTargetPaths();
  const targets = resolveTargets(flags.target);
  const validPlacements = ["auto", "footer", "widget"];
  const validQuotas = ["active", "table", "compact", "minimal"];

  let placement;
  if (flags.placement !== undefined) {
    if (
      typeof flags.placement !== "string" ||
      !validPlacements.includes(flags.placement)
    ) {
      console.error(
        `❌ Error: Invalid --placement "${String(flags.placement)}". Expected one of: ${validPlacements.join(", ")}.`
      );
      process.exit(1);
    }
    placement = flags.placement;
  }

  let quotaMode;
  if (flags.quota !== undefined) {
    if (typeof flags.quota !== "string" || !validQuotas.includes(flags.quota)) {
      console.error(
        `❌ Error: Invalid --quota "${String(flags.quota)}". Expected one of: ${validQuotas.join(", ")}.`
      );
      process.exit(1);
    }
    quotaMode = flags.quota;
  }

  const allowedLinks = new Set([targetPaths.pi.linkPath, targetPaths.omp.linkPath]);
  for (const t of targets) {
    const info = targetPaths[t];
    const configConflict = findInstallConfigConflict(info.paths, placement, quotaMode);
    if (configConflict) {
      console.error(`❌ Error: [${t}] Cannot write to an unmanaged configuration path: ${configConflict}`);
      process.exit(1);
    }
    const skillConflict = info.skills.find(({ link, source }) => lstatIfPresent(link) && !isLinkTo(link, source));
    const conflict = findHudRegistration(info, targetPaths.homeDir, allowedLinks) || skillConflict?.link;
    if (conflict) {
      console.error(`❌ Error: [${t}] Existing HUD registration or occupied resource path: ${conflict}`);
      console.error("Check the path and follow the README upgrade steps before retrying.");
      process.exit(1);
    }
  }

  console.log(`pi-hud v${VERSION} installer`);
  console.log(`Repository root: ${REPO_ROOT}`);
  console.log(`Target engine(s): ${targets.join(", ")}\n`);

  for (const t of targets) {
    const info = targetPaths[t];
    initInstallConfig(info, placement, quotaMode);
    const links = [info.linkPath, ...info.skills.map(({ link }) => link)];
    recordManagedLinks(managedDataMarker(info.paths), links);
    recordManagedLinks(managedCheckoutMarker(), links);
    createDirectoryLink(info.linkPath, REPO_ROOT);
    console.log(`[${t}] Linked extension: ${info.linkPath} -> ${REPO_ROOT}`);
    for (const { link, source } of info.skills) {
      createDirectoryLink(link, source);
      console.log(`[${t}] Linked skill: ${link}`);
    }

    if (t === "pi" && checkPiTokenStatsInstalled()) {
      if (!placement) {
        console.log(
          `\n⚠️  检测到已安装 @liziy/token-stats。pi-hud 默认使用 footer 模式（可在 pi 中输入 /hud placement widget 切换为与 token-stats 并存的 widget 模式，或在 settings.json 中停用 token-stats）。`
        );
      }
    }
  }

  console.log(
    `\n✅ pi-hud installation complete! Restart pi / omp or run '/hud' in your session.`
  );
}

function cleanupPiSettingsPackages(settingsPath, homeDir) {
  const settings = readJsonSafe(settingsPath, null);
  if (!settings || !Array.isArray(settings.packages)) return false;

  const beforeLen = settings.packages.length;
  settings.packages = settings.packages.filter((entry) => !matchesPiHudSource(entry, settingsPath, homeDir, ownsLocalHudSource));

  if (settings.packages.length !== beforeLen) {
    const stat = fs.lstatSync(settingsPath);
    if (!stat.isFile()) return false;
    writeJsonAtomic(settingsPath, settings, stat.mode & 0o777);
    return true;
  }
  return false;
}

function isHudSkillLink(linkPath, name) {
  const link = inspectLinkStatus(linkPath);
  if (!link.isSymlink || !link.valid || path.basename(link.target) !== name) return false;
  const parent = path.dirname(link.target);
  return path.basename(parent) === "skills" && ownsLocalHudSource(path.dirname(parent));
}

function purgeOwnedData(paths) {
  const marker = managedDataMarker(paths);
  const links = managedLinks(marker);
  if (links === null || links.some((link) => fs.existsSync(link))) return;
  for (const file of [paths.configFile, paths.quotaCacheFile, marker]) {
    if (lstatIfPresent(file)?.isFile()) fs.unlinkSync(file);
  }
  try {
    fs.rmdirSync(paths.dataDir);
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err?.code)) throw err;
  }
  console.log(`Purged config and cache files from ${paths.dataDir}`);
}

function checkoutHasOnlyUpstreamData(gitDir) {
  if (lstatIfPresent(path.join(gitDir, "worktrees"))) return false;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
  env.GIT_ALLOW_PROTOCOL = "";
  env.GIT_OPTIONAL_LOCKS = "0";
  const git = (...args) => {
    const result = spawnSync("git", [
      "--git-dir", gitDir, "--work-tree", REPO_ROOT,
      "-c", "core.fsmonitor=false", ...args,
    ], { env, encoding: "utf8", timeout: 3000 });
    return !result.error && result.status === 0 && !result.stderr.trim() ? result.stdout.trim() : null;
  };

  const originHead = "refs/remotes/origin/HEAD";
  const originPrefix = "refs/remotes/origin/";
  const upstream = git("symbolic-ref", "-q", originHead);
  if (!upstream?.startsWith(originPrefix)) return false;
  const branch = `refs/heads/${upstream.slice(originPrefix.length)}`;
  if (git("symbolic-ref", "-q", "HEAD") !== branch) return false;

  const refFormat = "--format=%(refname) %(objectname)";
  const refList = git("for-each-ref", refFormat);
  if (!refList) return false;
  const refs = new Map(refList.split(/\r?\n/).map((line) => line.split(" ")));
  const tip = refs.get(upstream);
  if (!tip || refs.size !== 3 || refs.get(branch) !== tip || refs.get(originHead) !== tip) return false;

  // A depth-one fetch can leave previous upstream tips outside the current shallow history.
  const upstreamLog = git("reflog", "show", "--format=%H", upstream);
  const cloneLog = git("reflog", "show", "--format=%H", originHead);
  if (upstreamLog === null || cloneLog === null) return false;
  const knownTips = new Set([tip, ...upstreamLog.split(/\r?\n/), ...cloneLog.split(/\r?\n/)]);
  knownTips.delete("");
  return git("fsck", "--no-reflogs", "--unreachable", "--no-progress", ...knownTips) === "" &&
    git("status", "--porcelain", "--untracked-files=all", "--ignored") === "" &&
    git("for-each-ref", refFormat) === refList;
}

function purgeManagedCheckout() {
  if (!lstatIfPresent(REPO_ROOT)?.isDirectory() || !isLocalHudSource(REPO_ROOT)) return;
  const marker = managedCheckoutMarker();
  const links = managedLinks(marker);
  if (links === null || links.length === 0 || links.some((link) => fs.existsSync(link))) return;
  const cwdRelative = path.relative(REPO_ROOT, process.cwd());
  if (!cwdRelative || (!cwdRelative.startsWith(`..${path.sep}`) && cwdRelative !== ".." && !path.isAbsolute(cwdRelative))) return;
  if (!checkoutHasOnlyUpstreamData(path.dirname(marker))) {
    console.log(`Preserved managed checkout at ${REPO_ROOT} (local or unverified Git state).`);
    return;
  }
  fs.rmSync(REPO_ROOT, { recursive: true });
  console.log(`Removed managed checkout: ${REPO_ROOT}`);
}

function runUninstall(flags) {
  const targetPaths = resolveTargetPaths();
  const targetArg = flags.target === undefined ? "both" : flags.target;
  const targets = resolveTargets(targetArg);
  const purge = Boolean(flags.purge);
  const hosts = [targetPaths.pi, targetPaths.omp];

  console.log(`pi-hud v${VERSION} uninstaller`);
  for (const t of targets) {
    const info = targetPaths[t];
    const shared = hosts.some((other) => !targets.includes(other.name) && isSameDirectory(other.agentDir, info.agentDir));
    const link = inspectLinkStatus(info.linkPath);
    if (shared) {
      console.log(`[${t}] Preserved the extension and skills shared by both hosts: ${info.agentDir}`);
    } else if (link.isSymlink && ownsLocalHudSource(info.linkPath)) {
      fs.unlinkSync(info.linkPath);
      console.log(`[${t}] Removed extension link: ${info.linkPath}`);
    } else if (link.installed) {
      console.log(`[${t}] Preserved unmanaged extension path: ${info.linkPath}`);
    } else {
      console.log(`[${t}] Extension link not found: ${info.linkPath}`);
    }
    for (const { link, name } of info.skills) {
      if (!shared && isHudSkillLink(link, name)) {
        fs.unlinkSync(link);
        console.log(`[${t}] Removed skill link: ${link}`);
      }
    }

    if (t === "pi" && cleanupPiSettingsPackages(info.settingsPath, targetPaths.homeDir)) {
      console.log(`[pi] Cleaned pi-hud entry from ${info.settingsPath}`);
    }
    if (t === "omp") {
      const registration = findOmpRegistration(info, targetPaths.homeDir);
      if (registration) console.log(`[omp] See the README for removing the separate Oh My Pi registration: ${registration}`);
    }
  }

  if (purge) {
    const remaining = hosts.filter((info) => findHudRegistration(info, targetPaths.homeDir));
    const pathsByDir = new Map(targets.map((t) => [targetPaths[t].paths.dataDir, targetPaths[t].paths]));
    for (const [dir, paths] of pathsByDir) {
      if (!remaining.some((host) => isSameDirectory(host.paths.dataDir, dir))) purgeOwnedData(paths);
    }
    if (remaining.length === 0) purgeManagedCheckout();
  }

  console.log(`\n✅ pi-hud uninstall complete.`);
}

function inspectCredentialsSafe() {
  const targetPaths = resolveTargetPaths();
  const found = [];
  const seen = new Set();

  const record = (provider, sourceType) => {
    const label = `${provider} (${sourceType})`;
    if (!seen.has(label)) {
      seen.add(label);
      found.push({ provider, type: sourceType, label });
    }
  };

  for (const t of ["pi", "omp"]) {
    const info = targetPaths[t];
    const authData = readJsonSafe(info.authJsonPath, null);
    if (authData && typeof authData === "object") {
      for (const [provider, entry] of Object.entries(authData)) {
        if (!entry || typeof entry !== "object") continue;
        const credType =
          typeof entry.type === "string"
            ? entry.type
            : entry.access || entry.refresh || entry.accessToken
              ? "oauth"
              : entry.key || entry.apiKey
                ? "api_key"
                : "configured";
        record(provider, `${credType} in ${t}/auth.json`);
      }
    }

    const modelsData = readJsonSafe(info.modelsJsonPath, null);
    const providersObj =
      modelsData && typeof modelsData.providers === "object"
        ? modelsData.providers
        : null;
    if (providersObj) {
      for (const [provider, entry] of Object.entries(providersObj)) {
        if (entry && typeof entry === "object" && entry.apiKey) {
          record(provider, `api_key in ${t}/models.json`);
        }
      }
    }
  }

  // Inspect omp agent.db via sqlite3 CLI if present (never outputs secret values)
  if (fs.existsSync(targetPaths.omp.agentDbPath) && commandExists("sqlite3")) {
    try {
      const res = spawnSync(
        "sqlite3",
        [
          targetPaths.omp.agentDbPath,
          "SELECT DISTINCT provider, type FROM auth_credentials WHERE disabled = 0;",
        ],
        { encoding: "utf8", timeout: 2000 }
      );
      if (res.status === 0 && res.stdout) {
        const lines = res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        for (const line of lines) {
          const [prov, type] = line.split("|");
          if (prov) {
            record(prov, `${type || "credential"} in agent.db`);
          }
        }
      }
    } catch {
      // Ignore sqlite inspection errors
    }
  } else if (fs.existsSync(targetPaths.omp.agentDbPath)) {
    record("omp-agent-db", "sqlite in agent.db");
  }

  // Check well-known environment variables (boolean presence only)
  const envMap = [
    ["ANTHROPIC_API_KEY", "anthropic"],
    ["OPENAI_API_KEY", "openai"],
    ["KIMI_API_KEY", "kimi-coding"],
    ["MOONSHOT_API_KEY", "moonshot"],
    ["ZHIPU_API_KEY", "zhipu"],
    ["GLM_API_KEY", "glm"],
    ["ZAI_API_KEY", "zai"],
    ["MINIMAX_API_KEY", "minimax"],
    ["DEEPSEEK_API_KEY", "deepseek"],
    ["GEMINI_API_KEY", "gemini"],
  ];
  for (const [envVar, provider] of envMap) {
    if (process.env[envVar] && process.env[envVar].trim().length > 0) {
      record(provider, "api_key in env");
    }
  }

  return found;
}

function inspectLinkStatus(linkPath) {
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(linkPath);
      const resolved = path.resolve(path.dirname(linkPath), target);
      const exists = fs.existsSync(resolved);
      return {
        installed: true,
        isSymlink: true,
        target: resolved,
        valid: exists,
      };
    }
    return {
      installed: true,
      isSymlink: false,
      target: linkPath,
      valid: true,
    };
  } catch {
    return {
      installed: false,
      isSymlink: false,
      target: null,
      valid: false,
    };
  }
}

function inspectConfigStatus(configPath) {
  if (!fs.existsSync(configPath)) {
    return { exists: false, valid: true, path: configPath, config: null };
  }
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    return { exists: true, valid: true, path: configPath, config: parsed };
  } catch (err) {
    return {
      exists: true,
      valid: false,
      path: configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function runDoctor(flags) {
  const targetPaths = resolveTargetPaths();
  const [major, minor] = process.versions.node
    .split(".")
    .map((n) => Number.parseInt(n, 10));
  const nodeOk =
    major > MIN_NODE_MAJOR ||
    (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);

  const installedTargets = detectInstalledTargets();
  const credentials = inspectCredentialsSafe();

  const report = {
    version: VERSION,
    repoRoot: REPO_ROOT,
    node: {
      version: process.versions.node,
      supported: nodeOk,
      requirement: `>=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`,
    },
    targets: {
      pi: {
        installed: installedTargets.pi,
        binaryInPath: commandExists("pi"),
        agentDirExists: fs.existsSync(targetPaths.pi.agentDir),
        extensionLink: inspectLinkStatus(targetPaths.pi.linkPath),
        config: inspectConfigStatus(existingConfigPath(targetPaths.pi.paths) ?? targetPaths.pi.paths.configFile),
        coexistence: {
          tokenStats: checkPiTokenStatsInstalled(),
          rtk: checkExtensionExists("pi", "rtk"),
          planGuard: checkExtensionExists("pi", "plan-guard"),
        },
      },
      omp: {
        installed: installedTargets.omp,
        binaryInPath: commandExists("omp"),
        agentDirExists: fs.existsSync(targetPaths.omp.agentDir),
        extensionLink: inspectLinkStatus(targetPaths.omp.linkPath),
        config: inspectConfigStatus(existingConfigPath(targetPaths.omp.paths) ?? targetPaths.omp.paths.configFile),
        coexistence: {
          rtk: checkExtensionExists("omp", "rtk"),
        },
      },
    },
    credentials: credentials.map((c) => c.label),
  };

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`pi-hud Doctor (v${VERSION})`);
  console.log(`========================================`);
  console.log(
    `Node.js:      v${report.node.version} ${report.node.supported ? "✅" : `❌ (requires ${report.node.requirement})`}`
  );
  console.log(`Repo Root:    ${REPO_ROOT}`);

  for (const t of ["pi", "omp"]) {
    const tRep = report.targets[t];
    console.log(`\nTarget [${t}]:`);
    console.log(
      `  Engine:     ${tRep.installed ? "✅ Detected" : "⚪ Not detected"} (binary=${tRep.binaryInPath ? "yes" : "no"}, dir=${tRep.agentDirExists ? "yes" : "no"})`
    );
    if (tRep.extensionLink.installed) {
      console.log(
        `  Symlink:    ${tRep.extensionLink.valid ? "✅" : "❌ Broken"} ${targetPaths[t].linkPath} -> ${tRep.extensionLink.target}`
      );
    } else {
      console.log(`  Symlink:    ⚪ Not linked (${targetPaths[t].linkPath})`);
    }
    if (tRep.config.exists) {
      console.log(
        `  Config:     ${tRep.config.valid ? "✅ Valid" : `❌ Invalid (${tRep.config.error})`} (${tRep.config.path})`
      );
    } else {
      console.log(
        `  Config:     ⚪ Default (no custom file at ${tRep.config.path})`
      );
    }
    const co = Object.entries(tRep.coexistence)
      .filter(([, v]) => v)
      .map(([k]) => k);
    console.log(
      `  Coexisting: ${co.length > 0 ? co.join(", ") : "none detected"}`
    );
  }

  console.log(`\nConfigured Provider Credentials (metadata only):`);
  if (report.credentials.length === 0) {
    console.log(`  ⚪ No provider credentials detected`);
  } else {
    for (const label of report.credentials) {
      console.log(`  🔑 ${label}`);
    }
  }
}

function normalizeConfigKeyPath(keyPath) {
  if (!keyPath) return keyPath;
  if (keyPath === "quotaStyle" || keyPath === "quota.mode" || keyPath === "quotaMode") {
    return "display.quotaStyle";
  }
  if (keyPath === "lang") {
    return "language";
  }
  return keyPath;
}

const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function getByDotPath(obj, keyPath) {
  if (!keyPath) return obj;
  const normalized = normalizeConfigKeyPath(keyPath);
  const parts = normalized.split(".");
  if (parts.some((p) => UNSAFE_KEYS.has(p))) {
    return undefined;
  }
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur;
}

function setByDotPath(obj, keyPath, value) {
  const normalized = normalizeConfigKeyPath(keyPath);
  const parts = normalized.split(".");
  if (parts.some((p) => UNSAFE_KEYS.has(p))) {
    return false;
  }
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] == null || typeof cur[p] !== "object") {
      cur[p] = {};
    }
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
  return true;
}

function parseConfigValue(rawVal) {
  if (rawVal === "true") return true;
  if (rawVal === "false") return false;
  if (rawVal === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(rawVal)) {
    return Number(rawVal);
  }
  if (
    (rawVal.startsWith("{") && rawVal.endsWith("}")) ||
    (rawVal.startsWith("[") && rawVal.endsWith("]"))
  ) {
    try {
      return JSON.parse(rawVal);
    } catch {
      return rawVal;
    }
  }
  return rawVal;
}

function runConfig(positionals, flags) {
  const action = (positionals[0] || "get").toLowerCase();
  const targets = resolveTargets(flags.target);

  if (action === "path") {
    for (const t of targets) {
      const paths = resolveHudPaths(t);
      console.log(`${t}: ${paths.configFile}`);
    }
    return;
  }

  if (action === "get") {
    const key = positionals[1];
    for (const t of targets) {
      const paths = resolveHudPaths(t);
      const cfg = loadHudConfig(paths);
      const val = key ? getByDotPath(cfg, key) : cfg;
      console.log(`[${t}] (${existingConfigPath(paths) ?? paths.configFile}):`);
      console.log(
        typeof val === "object" ? JSON.stringify(val, null, 2) : String(val)
      );
    }
    return;
  }

  if (action === "set") {
    const key = positionals[1];
    const rawVal = positionals[2];
    if (!key || rawVal === undefined) {
      console.error(`Usage: pi-hud config set <key> <value>`);
      process.exit(1);
    }
    const normalizedKey = normalizeConfigKeyPath(key);
    const parsedVal = parseConfigValue(rawVal);
    for (const t of targets) {
      const paths = resolveHudPaths(t);
      const cfg = loadHudConfig(paths);
      setByDotPath(cfg, normalizedKey, parsedVal);
      saveHudConfig(paths, cfg);
      console.log(`[${t}] Updated ${normalizedKey} = ${JSON.stringify(parsedVal)}`);
    }
    return;
  }

  if (action === "preset") {
    const presetName = (positionals[1] || "").toLowerCase();
    if (!CONFIG_PRESETS[presetName]) {
      console.error(
        `Invalid preset "${presetName}". Available presets: minimal, essential, full`
      );
      process.exit(1);
    }
    for (const t of targets) {
      const paths = resolveHudPaths(t);
      const nextCfg = applyPreset(loadHudConfig(paths), presetName);
      saveHudConfig(paths, nextCfg);
      console.log(`[${t}] Applied preset "${presetName}"`);
    }
    return;
  }

  if (action === "reset") {
    for (const t of targets) {
      const paths = resolveHudPaths(t);
      const cfg = createDefaultConfig();
      writeJsonAtomic(paths.configFile, cfg, 0o600);
      console.log(`[${t}] Reset configuration to defaults (${paths.configFile})`);
    }
    return;
  }

  console.error(
    `Unknown config subcommand "${action}". Available: get, set, preset, reset, path`
  );
  process.exit(1);
}

function printHelp() {
  console.log(`pi-hud v${VERSION} — Real-time HUD Statusline & Quota Monitor for pi & Oh My Pi (omp)

Usage:
  pi-hud <command> [options]

Commands:
  install     Link pi-hud extension and initialize configuration
              Options:
                --target=auto|pi|omp|both       Target agent engine (default: auto)
                --placement=auto|footer|widget  HUD placement mode (default: auto)
                --quota=active|table|compact|minimal  Quota display mode
  uninstall   Remove pi-hud extension symlinks
              Options:
                --target=auto|pi|omp|both       Target agent engine (default: both)
                --purge                         Delete unused installer-owned data and checkout
  doctor      Inspect environment, symlink health, coexistence, and provider credentials
              Options:
                --json                          Output diagnostics as JSON
  config      View or modify configuration files
              Subcommands:
                pi-hud config get [key]
                pi-hud config set <key> <value>
                pi-hud config preset <minimal|essential|full>
                pi-hud config reset
                pi-hud config path
  help        Show this help message
`);
}

function main() {
  const rawArgs = process.argv.slice(2);
  const { flags, positionals } = parseFlags(rawArgs);
  const cmd = (positionals[0] || "").toLowerCase();

  if (flags.version || flags.v || flags.V || cmd === "version") {
    console.log(VERSION);
    return;
  }

  if (flags.help || flags.h || cmd === "help" || !cmd) {
    printHelp();
    return;
  }

  switch (cmd) {
    case "install":
      runInstall(flags);
      break;
    case "uninstall":
      runUninstall(flags);
      break;
    case "doctor":
      runDoctor(flags);
      break;
    case "config":
      runConfig(positionals.slice(1), flags);
      break;
    default:
      console.error(`Unknown command: ${cmd}\n`);
      printHelp();
      process.exit(1);
  }
}

main();
