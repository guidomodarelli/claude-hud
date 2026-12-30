// Prefer the active installation, then the newest cached claude-hud. `hud install` (the /hud skill) copies this file to
// <config dir>/plugins/claude-hud/ so the statusLine command survives updates.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Claude Code pads the status line by 2 columns on each side.
const columns = Number.parseInt(process.env.COLUMNS ?? '', 10);
if (columns > 0) process.env.COLUMNS = String(Math.max(1, columns - 4));

const envDir = (name) => {
  const dir = process.env[name]?.trim();
  if (!dir) return undefined;
  return dir === '~' || dir.startsWith('~/') ? path.join(os.homedir(), dir.slice(1)) : dir;
};
const configDir = envDir('CLAUDE_CONFIG_DIR') ?? path.join(os.homedir(), '.claude');

// Despite its name, CLAUDE_CODE_PLUGIN_CACHE_DIR moves the whole plugins root,
// with the cache in its cache/ subdirectory.
const pluginsDir = envDir('CLAUDE_CODE_PLUGIN_CACHE_DIR') ?? path.join(configDir, 'plugins');
const cacheDir = path.join(pluginsDir, 'cache');
const entry = process.versions.bun ? path.join('src', 'index.ts') : path.join('dist', 'index.js');

const list = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};
const parseVersion = (name) => /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(name)?.slice(1).map(Number);
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// The installed copy runs outside the plugin directory and must remain self-contained.
function readRegistry(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // Missing or partially written metadata is recoverable through the cache.
    return null;
  }
}

function activeEntry() {
  const market = readRegistry(path.join(pluginsDir, 'known_marketplaces.json'))?.['claude-hud'];
  if (market?.source?.source === 'directory') {
    const root = market.installLocation || market.source.path;
    if (typeof root === 'string' && path.isAbsolute(root) &&
        readRegistry(path.join(root, '.claude-plugin', 'plugin.json'))?.name === 'claude-hud') {
      const file = path.join(root, entry);
      if (fs.existsSync(file)) return file;
      console.error(`Claude HUD: falta ${entry} en el checkout local. Revisá /hud-update.`);
    }
  }
  const records = readRegistry(path.join(pluginsDir, 'installed_plugins.json'))?.plugins?.['claude-hud@claude-hud'];
  const root = Array.isArray(records) && records.find(record => record?.scope === 'user')?.installPath;
  if (typeof root === 'string' && path.isAbsolute(root)) {
    const file = path.join(root, entry);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

const active = activeEntry();
let latest;
for (const marketplace of active ? [] : list(cacheDir)) {
  const pluginDir = path.join(cacheDir, marketplace, 'claude-hud');
  for (const name of list(pluginDir)) {
    const version = parseVersion(name);
    const file = path.join(pluginDir, name, entry);
    if (version && (!latest || compare(version, latest.version) > 0) && fs.existsSync(file)) {
      latest = { version, file };
    }
  }
}

const file = active || latest?.file;
if (file) {
  const hud = await import(pathToFileURL(file).href);
  await hud.main();
}
