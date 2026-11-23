#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const VERSION = "0.1.0";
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
    `❌ Error: pi-hub requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 (native TypeScript type stripping), current version is v${process.versions.node}.`
  );
  process.exit(1);
}

const [
  { createDefaultConfig },
  { applyPreset, CONFIG_PRESETS },
  { loadHudConfig, resolveHudPaths, saveHudConfig },
] = await Promise.all([
  import("../src/config/defaults.ts"),
  import("../src/config/presets.ts"),
  import("../src/config/reader.ts"),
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

function resolveTargetPaths(env = process.env) {
  const homeDir =
    (env.HOME && env.HOME.trim()) ||
    (env.USERPROFILE && env.USERPROFILE.trim()) ||
    os.homedir();
  const piPaths = resolveHudPaths("pi", env);
  const ompPaths = resolveHudPaths("omp", env);
  const piAgentDir =
    env.PI_CODING_AGENT_DIR && env.PI_CODING_AGENT_DIR.trim()
      ? path.resolve(env.PI_CODING_AGENT_DIR.trim())
      : piPaths.agentDir || path.join(homeDir, ".pi", "agent");
  const ompAgentDir =
    env.OMP_AGENT_DIR && env.OMP_AGENT_DIR.trim()
      ? path.resolve(env.OMP_AGENT_DIR.trim())
      : env.OMP_HOME && env.OMP_HOME.trim()
        ? path.join(path.resolve(env.OMP_HOME.trim()), "agent")
        : ompPaths.agentDir || path.join(homeDir, ".omp", "agent");
  const ompBaseDir =
    env.OMP_HOME && env.OMP_HOME.trim()
      ? path.resolve(env.OMP_HOME.trim())
      : env.OMP_AGENT_DIR && env.OMP_AGENT_DIR.trim()
        ? path.dirname(ompAgentDir)
        : path.join(homeDir, ".omp");

  return {
    pi: {
      name: "pi",
      agentDir: piAgentDir,
      extensionsDir: path.join(piAgentDir, "extensions"),
      linkPath: path.join(piAgentDir, "extensions", "pi-hub"),
      dataDir: piPaths.dataDir,
      configPath: piPaths.configFile,
      settingsPath: path.join(piAgentDir, "settings.json"),
      authJsonPath: path.join(piAgentDir, "auth.json"),
      modelsJsonPath: path.join(piAgentDir, "models.json"),
    },
    omp: {
      name: "omp",
      agentDir: ompAgentDir,
      extensionsDir: path.join(ompAgentDir, "extensions"),
      linkPath: path.join(ompAgentDir, "extensions", "pi-hub"),
      dataDir: ompPaths.dataDir,
      configPath: ompPaths.configFile,
      settingsPath: path.join(ompAgentDir, "config.yml"),
      authJsonPath: path.join(ompAgentDir, "auth.json"),
      modelsJsonPath: path.join(ompAgentDir, "models.json"),
      agentDbPath: path.join(ompAgentDir, "agent.db"),
      pluginsDir: path.join(ompBaseDir, "plugins"),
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

function removeLinkOrDirSafe(linkPath) {
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
      return true;
    }
    if (stat.isDirectory()) {
      fs.rmSync(linkPath, { recursive: true, force: true });
      return true;
    }
    fs.unlinkSync(linkPath);
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

function createExtensionSymlink(linkPath, targetDir) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  removeLinkOrDirSafe(linkPath);
  const symlinkType = IS_WIN ? "junction" : "dir";
  fs.symlinkSync(targetDir, linkPath, symlinkType);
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

  console.log(`pi-hub v${VERSION} installer`);
  console.log(`Repository root: ${REPO_ROOT}`);
  console.log(`Target engine(s): ${targets.join(", ")}\n`);

  for (const t of targets) {
    const info = targetPaths[t];
    const paths = resolveHudPaths(t);
    createExtensionSymlink(info.linkPath, REPO_ROOT);
    console.log(`[${t}] Linked extension: ${info.linkPath} -> ${REPO_ROOT}`);

    fs.mkdirSync(paths.dataDir, { recursive: true });
    const configExists = fs.existsSync(paths.configFile);
    const overrides = {};
    if (placement) overrides.placement = placement;
    if (quotaMode) {
      overrides.display = { quotaStyle: quotaMode };
    }

    if (!configExists || Object.keys(overrides).length > 0) {
      saveHudConfig(paths, overrides);
      console.log(`[${t}] Initialized config: ${paths.configFile}`);
    } else {
      console.log(`[${t}] Preserved existing config: ${paths.configFile}`);
    }

    if (t === "pi" && checkPiTokenStatsInstalled()) {
      if (!placement) {
        console.log(
          `\n⚠️  检测到已安装 @liziy/token-stats。pi-hub 默认使用 footer 模式（可在 pi 中输入 /hud placement widget 切换为与 token-stats 并存的 widget 模式，或在 settings.json 中停用 token-stats）。`
        );
      }
    }
  }

  console.log(
    `\n✅ pi-hub installation complete! Restart pi / omp or run '/hud' in your session.`
  );
}

function cleanupPiSettingsPackages() {
  const targetPaths = resolveTargetPaths();
  const settingsPath = targetPaths.pi.settingsPath;
  const settings = readJsonSafe(settingsPath, null);
  if (!settings || !Array.isArray(settings.packages)) return false;

  const beforeLen = settings.packages.length;
  settings.packages = settings.packages.filter((item) => {
    if (typeof item === "string") {
      return !item.includes("pi-hub");
    }
    if (item && typeof item === "object") {
      const candidate = item.source ?? item.name;
      if (typeof candidate === "string" && candidate.includes("pi-hub")) {
        return false;
      }
      if (typeof item.name === "string" && item.name.includes("pi-hub")) {
        return false;
      }
    }
    return true;
  });

  if (settings.packages.length !== beforeLen) {
    writeJsonAtomic(settingsPath, settings);
    return true;
  }
  return false;
}

function cleanupOmpPlugins() {
  const targetPaths = resolveTargetPaths();
  const pluginsDir = targetPaths.omp.pluginsDir;
  if (!fs.existsSync(pluginsDir)) return false;
  let changed = false;

  const pluginLink = path.join(pluginsDir, "pi-hub");
  if (removeLinkOrDirSafe(pluginLink)) {
    changed = true;
  }

  const nmLink = path.join(pluginsDir, "node_modules", "pi-hub");
  if (removeLinkOrDirSafe(nmLink)) {
    changed = true;
  }

  const pkgJsonPath = path.join(pluginsDir, "package.json");
  const pkgJson = readJsonSafe(pkgJsonPath, null);
  if (pkgJson && typeof pkgJson === "object") {
    let pkgModified = false;
    if (pkgJson.dependencies && "pi-hub" in pkgJson.dependencies) {
      delete pkgJson.dependencies["pi-hub"];
      pkgModified = true;
    }
    if (pkgJson.devDependencies && "pi-hub" in pkgJson.devDependencies) {
      delete pkgJson.devDependencies["pi-hub"];
      pkgModified = true;
    }
    if (pkgModified) {
      writeJsonAtomic(pkgJsonPath, pkgJson);
      changed = true;
    }
  }

  return changed;
}

function runUninstall(flags) {
  const targetPaths = resolveTargetPaths();
  const targetArg = flags.target === undefined ? "both" : flags.target;
  const targets = resolveTargets(targetArg);
  const purge = Boolean(flags.purge);

  console.log(`pi-hub v${VERSION} uninstaller`);
  for (const t of targets) {
    const info = targetPaths[t];
    if (removeLinkOrDirSafe(info.linkPath)) {
      console.log(`[${t}] Removed extension link: ${info.linkPath}`);
    } else {
      console.log(`[${t}] Extension link not found: ${info.linkPath}`);
    }

    if (t === "pi" && cleanupPiSettingsPackages()) {
      console.log(`[pi] Cleaned pi-hub entry from ${info.settingsPath}`);
    }
    if (t === "omp" && cleanupOmpPlugins()) {
      console.log(`[omp] Cleaned pi-hub entry from ${info.pluginsDir}`);
    }

    if (purge) {
      if (removeLinkOrDirSafe(info.dataDir)) {
        console.log(`[${t}] Purged data directory: ${info.dataDir}`);
      }
    }
  }

  console.log(`\n✅ pi-hub uninstall complete.`);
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
        config: inspectConfigStatus(targetPaths.pi.configPath),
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
        config: inspectConfigStatus(targetPaths.omp.configPath),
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

  console.log(`pi-hub Doctor (v${VERSION})`);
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
      console.log(`[${t}] (${paths.configFile}):`);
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
      console.error(`Usage: pi-hub config set <key> <value>`);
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
  console.log(`pi-hub v${VERSION} — Real-time HUD Statusline & Quota Monitor for pi & Oh My Pi (omp)

Usage:
  pi-hub <command> [options]

Commands:
  install     Link pi-hub extension and initialize configuration
              Options:
                --target=auto|pi|omp|both       Target agent engine (default: auto)
                --placement=auto|footer|widget  HUD placement mode (default: auto)
                --quota=active|table|compact|minimal  Quota display mode
  uninstall   Remove pi-hub extension symlinks
              Options:
                --target=auto|pi|omp|both       Target agent engine (default: both)
                --purge                         Also delete config and cache directory
  doctor      Inspect environment, symlink health, coexistence, and provider credentials
              Options:
                --json                          Output diagnostics as JSON
  config      View or modify configuration files
              Subcommands:
                pi-hub config get [key]
                pi-hub config set <key> <value>
                pi-hub config preset <minimal|essential|full>
                pi-hub config reset
                pi-hub config path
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
