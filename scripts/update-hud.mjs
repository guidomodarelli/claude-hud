import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { claudePaths } from '../collector.mjs';
import { join, resolve } from 'node:path';

const name = 'claude-hud';
const plugin = `${name}@${name}`;
const { configDir: config, home } = claudePaths();
const custom = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR?.trim();
const plugins = custom ? resolve(custom.replace(/^~(?=$|[\\/])/, () => home)) : join(config, 'plugins');
function read(path) {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8').trim();
  try {
    return text ? JSON.parse(text) : {};
  } catch (error) {
    throw new Error(`Revisá el JSON de ${path} antes de actualizar.`, { cause: error });
  }
}
const marketplace = () => read(join(plugins, 'known_marketplaces.json'))[name];
const installed = () => read(join(plugins, 'installed_plugins.json')).plugins?.[plugin]?.find(entry => entry.scope === 'user');

/** Solo el marketplace del HUD puede seleccionar un checkout local. */
function directoryRoot(entry) {
  if (entry?.source?.source !== 'directory') return null;
  const root = entry.installLocation || entry.source.path;
  if (!root || read(join(root, '.claude-plugin', 'plugin.json')).name !== name) {
    throw new Error('El directorio de Claude HUD no contiene el plugin esperado.');
  }
  return root;
}

const repo = 'guidomodarelli/claude-hud';
const lock = join(plugins, '.hud-update.lock');
const launcher = join(config, 'plugins', name, 'statusline.mjs');
const color = process.stdout.isTTY && process.env.TERM !== 'dumb' && !('NO_COLOR' in process.env);
const step = (number, text) => console.log(color ? `\x1b[36m[${number}/4]\x1b[0m ${text}` : `[${number}/4] ${text}`);

function run(command, args, input = '') {
  try {
    return execFileSync(command, args, { encoding: 'utf8', input, stdio: 'pipe', timeout: 180000 }).trim();
  } catch (error) {
    const reason = error.code === 'ENOENT' ? 'no se encontró el ejecutable' :
      error.code === 'ETIMEDOUT' ? 'se agotó el tiempo de espera' : `código ${error.status ?? error.code}`;
    throw new Error(`Falló ${[command, ...args].join(' ')} (${reason}).`, { cause: error });
  }
}

const manage = action => run('claude', ['plugin', action, plugin, '--scope', 'user', ...(action === 'uninstall' ? ['--keep-data'] : [])]);

// La versión puede repetirse. También verificamos los archivos que realmente carga el lanzador.
function sameFiles(source, target) {
  if (!existsSync(target)) return false;
  return readdirSync(source, { withFileTypes: true }).every(entry => {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    return entry.isDirectory() ? sameFiles(from, to) : existsSync(to) && readFileSync(from).equals(readFileSync(to));
  });
}

function updateRemote(current) {
  if (current && current.source?.repo !== repo) throw new Error('El marketplace claude-hud pertenece a otro repositorio.');
  run('claude', ['plugin', 'marketplace', ...(current ? ['update', name] : ['add', repo])]);
  const source = marketplace()?.installLocation;
  if (!source || !existsSync(join(source, 'hud.mjs'))) throw new Error('El catálogo actualizado no contiene el HUD.');
  const commit = run('git', ['-C', source, 'rev-parse', 'HEAD']);
  const files = ['hud.mjs', 'collector.mjs', 'fence.mjs', 'install.mjs', 'scripts/update-hud.mjs', 'commands/hud-update.md', 'scripts/statusline.mjs', 'dist/index.js'];
  if (!files.every(file => existsSync(join(source, file))) || !existsSync(join(source, 'src'))) {
    throw new Error('El catálogo está incompleto. Se conservó la instalación anterior.');
  }
  const matches = () => {
    const entry = installed();
    return entry?.gitCommitSha === commit && files.every(file =>
      existsSync(join(entry.installPath, file)) && readFileSync(join(source, file)).equals(readFileSync(join(entry.installPath, file)))) &&
      sameFiles(join(source, 'src'), join(entry.installPath, 'src'));
  };

  step(2, `Verificando la instalación de ${commit.slice(0, 8)}`);
  const previous = installed();
  if (!previous) manage('install');
  else if (!matches()) manage('update');
  if (previous && !matches()) {
    console.log('La caché sigue desactualizada. Reinstalando sin borrar los datos del HUD…');
    manage('uninstall');
    try {
      manage('install');
    } catch (error) {
      throw new Error(`El HUD quedó desinstalado. Se conservaron los datos. Ejecutá claude plugin install ${plugin} --scope user y /reload-plugins.`, { cause: error });
    }
  }
  if (!matches()) throw new Error('El contenido instalado todavía difiere del catálogo.');

  return { root: installed().installPath, version: commit.slice(0, 8) };
}

