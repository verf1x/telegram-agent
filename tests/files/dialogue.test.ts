import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backup, DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync, linkSync, unlinkSync, mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync, existsSync, symlinkSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DirectoryPayloads } from '../../src/files/payloads.ts';
import { openLocalStore, SqliteStore } from '../../src/store.ts';

const address = {userId: 2, topicId: 10};
const file = (text: string) => ({name:'same.txt', mime:'text/plain', bytes:Buffer.from(text)});
const state = {...address, history:[{role:'user' as const, text:'only surviving text'}], threadId:'old',
  request:{id:'task', text:'continue', started:1}};

test('a restored legacy dialogue keeps its session, originals, results and work after restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dialogue-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const old = join(root, 'old');
  const previous = new SqliteStore(old);
  previous.put(state);
  const a = previous.saveAttachment(address, 'task', 'telegram', file('input'));
  const b = previous.saveResponseFile(address, 'task', file('output'));
  previous.close();
  const path = join(root, 'copy');
  const db = new DatabaseSync(old, {readOnly:true});
  try { await backup(db, path); } finally { db.close(); }
  let store = openLocalStore(path);
  const mounts = store.workspace(address, 'task', [a,b])!;
  assert.deepEqual(readdirSync(mounts.originals).sort(), ['index.json',a.id+'.txt', b.id+'.txt'].sort());
  assert.equal(readFileSync(join(mounts.originals,a.id+'.txt'),'utf8'),'input');
  assert.equal(readFileSync(join(mounts.originals,b.id+'.txt'),'utf8'),'output');
  writeFileSync(join(mounts.work,'draft'),'progress');
  store.close();

  const restored = join(root,'restored');
  cpSync(path,restored);
  cpSync(path+'.files', restored+'.files', {recursive:true});
  store = openLocalStore(restored);
  t.after(() => store.close());
  assert.deepEqual(store.get(address), {...state, request:{...state.request,savedAttachments:{telegram:a.id},fileIds:[b.id]}});
  const next = store.workspace(address,'task',[a])!;
  assert.equal(readFileSync(join(next.work,'draft'),'utf8'),'progress');
  assert.deepEqual(readdirSync(next.originals).sort(), [a.id+'.txt','index.json'].sort());
  assert.equal(Buffer.from(store.readFile(address,b.id)).toString(),'output');
});

