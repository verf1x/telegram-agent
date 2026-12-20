import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {ActiveWorkspaces} from '../../src/files/active.ts';

const binary=process.env.VERFIX_TEST_EXEC;
const signal=new AbortController().signal;
function fixture(root:string,pool:ActiveWorkspaces){
  return (id:string,user=1)=>pool.acquire(id,user,()=>{
    const work=join(root,id), originals=work+'-originals';
    mkdirSync(join(work,'materials'),{recursive:true});
    mkdirSync(originals,{recursive:true});
    return {work,originals};
  },signal);
}
test('only clean containers return to the same dialogue, files outlive expiry',{skip:!binary},async()=>{
  const root=mkdtempSync(resolve('node_modules/active-'));
  const pool=new ActiveWorkspaces(root,binary!,1000);
  const acquire=fixture(root,pool);
  try {
    const [a,b]=await Promise.all([acquire('a'),acquire('b')]);
    const access=await a.run('test -w /work && test ! -w /work/materials && grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status',signal);
    assert.equal(access.code,0);
    const first=await a.run('echo ok > data; hostname',signal);
    assert.equal(first.code,0);
    assert.notEqual((await b.run('hostname',signal)).output,first.output);
    assert.equal((await b.run('test ! -e data',signal)).code,0);
    await pool.release('a',true);
    writeFileSync(join(root,'a-originals','new'),'fresh');
    const again=await acquire('a');
    await delay(1100);
    assert.equal((await again.run('hostname; cat materials/new',signal)).output,first.output+'fresh');
    await again.run('sleep 90 </dev/null >/dev/null 2>&1 &',signal);
    await pool.release('a',true);
    assert.equal(execFileSync('docker',['ps','-q','--filter','id='+first.output.trim()]).length,0);
    const fresh=await acquire('a');
    const next=(await fresh.run('hostname',signal)).output.trim();
    assert.notEqual(next,first.output.trim());
    await pool.release('a',true);
    await delay(1600);
    assert.equal(execFileSync('docker',['ps','-q','--filter','id='+next]).length,0);
    assert.equal(readFileSync(join(root,'a/data'),'utf8'),'ok\n');
  } finally {await pool.close();rmSync(root,{recursive:true,force:true});}
});

test('pressure, revocation and runtime recovery remove only owned containers',{skip:!binary},async()=>{
  const root=mkdtempSync(resolve('node_modules/recover-'));
  const pool=new ActiveWorkspaces(root,binary!);
  const acquire=fixture(root,pool);
  const running=(name:string)=>execFileSync('docker',['ps','-q','--filter','name=^/'+name+'$']).length>0;
  try {
    const [a,b]=await Promise.all([acquire('a',1),acquire('b',2)]);
    await pool.release('a',true);
    await pool.pressure();
    assert.ok(!running(a.container) && running(b.container));
    const c=await acquire('a',1);
    await pool.release('a',true);
    await pool.restrict([2]);
    assert.ok(!running(c.container) && running(b.container));
    await new ActiveWorkspaces(root+'-foreign',binary!).recover();
    assert.ok(running(b.container));
    await new ActiveWorkspaces(root,binary!).recover();
    assert.ok(!running(b.container));
  } finally {await pool.close();rmSync(root,{recursive:true,force:true});}
});

test('headless Chromium cannot see host credentials and is stopped with its container',{skip:!binary},async()=>{
  const root=mkdtempSync(resolve('node_modules/browser-'));
  const pool=new ActiveWorkspaces(root,binary!);
  const work=join(root,'work'), originals=join(root,'originals');
  mkdirSync(join(work,'materials'),{recursive:true});
  mkdirSync(originals);
  writeFileSync(join(root,'auth.json'),'owner-canary');
  try {
    const box=await pool.acquire('browser',1,()=>({work,originals}),signal);
    const probe=await box.run(`chromium-headless-shell --no-sandbox --disable-gpu --dump-dom 'data:text/html,<title>isolated</title>' &&
      chromium-headless-shell --no-sandbox --disable-gpu --dump-dom file://${root}/auth.json`,signal);
    assert.match(probe.output,/<title>isolated/);
    assert.doesNotMatch(probe.output,/owner-canary/);
    const result=await box.run('chromium-headless-shell --no-sandbox --disable-gpu --remote-debugging-port=0 about:blank </dev/null >browser.log 2>&1 & for i in {1..50}; do grep -q "DevTools listening" browser.log && exit 0; sleep .1; done; cat browser.log; exit 1',signal);
    assert.equal(result.code,0,result.output);
    await pool.release('browser',true);
    assert.equal(execFileSync('docker',['ps','-q','--filter','name=^/'+box.container+'$']).length,0);
  } finally {await pool.close();rmSync(root,{recursive:true,force:true});}
});

test('temporary data prevents reuse and a failed removal blocks reopening work', {skip:!binary},async()=>{
  const root=mkdtempSync(resolve('node_modules/cleanup-'));
  const pool=new ActiveWorkspaces(root,binary!);
  const acquire=fixture(root,pool);
  const path=process.env.PATH;
  try {
    const a=await acquire('a');
    assert.equal((await a.run('touch /tmp/cache /dev/shm/cache',signal)).code,0);
    await pool.release('a',true);
    assert.equal(execFileSync('docker',['ps','-q','--filter','name=^/'+a.container+'$']).length,0);
    const b=await acquire('b');
    process.env.PATH=root;
    await assert.rejects(pool.release('b',false));
    process.env.PATH=path;
    await acquire('b');
    assert.equal(execFileSync('docker',['ps','-q','--filter','name=^/'+b.container+'$']).length,0);
  } finally {process.env.PATH=path;await pool.close();rmSync(root,{recursive:true,force:true});}
});

test('low memory on return evicts other idle containers but preserves active work',{skip:!binary},async t=>{
  const root=mkdtempSync(resolve('node_modules/pressure-'));
  const pool=new ActiveWorkspaces(root,binary!);
  const acquire=fixture(root,pool);
  const running=(name:string)=>execFileSync('docker',['ps','-q','--filter','name=^/'+name+'$']).length>0;
  try {
    const [a,b,c]=await Promise.all([acquire('a'),acquire('b'),acquire('c')]);
    writeFileSync(join(root,'a','saved'),'keep');
    await pool.release('a',true);
    assert.ok(running(a.container));
    t.mock.method(process,'availableMemory',()=>1024);
    await pool.pressure();
    assert.ok(!running(a.container) && running(b.container) && running(c.container));
    assert.equal(readFileSync(join(root,'a','saved'),'utf8'),'keep');
    assert.equal((await c.run('true',signal)).code,0);
    await pool.release('b',true);
    assert.ok(!running(a.container) && !running(b.container) && running(c.container));
  } finally {await pool.close();rmSync(root,{recursive:true,force:true});}
});
