import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from '../repo-root.js';
import { envryptDecrypt, envryptEncrypt } from '../envcrypt.js';

function sourceFiles(dir = REPO_ROOT) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    if (e.name.startsWith('.') || ['node_modules','logs','discord-listener','docs','test'].includes(e.name)) return [];
    const file = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(file) : file.endsWith('.js') ? [file] : [];
  });
}
function run(args) {
  const env = { ...process.env, DRY_RUN: 'true' };
  delete env.LLM_API_KEY; delete env.OPENROUTER_API_KEY; delete env.TELEGRAM_BOT_TOKEN;
  const result = spawnSync(process.execPath, args, { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.error, undefined, result.error?.message);
  return result;
}

test('every relative static/dynamic module reference resolves after archiving', () => {
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"](\.[^'"]+)['"]/g;
    for (const match of text.matchAll(re)) assert.ok(fs.existsSync(path.resolve(path.dirname(file), match[1])), `${path.relative(REPO_ROOT,file)} -> ${match[1]}`);
  }
});

test('standalone modules load without LLM credentials or network calls', () => {
  const result = run(['--input-type=module', '-e', `
    globalThis.fetch = () => { throw new Error('Unexpected network request during import'); };
    await import('./index.js');
    await import('./standalone/runtime.js');
    await import('./tools/executor.js');
    await import('./tools/spot.js');
    await import('./performance.js');
    await import('./spot-state.js');
    console.log('loaded');
  `]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /loaded/);
});

test('CLI advertises screening and selling, and rejects removed LP / manual-buy commands', () => {
  const help = run(['cli.js', 'help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /screen --mint ADDRESS/);
  assert.match(help.stdout, /sell --mint ADDRESS/);
  for (const command of ['study','candidates','evolve','deploy','buy','close','claim','pool','active-bin','pnl']) {
    const result = run(['cli.js', command]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown command/);
  }
  const screen = run(['cli.js', 'screen']);
  assert.equal(screen.status, 1);
  assert.match(screen.stderr, /--mint is required/);
});

test('no LP code remains in the active module graph', () => {
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(REPO_ROOT, file);
    assert.ok(!/tools\/dlmm\.js|tools\/pnl\.js|pool-memory\.js|deployPosition|closePosition|claimFees/.test(text) || rel.startsWith('scripts'), `${rel} still references LP code`);
  }
});

test('Jupiter defaults: no embedded API key and no default referral fee', async () => {
  const wallet = fs.readFileSync(path.join(REPO_ROOT, 'tools/wallet.js'), 'utf8');
  assert.ok(!/b15d42e9/.test(wallet), 'embedded API key must not be present');
  const { config } = await import('../config.js');
  assert.equal(config.jupiter.referralFeeBps, 0);
  assert.equal(config.jupiter.referralAccount, '');
});

test('Envrypt uses authenticated AES encryption and rejects tampering', () => {
  const key = 'a sufficiently long test key';
  const first = envryptEncrypt('secret-value', key);
  const second = envryptEncrypt('secret-value', key);
  assert.ok(first.startsWith('v2:'));
  assert.notEqual(first, second, 'each encryption uses a fresh salt and nonce');
  assert.equal(envryptDecrypt(first, key), 'secret-value');

  const bytes = Buffer.from(first.slice(3), 'base64');
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => envryptDecrypt(`v2:${bytes.toString('base64')}`, key));
  assert.throws(() => envryptEncrypt('secret-value', 'short'));

  const legacyKey = 'legacy-key';
  const legacyValue = Buffer.from(
    Array.from('legacy-value', (char, index) =>
      String.fromCharCode(char.charCodeAt(0) ^ legacyKey.charCodeAt(index % legacyKey.length))
    ).join(''),
    'ascii',
  ).toString('base64');
  assert.equal(envryptDecrypt(legacyValue, legacyKey), 'legacy-value');
});

