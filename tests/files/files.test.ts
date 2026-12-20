import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SqliteStore} from '../../src/store.ts';

test('dialogue files survive restart, are scoped to their user, and reset deletes bytes',()=>{
 const dir=mkdtempSync(join(tmpdir(),'verfix-files-'));
 try {
  let store=new SqliteStore(join(dir,'db'));
  const file=store.saveFile(2,{name:'../Отчёт.csv',mime:'text/csv',bytes:Buffer.from('a,b\n1,2')});
  store.close();store=new SqliteStore(join(dir,'db'));
  assert.equal(store.listFiles(2)[0]?.name,'Отчёт.csv');
  assert.equal(Buffer.from(store.readFile(2,file.id)).toString(),'a,b\n1,2');
  assert.throws(()=>store.readFile(3,file.id));
  assert.equal(store.listFiles(3).length,0);
  store.deleteFiles(2);
  assert.throws(()=>store.readFile(2,file.id));
  store.close();
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('storage above 500 MB, survives restart and reset preserves other users',{skip:!process.env.VERFIX_TEST_FILES},()=>{
 const dir=mkdtempSync(join(tmpdir(),'verfix-quota-'));
 let store=new SqliteStore(join(dir,'db'));
 try {
  const bytes=Buffer.alloc(50_000_000);
  for(let n=0;n<10;n++)store.saveFile(2,{name:n+'.bin',mime:'application/octet-stream',bytes});
  const other=store.saveFile(3,{name:'other.txt',mime:'text/plain',bytes:Buffer.from('other')});
  store.saveFile(2,{name:'overflow.bin',mime:'application/octet-stream',bytes:Buffer.from('x')});
  store.close();store=new SqliteStore(join(dir,'db'));
  assert.equal(store.listFiles(2).reduce((sum,file)=>sum+file.size,0),500_000_001);
  store.deleteFiles(2);assert.equal(store.listFiles(2).length,0);
  assert.equal(Buffer.from(store.readFile(3,other.id)).toString(),'other');
 } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('files are independent between topics of the same user',()=>{
 const store=new SqliteStore(':memory:');
 const work={userId:2,topicId:11},study={userId:2,topicId:12};
 try {
  const first=store.saveFile(work,{name:'work.csv',mime:'text/csv',bytes:Buffer.from('work')});
  const second=store.saveFile(study,{name:'study.csv',mime:'text/csv',bytes:Buffer.from('study')});
  assert.throws(()=>store.readFile(study,first.id),/недоступен/);
  assert.throws(()=>store.readFile(work,second.id),/недоступен/);
  assert.equal(store.listFiles(work).length,1);assert.equal(store.listFiles(study).length,1);
  store.deleteFiles(work);assert.equal(Buffer.from(store.readFile(study,second.id)).toString(),'study');
 } finally {store.close();}
});

test('moving a legacy dialogue moves its saved originals and response file references atomically',()=>{
 const store=new SqliteStore(':memory:');
 try {
  const file=store.saveFile(2,{name:'legacy.csv',mime:'text/csv',bytes:Buffer.from('legacy')});
  store.put({userId:2,history:[],delivery:{parts:[{kind:'file',id:file.id}],next:0}});
  assert.equal(store.moveLegacy(2,77),true);
  assert.equal(store.listFiles(2).length,0);
  assert.equal(Buffer.from(store.readFile({userId:2,topicId:77},file.id)).toString(),'legacy');
  assert.equal(store.get(2,77).delivery!.parts[0]!.kind,'file');
  assert.throws(()=>store.readFile({userId:2,topicId:78},file.id));
  store.remove({userId:2,topicId:77});assert.equal(store.listFiles({userId:2,topicId:77}).length,0);
 } finally {store.close();}
});
