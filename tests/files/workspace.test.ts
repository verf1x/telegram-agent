import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {IsolatedWorkspace} from '../../src/files/workspace.ts';

test('workspace creates an arbitrary file and refuses host paths and symlinks', {skip: !process.env.VERFIX_TEST_FILES}, async()=>{
 const workspace=new IsolatedWorkspace();
 try {
  await workspace.run("printf 'a,b\\n1,2\\n' > result.csv; ln -s /etc/passwd secret",new AbortController().signal);
  const file=await workspace.export('/work/result.csv','Отчёт.csv','text/csv',new AbortController().signal);
  assert.equal(Buffer.from(file.bytes).toString(),'a,b\n1,2\n');
  await assert.rejects(workspace.export('/etc/passwd','secret','text/plain',new AbortController().signal));
  await assert.rejects(workspace.export('/work/secret','secret','text/plain',new AbortController().signal));
  const result=await workspace.run('test ! -e /var/run/docker.sock && test ! -e /home/nikita && curl -fsS --max-time 5 http://127.0.0.1:80',new AbortController().signal);
  assert.notEqual(result.code,0);
 } finally {await workspace.close();}
});

test('uploaded source material is readable in production umask and isolated from other workspaces',{skip:!process.env.VERFIX_TEST_FILES},async()=>{
 const previous=process.umask(0o077);
 const id='11111111-1111-4111-8111-111111111111';
 const root=mkdtempSync(join(tmpdir(),'mounts-'));
 const work=join(root,'work'), originals=join(root,'originals');
 mkdirSync(work);mkdirSync(join(work,'materials'));mkdirSync(originals);writeFileSync(join(originals,id+'.txt'),'source');
 const one=new IsolatedWorkspace(()=>({work,originals}));
 const two=new IsolatedWorkspace();
 try {
  const path='/work/materials/'+id+'.txt';
  const result=await one.run('cat '+path,new AbortController().signal);
  assert.equal(result.output,'source');assert.equal(result.code,0);
  const absent=await two.run('test ! -e '+path,new AbortController().signal);
  assert.equal(absent.code,0);
 } finally {await one.close();await two.close();process.umask(previous);rmSync(root,{recursive:true,force:true});}
});

test('document workspace installs libraries via public internet but cannot use direct host networking',{skip:!process.env.VERFIX_TEST_FILES},async()=>{
 const workspace=new IsolatedWorkspace();const signal=new AbortController().signal;
 try {
  const installed=await workspace.run('python -m pip install --disable-pip-version-check --no-cache-dir --target /work/packages six==1.17.0 && python -c "import six; print(six.__version__)"',signal);
  assert.equal(installed.code,0,installed.output);assert.match(installed.output,/1\.17\.0/);
  const remote=await workspace.run('curl -fsSI --max-time 20 https://example.com',signal);assert.equal(remote.code,0,remote.output);
  const denied=await workspace.run('curl -fsS --max-time 3 http://169.254.169.254',signal);assert.notEqual(denied.code,0);
  const direct=await workspace.run('curl --noproxy "*" -fsS --max-time 3 https://example.com',signal);assert.notEqual(direct.code,0);
  const hardlink=await workspace.run('printf safe >/work/first; ln /work/first /work/second',signal);assert.equal(hardlink.code,0);
  await assert.rejects(workspace.export('/work/second','second','text/plain',signal));
 } finally {await workspace.close();}
});

test('streamed export reads a 51 MiB selection and refuses symlinks',{skip:!process.env.VERFIX_TEST_FILES},async t=>{
  const workspace=new IsolatedWorkspace();
  t.after(()=>workspace.close());
  const signal=new AbortController().signal;
  assert.equal((await workspace.run('truncate -s 51M large; ln -s large link',signal)).code,0);
  let size=0;
  for await (const chunk of workspace.exportStream('/work/large',signal)) {
    assert.ok(chunk.length<1024*1024);
    size+=chunk.length;
  }
  assert.equal(size,51*1024*1024);
  await assert.rejects(async()=>{
    for await(const _ of workspace.exportStream('/work/link',signal)) assert.fail();
  },/ссылк/);
});

test('legacy selection is one-use and never follows links',{skip:!process.env.VERFIX_TEST_FILES},async t=>{
  const box=new IsolatedWorkspace();
  t.after(()=>box.close());
  const signal=new AbortController().signal;
  const path='/work/.export-11111111-1111-4111-8111-111111111111.json';
  await box.run(`echo '{"files":[]}' > ${path}`,signal);
  assert.deepEqual(await box.readSelection(path,signal),{files:[]});
  assert.equal(await box.readSelection(path,signal),undefined);
  await box.run(`ln -s /etc/passwd ${path}`,signal);
  await assert.rejects(box.readSelection(path,signal),/список файлов/);
});