function update() {
  step(1, 'Verificando el origen de Claude HUD');
  const command = read(join(config, 'settings.json')).statusLine?.command;
  const standardLauncher = command?.includes(launcher) || command?.includes('claude-hud/statusline.cmd');
  if (command && !standardLauncher && !command.endsWith('/claude-hud-statusline.sh"')) {
    throw new Error('Se conservó la línea de estado personalizada. Usá /hud para cambiarla.');
  }
  const current = marketplace();
  const local = directoryRoot(current);
  if (local) {
    step(2, 'Usando el checkout local sin modificar sus archivos');
    for (const file of ['hud.mjs', 'dist/index.js', 'scripts/statusline.mjs']) {
      if (!existsSync(join(local, file))) throw new Error(`Falta ${file} en ${local}. Revisá el checkout local.`);
    }
    if (!installed()) manage('install');
  }
  const { root, version } = local ? { root: local, version: 'checkout local' } : updateRemote(current);
  step(3, 'Verificando la activación y el diseño con emojis');
  const hud = join(root, 'hud.mjs');
  const settings = read(join(config, 'settings.json'));
  if (settings.enabledPlugins?.[plugin] === false) manage('enable');
  // Preserve extra arguments without ever executing the command stored in settings.json.
  const source = join(root, 'scripts', 'statusline.mjs');
  if (standardLauncher) {
    if (!existsSync(launcher) || !readFileSync(source).equals(readFileSync(launcher))) {
      mkdirSync(join(config, 'plugins', name), { recursive: true });
      copyFileSync(source, launcher);
    }
  } else {
    run(process.execPath, [hud, 'install']);
  }
  const override = read(join(config, 'claude-hud.json')).display?.iconLayout;
  if (override === false) throw new Error('El archivo claude-hud.json desactiva display.iconLayout. Revisá esa preferencia.');
  if (!override && !read(join(config, 'plugins', name, 'config.json')).display?.iconLayout) {
    run(process.execPath, [hud, 'set', 'display.iconLayout=true']);
  }

  step(4, 'Probando la línea de estado');
  const sample = JSON.stringify({ model: { display_name: 'Opus' }, rate_limits: { seven_day: { used_percentage: 25 } } });
  const output = run(process.execPath, [launcher], sample);
  if (!output.includes('🤖') && !output.includes('📅')) {
    if (!read(join(config, 'plugins', name, 'config.json')).display?.iconLayout && !override) {
      throw new Error('No se pudo activar display.iconLayout. Revisá la configuración del HUD.');
    }
    console.log('HUD instalado. La prueba no mostró los iconos. Revisá CLAUDE_HUD_DISABLE y las opciones de visualización.');
    return;
  }
  console.log(`✓ HUD actualizado y verificado (${version}). Si la sesión sigue igual, ejecutá /reload-plugins.`);
}

if (process.argv.length > 2) {
  const help = process.argv.length === 3 && ['--help', '-h'].includes(process.argv[2]);
  console[help ? 'log' : 'error']('Uso: node scripts/update-hud.mjs\nActualiza Claude HUD, activa los emojis y verifica el resultado.');
  process.exit(help ? 0 : 2);
}

// An interrupted update leaves its PID behind. Only reclaim a lock from a dead process.
function acquireLock() {
  const claim = () => writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  try {
    claim();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = Number(readFileSync(lock, 'utf8'));
    if (Number.isSafeInteger(owner) && owner > 0) {
      try { process.kill(owner, 0); } catch (probeError) {
        if (probeError.code === 'ESRCH') {
          unlinkSync(lock);
          return claim();
        }
      }
    }
    throw new Error(`Hay otra actualización en curso. Revisá ${lock}.`);
  }
}

try {
  mkdirSync(plugins, { recursive: true });
  acquireLock();
  try { update(); } finally { unlinkSync(lock); }
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exitCode = 1;
}