test('reset and deletion detach only the current workspace and reject late requests', t => {
  const root = mkdtempSync(join(tmpdir(), 'dialogue-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const path = join(root, 'db');
  const store = openLocalStore(path);
  t.after(() => store.close());
  const neighbour = {...state,topicId:11};
  const other = {...state,userId:3};
  for (const owner of [state, neighbour, other]) store.put(owner);
  const a = store.saveFile(address,file('secret'));
  const mounts = store.workspace(address,'task',[a])!;
  assert.equal(statSync(join(mounts.originals,a.id+'.txt')).ino,statSync(join(path+'.files',a.id)).ino);
  for (const owner of [neighbour,other]) {
    assert.throws(() => store.workspace(owner,'task',[a]));
    assert.throws(() => store.readFile(owner,a.id));
  }
  const adjacent = store.workspace(neighbour,'task',[])!;
  const outside = join(adjacent.work,'draft');
  writeFileSync(outside,'keep');
  symlinkSync(adjacent.work,join(mounts.work,'escape'));
  store.put({...address,history:[]});
  store.deleteFiles(address);
  assert.ok(!existsSync(mounts.work) && !existsSync(mounts.originals));
  store.put({...state,request:{...state.request,id:'new'}});
  assert.throws(() => store.workspace(address,'task',[]));
  assert.throws(() => store.saveResponseFile(address,'task',file('late')));
  const fresh = store.workspace(address,'new',[])!;
  assert.notEqual(fresh.work,mounts.work);
  store.remove(address);
  assert.ok(!existsSync(fresh.work));
  assert.equal(readFileSync(outside,'utf8'),'keep');
});

test('Docker reopens the draft, mounts only selected originals read-only and refuses nested links',
  {skip:!process.env.VERFIX_TEST_FILES}, async t => {
  const {IsolatedWorkspace} = await import('../../src/files/workspace.ts');
  const root = mkdtempSync(join(tmpdir(), 'dialogue-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const store = openLocalStore(join(root,'db'));
  t.after(() => store.close());
  store.put(state);
  const a = store.saveFile(address,file('source'));
  const b = store.saveFile(address,file('hidden'));
  const open = () => new IsolatedWorkspace(() => store.workspace(address,'task',[a]));
  const signal = new AbortController().signal;
  const one = open();
  try {
    const index = await one.run('cat /work/materials/index.json',signal);
    const [{path}]=JSON.parse(index.output);
    assert.equal(path,'/work/materials/'+a.id+'.txt');
    const result = await one.run(`test ! -e /work/materials/${b.id}.txt && cat ${path} > draft && ! echo bad > ${path}`,signal);
    assert.equal(result.code,0,result.output);
  } finally { await one.close(); }
  const two = open();
  try {
    const result = await two.run('cat draft && ln -s /work/materials link',signal);
    assert.equal(result.output,'source');
    await assert.rejects(two.export('/work/link/'+a.id+'.txt','secret','text/plain',signal));
    assert.equal(Buffer.from(store.readFile(address,a.id)).toString(),'source');
  } finally { await two.close(); }
});

test('foreign links cannot substitute for an original or the work directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'dialogue-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const path = join(root, 'db');
  const store = openLocalStore(path);
  t.after(() => store.close());
  store.put(state);
  const a = store.saveFile(address,file('secret'));
  const original = join(path+'.files',a.id);
  const outside = join(root,'outside');
  writeFileSync(outside,'unsafe');
  unlinkSync(original);
  for (const link of [linkSync,symlinkSync]) {
    link(outside,original);
    assert.throws(() => store.readFile(address,a.id));
    assert.deepEqual(store.listFiles(address),[]);
    assert.throws(() => store.workspace(address,'task',[a]));
    unlinkSync(original);
  }
  const {work} = store.workspace(address,'task',[])!;
  rmSync(join(work,'materials'),{recursive:true});
  symlinkSync(root,join(work,'materials'));
  assert.throws(() => store.workspace(address,'task',[]));
  rmSync(work,{recursive:true});
  symlinkSync(root,work);
  assert.throws(() => store.workspace(address,'task',[]));
  store.remove(address);
  assert.equal(readFileSync(outside,'utf8'),'unsafe');
});

test('interrupted migration retains prepared-only records and legacy topic ownership', t => {
  const root = mkdtempSync(join(tmpdir(), 'dialogue-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const path = join(root, 'db');
  const old = new SqliteStore(path);
  const legacy = {userId:2,history:[],request:state.request,threadId:'legacy'};
  old.put(legacy);
  const a = old.saveFile(legacy,file('one'));
  const b = old.saveFile(legacy,file('two'));
  const id = '11111111-1111-4111-8111-111111111111';
  const attachment = {name:'scan.pdf',text:'surviving text',images:[]};
  old.saveLegacyPreviews(legacy,[{id,name:attachment.name,attachment}]);
  old.close();
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE OF file_key ON dialogue_files
      WHEN (SELECT count(*) FROM dialogue_files WHERE file_key IS NOT NULL)=1
      BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
    assert.throws(() => openLocalStore(path),/interrupted/);
    db.exec('DROP TRIGGER interrupt');
  } finally { db.close(); }
  let store = openLocalStore(path);
  const {work} = store.workspace(legacy,'task',store.listFiles(legacy))!;
  writeFileSync(join(work,'draft'),'retained');
  assert.equal(store.moveLegacy(2,10),true);
  store.close();
  store = openLocalStore(path);
  t.after(() => store.close());
  assert.deepEqual(store.listFiles(legacy),[]);
  assert.equal(store.get(address).threadId,'legacy');
  const mounts = store.workspace(address,'task',store.listFiles(address))!;
  assert.equal(mounts.work,work);
  const index=JSON.parse(readFileSync(join(mounts.originals,'index.json'),'utf8'));
  assert.equal(index.length,3);
  assert.deepEqual(index.find((entry:any)=>entry.id===id),{id,name:'scan.pdf',path:'/work/materials/'+id+'.json',prepared:true});
  assert.deepEqual(JSON.parse(readFileSync(join(mounts.originals,id+'.json'),'utf8')),attachment);
  assert.equal(readFileSync(join(mounts.originals,a.id+'.txt'),'utf8'),'one');
  assert.equal(readFileSync(join(mounts.originals,b.id+'.txt'),'utf8'),'two');
  assert.deepEqual(JSON.parse(Buffer.from(store.readFile(address,id)).toString()),attachment);
});

test('reset removes read-only subdirectories without changing permissions outside work', t => {
  const root = mkdtempSync(join(tmpdir(), 'dialogue-'));
  const path = join(root,'db');
  const store = openLocalStore(path);
  store.put(state);
  const {work} = store.workspace(address,'task',[])!;
  const locked = join(work,'locked');
  const outside = join(root,'outside');
  t.after(() => {
    if (existsSync(locked)) chmodSync(locked,0o700);
    rmSync(root,{recursive:true,force:true});
  });
  mkdirSync(locked);
  mkdirSync(outside,{mode:0o500});
  symlinkSync(outside,join(locked,'link'));
  writeFileSync(join(locked,'file'),'data');
  chmodSync(locked,0);
  try { store.deleteFiles(address); } finally { store.close(); }
  assert.equal(existsSync(work),false);
  assert.equal(statSync(outside).mode & 0o777,0o500);
  openLocalStore(path).close();
});

test('restart retries interrupted deletion without removing a replacement workspace', t => {
  const root = mkdtempSync(join(tmpdir(), 'dialogue-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const path = join(root,'db');
  const payloads = new DirectoryPayloads(path+'.files');
  const store = new SqliteStore(path,{payloads});
  store.put(state);
  const a = store.saveFile(address,file('secret'));
  const old = store.workspace(address,'task',[a])!;
  writeFileSync(join(old.work,'draft'),'old');
  const fault = t.mock.method(payloads,'remove',() => { throw new Error('interrupted'); });
  assert.throws(() => store.remove(address),/interrupted/);
  fault.mock.restore();
  store.put({...state,request:{...state.request,id:'replacement'}});
  const fresh = store.workspace(address,'replacement',[])!;
  writeFileSync(join(fresh.work,'draft'),'new');
  store.close();
  const next = openLocalStore(path);
  t.after(() => next.close());
  assert.equal(existsSync(old.work),false);
  assert.equal(existsSync(old.originals),false);
  assert.throws(() => next.readFile(address,a.id));
  const resumed = next.workspace(address,'replacement',[])!;
  assert.equal(readFileSync(join(resumed.work,'draft'),'utf8'),'new');
});