test('Telegram admin does not accept or send wallet signing keys', () => {
  const admin = fs.readFileSync(path.join(REPO_ROOT, 'standalone/telegram-admin.js'), 'utf8');
  assert.doesNotMatch(admin, /callback_data:\s*"k:(?:imp|exp)/);
  assert.doesNotMatch(admin, /pkimport|parseSecretKey/);
});

test('no LLM or retired agent integrations', async () => {
  const pkg=JSON.parse(fs.readFileSync(path.join(REPO_ROOT,'package.json'),'utf8'));
  for(const name of ['openai','jsonrepair','node-cron']) assert.equal(pkg.dependencies[name],undefined);
  const {config}=await import('../config.js');
  assert.ok(!fs.existsSync(path.join(REPO_ROOT,'standalone/llm.js')));
  for(const key of ['llm','hiveMind','api','gmgn','indicators','darwin','opportunity']) assert.equal(config[key],undefined);
});

test('telegram admin menu schema is complete and every control renders', async () => {
  const {config} = await import('../config.js');
  const {_test} = await import('../standalone/telegram-admin.js');
  const {SECTIONS, byKey, editHint, validate, sectionMenu, fmtValue} = _test;
  assert.deepEqual(SECTIONS.map(s => s.id), ['trigger', 'screening', 'risk', 'exits', 'rpc']);
  assert.ok(SECTIONS.some(s => s.id === 'exits' && s.settings.some(x => x.k === 'takeProfitPct')), 'take profit must be configurable');

  for (const section of SECTIONS) {
    assert.ok(section.settings.length > 0, `${section.id} has settings`);
    const menu = sectionMenu(section);
    assert.ok(menu.text && menu.keyboard.length > 1, `${section.id} renders`);
    for (const setting of section.settings) {
      assert.equal(byKey.get(setting.k), setting, `${setting.k} registered`);
      // These two threw on non-enum settings before the lazy-hint fix.
      assert.ok(typeof editHint(setting) === 'string' && editHint(setting).length > 0, `${setting.k} hint renders`);
      assert.ok(typeof fmtValue(setting) === 'string', `${setting.k} value renders`);
      if (setting.path) {
        let node = config;
        for (const p of setting.path) node = node?.[p];
        assert.notEqual(node, undefined, `${setting.k} path ${setting.path.join('.')} exists in live config`);
      }
      if (setting.type === 'enum' || setting.kind === 'enum') assert.ok(Array.isArray(setting.options) && setting.options.length, `${setting.k} has options`);
    }
  }

  // validate() round-trips and rejects per type.
  const byType = t => SECTIONS.flatMap(s => s.settings).find(s => s.type === t);
  const intSetting = byType('int');
  const inRange = Math.floor(((intSetting.min ?? 0) + (intSetting.max ?? 100)) / 2);
  assert.equal(typeof validate(intSetting, String(inRange)), 'number');
  assert.throws(() => validate(intSetting, 'abc'));
  assert.throws(() => validate(intSetting, String((intSetting.max ?? 1e9) + 1)));
  const boolSetting = byType('bool');
  assert.equal(validate(boolSetting, 'on'), true);
  assert.equal(validate(boolSetting, 'off'), false);
  assert.throws(() => validate(boolSetting, 'maybe'));
  const enumSetting = byType('enum'); // none remain in the spot-trader menu; validate only if one is added later
  if (enumSetting) {
    assert.equal(validate(enumSetting, enumSetting.options[0]), enumSetting.options[0]);
    assert.throws(() => validate(enumSetting, 'not-an-option'));
  }
  const listSetting = byType('list');
  assert.deepEqual(validate(listSetting, 'a, b'), ['a', 'b']);
  assert.deepEqual(validate(listSetting, 'none'), []);
  const nullableSetting = byType('nullable');
  assert.equal(validate(nullableSetting, 'off'), null);
  assert.equal(validate(nullableSetting, '5'), 5);
});

test('telegram works with only TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS (chat id falls back to the first allowed user)', () => {
  const script = `
    globalThis.fetch = async (url, o) => { console.log(JSON.stringify({ url: String(url).replace(/bot[^/]+/, 'botX'), chat_id: JSON.parse(o.body).chat_id })); return { ok: true, json: async () => ({ result: {} }) }; };
    const t = await import('./telegram.js'); await t.sendMessage('hi');`;
  const run = env => spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: REPO_ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, TELEGRAM_BOT_TOKEN: '123:abc', ...env } });
  assert.equal(JSON.parse(run({ TELEGRAM_ALLOWED_USER_IDS: '111, 222' }).stdout).chat_id, '111');
  assert.equal(JSON.parse(run({ TELEGRAM_ALLOWED_USER_IDS: '111', TELEGRAM_CHAT_ID: '999' }).stdout).chat_id, '999');
  assert.equal(run({}).stdout.trim(), '', 'no chat target at all stays silent');
});
