import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const plugin = 'claude-hud@claude-hud';
const root = join(import.meta.dirname, '..');
const launcher = join(root, 'scripts/statusline.mjs');
const updater = join(root, 'scripts/update-hud.mjs');

function fixture(context) {
  const home = mkdtempSync(join(tmpdir(), 'hud test '));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const plugins = join(home, 'plugins');
  const source = join(home, 'local hud');
  const cache = join(plugins, 'cache/claude-hud/claude-hud/0.15.3');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_PLUGIN_CACHE_DIR: plugins, NO_COLOR: '1' };
  const run = () => spawnSync(process.execPath, [updater], { env, encoding: 'utf8', cwd: home });
  const render = () => execFileSync(process.execPath, [launcher], { env, input: '{}', encoding: 'utf8' });
  function write(file, data) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  }
  write(join(source, '.claude-plugin/plugin.json'), { name: 'claude-hud' });
  write(join(source, 'dist/index.js'), "export function main() { console.log('🤖 local') }");
  for (const file of ['hud.mjs', 'install.mjs', 'collector.mjs', 'fence.mjs', 'scripts', 'commands', 'package.json', 'src']) {
    cpSync(join(root, file), join(source, file), { recursive: true });
  }
  write(join(plugins, 'known_marketplaces.json'), { 'claude-hud': { source: { source: 'directory', path: source } } });
  write(join(plugins, 'installed_plugins.json'), { plugins: { [plugin]: [{ scope: 'user', installPath: cache }] } });
  write(join(plugins, 'claude-hud/config.json'), { display: { iconLayout: true, spendLimitUsd: 120 } });
  return { run, render, write, source, home, plugins, cache, env };
}

test('el checkout local tiene prioridad con caché vieja y sin caché', context => {
  const { run, render, write, cache, home, plugins } = fixture(context);
  const command = `'node' '${join(plugins, 'claude-hud/statusline.mjs')}' --extra-cmd 'date'`;
  write(join(home, 'settings.json'), '\uFEFF' + JSON.stringify({ statusLine: { command }, language: 'es' }));
  assert.equal(render(), '🤖 local\n');
  write(join(cache, 'dist/index.js'), "export function main() { console.log('viejo') }");
  assert.equal(render(), '🤖 local\n');
  write(join(plugins, 'claude-hud/statusline.mjs'), 'throw new Error("obsoleto")');
  for (let i = 0; i < 2; i++) {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(plugins, 'claude-hud/statusline.mjs'), 'utf8'), readFileSync(launcher, 'utf8'));
    assert.match(result.stdout, /verificado \(checkout local\)/);
    assert.equal(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8').trim()).statusLine.command, command);
    assert.equal(JSON.parse(readFileSync(join(plugins, 'claude-hud/config.json'))).display.spendLimitUsd, 120);
  }
});

test('una instalación local incompleta falla antes de cambiar preferencias', context => {
  const { run, source, home, plugins } = fixture(context);
  rmSync(join(source, 'dist/index.js'));
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dist\/index.js/);
  assert.equal(existsSync(join(home, 'settings.json')), false);
  assert.equal(existsSync(join(plugins, '.hud-update.lock')), false);
});

test('una línea de estado ajena queda intacta', context => {
  const { run, home, write } = fixture(context);
  const settings = join(home, 'settings.json');
  write(settings, { statusLine: { command: 'other-status' } });
  assert.equal(run().status, 1);
  assert.equal(JSON.parse(readFileSync(settings)).statusLine.command, 'other-status');
});

test('si se repite la versión, repara la caché una sola vez y conserva los datos', { skip: process.platform === 'win32' }, context => {
  const { source, cache, plugins, env, write, run, home } = fixture(context);
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base');
  write(join(plugins, 'known_marketplaces.json'), { 'claude-hud': { source: { source: 'github', repo: 'guidomodarelli/claude-hud' }, installLocation: source } });
  write(join(plugins, 'installed_plugins.json'), { plugins: { [plugin]: [{ scope: 'user', installPath: cache, gitCommitSha: git('rev-parse', 'HEAD') }] } });

  write(join(cache, 'dist/index.js'), 'desactualizado');
  // El CLI simula una actualización que ignora la versión repetida.
  const cli = join(home, 'bin/claude');
  write(cli, `#!/bin/sh
echo "$@" >> calls
if [ "$2" = install ]; then
  cp -R "local hud/." "plugins/cache/claude-hud/claude-hud/0.15.3/"
fi
`);
  execFileSync('chmod', ['+x', cli]);
  env.PATH = join(home, 'bin') + ':' + env.PATH;
  for (let i = 0; i < 2; i++) {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
  }
  const calls = readFileSync(join(home, 'calls'), 'utf8');
  assert.equal(calls.match(/plugin uninstall .*--keep-data/g)?.length, 1);
  assert.equal(calls.match(/plugin install /g)?.length, 1);
});

test('respeta una actualización activa y recupera un bloqueo abandonado', context => {
  const { run, write, plugins } = fixture(context);
  const lock = join(plugins, '.hud-update.lock');
  write(lock, String(process.pid));
  assert.match(run().stderr, /otra actualización en curso/);
  assert.equal(readFileSync(lock, 'utf8'), String(process.pid));
  const finished = spawnSync(process.execPath, ['-e', '']);
  write(lock, String(finished.pid));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(lock), false);
});

test('una instalación sin ajustes activa el diseño y conserva el presupuesto', context => {
  const { run, write, plugins, home } = fixture(context);
  const path = join(plugins, 'claude-hud/config.json');
  write(path, { display: { spendLimitUsd: 180 } });
  write(join(home, 'settings.json'), '');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path)).display, { iconLayout: true, spendLimitUsd: 180 });
});
