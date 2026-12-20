// Run from the repository root. No live database, Telegram or model access.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { openLocalStore } from '../src/store.ts';

const previous = '1558fbdbd7e000af7dc792750a70ac178f2a1180';
const binary = process.env.VERFIX_CODEX_BINARY ?? join(homedir(),
  '.local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex');
const root = mkdtempSync(join(tmpdir(), 'verfix-53-'));
const database = dir => join(dir, 'bot.sqlite');
const first = {userId: 2, topicId: 10};
const second = {userId: 2, topicId: 11};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const file = text => ({name: 'same.txt', mime: 'text/plain', bytes: Buffer.from(text)});
const session = thread => join('codex', 'dialogs', thread, 'state.json');

async function copy(source, name) {
  const target = join(root, name);
  mkdirSync(target);
  const db = new DatabaseSync(database(source), {readOnly: true});
  try { await backup(db, database(target)); } finally { db.close(); }
  for (const folder of ['bot.sqlite.files', 'codex'])
    execFileSync('cp', ['-a', '--', join(source, folder), target]);
  return target;
}

function boot(code, dir) {
  writeFileSync(join(dir, '.env'),
    'TELEGRAM_BOT_TOKEN=123:TEST\nOWNER_TELEGRAM_ID=1\nALLOWED_USER_IDS=2\nRUNTIME_DIR=.\nDATABASE_PATH=./bot.sqlite\n');
  const stub = `globalThis.fetch = async url => {
    if (String(url).endsWith('/getMe'))
      return Response.json({ok:true,result:{has_topics_enabled:true,allows_users_to_create_topics:true}});
    if (!String(url).endsWith('/getUpdates')) throw Error('Unexpected delivery');
    process.emit('SIGTERM');
    return Response.json({ok:true,result:[]});
  };`;
  const result = execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stub),
    resolve(code, 'src/main.ts')], {cwd: dir, timeout: 15000, encoding: 'utf8',
    env: {PATH: process.env.PATH, HOME: dir, VERFIX_CODEX_BINARY: binary}});
  assert.match(result, /Бот запущен/);
  console.log(code === '.' ? 'HEAD' : previous, dir.slice(root.length), result.trim());
}

const records = [];
function add(store, dir, address, update, text) {
  const state = {...address, threadId: randomUUID(), history: [{role: 'user', text}]};
  const folder = join(dir, 'codex', 'dialogs', state.threadId);
  mkdirSync(folder, {recursive: true});
  writeFileSync(join(folder, 'state.json'), JSON.stringify(address));
  store.accept(update, state);
  const saved = store.saveFile(address, file(text));
  records.push({state, saved, text});
}

function verify(open, dir, offset) {
  const store = open(database(dir));
  try {
    assert.equal(store.offset, offset);
    for (const {state, saved, text} of records) {
      assert.deepEqual(store.get(state), state);
      assert.equal(readFileSync(join(dir, session(state.threadId)), 'utf8'),
        JSON.stringify({userId: state.userId, topicId: state.topicId}));
      const bytes = store.readFile(state, saved.id);
      assert.equal(hash(bytes), hash(Buffer.from(text)));
      assert.throws(() => store.readFile({...state, userId: 9}, saved.id));
      assert.throws(() => store.readFile(state.topicId === 10 ? second : first, saved.id));
      console.log(dir.slice(root.length), offset, state.topicId, saved.id, hash(bytes));
    }
  } finally { store.close(); }
}

function checkAnswer(store, output) {
  const bytes = store.readFile(first, output.id);
  assert.equal(bytes.length, 51 * 1024 ** 2);
  assert.equal(hash(bytes), output.digest);
  assert.throws(() => store.readFile(second, output.id));
  console.log('answer', output.id, bytes.length, output.digest);
}

function edit(store, create) {
  const state = store.get(first);
  store.put({...state, request: {id: 'edit', text: 'edit', started: 1}});
  const {work} = store.workspace(first, 'edit', store.listFiles(first));
  const draft = join(work, 'draft');
  if (create) writeFileSync(draft, 'revision 2');
  assert.equal(readFileSync(draft, 'utf8'), 'revision 2');
  if (!create) {
    store.put(state);
    return;
  }
  const bytes = Buffer.alloc(51 * 1024 ** 2, 53);
  const digest = hash(bytes);
  const {id, name} = store.saveResponseFile(first, 'edit', {name:'answer.bin', mime:'application/octet-stream', bytes});
  state.history.push({role:'assistant', text:'done', materials:[{id, name}]});
  store.put(state);
  records[0].state = state;
  return {id, digest};
}

try {
  const code = join(root, 'previous');
  mkdirSync(code);
  const archive = execFileSync('git', ['archive', previous, 'src', 'package.json'], {maxBuffer: 8 << 20});
  execFileSync('tar', ['-xf', '-', '-C', code], {input: archive});
  const {openLocalStore: old} = await import(join(code, 'src/store.ts'));
  const source = join(root, 'seed');
  let store = old(database(source));
  add(store, source, first, 40, 'original');
  store.close();
  const before = await copy(source, 'A');
  const restored = await copy(before, 'restore-A');
  boot(code, restored);
  verify(old, restored, 41);

  const candidate = await copy(before, 'upgrade');
  boot('.', candidate);
  verify(openLocalStore, candidate, 41);
  store = openLocalStore(database(candidate));
  add(store, candidate, second, 41, 'new original');
  const output = edit(store, true);
  store.close();
  const after = await copy(candidate, 'B');
  // Negative control on a disposable fork. The previous release cannot clear workspaces.
  const unsafe = await copy(after, 'legacy-reset');
  store = old(database(unsafe));
  store.put({...first, history: []});
  store.deleteFiles(first);
  store.close();
  store = openLocalStore(database(unsafe));
  assert.deepEqual(store.listFiles(first), []);
  edit(store, false);
  console.log('UNSAFE legacy reset leaves draft accessible. Do not serve updates on previous code.');
  store.deleteFiles(first);
  store.put({...first, history: [], request: {id:'fresh', text:'fresh', started:2}});
  const fresh = store.workspace(first, 'fresh', []);
  assert.throws(() => readFileSync(join(fresh.work, 'draft')), {code:'ENOENT'});
  store.close();

  const rollback = await copy(after, 'rollback-B');
  boot(code, rollback);
  verify(old, rollback, 42);
  store = old(database(rollback));
  checkAnswer(store, output);
  add(store, rollback, {userId: 3, topicId: 10}, 42, 'during rollback');
  store.close();
  const forward = await copy(rollback, 'return-C');
  boot('.', forward);
  verify(openLocalStore, forward, 43);
  store = openLocalStore(database(forward));
  edit(store, false);
  checkAnswer(store, output);
  store.close();
  console.log('PASS A -> B -> previous -> C, draft, answer, sessions (markers only), ownership, offsets');
} finally {
  rmSync(root, {recursive: true, force: true});
}
