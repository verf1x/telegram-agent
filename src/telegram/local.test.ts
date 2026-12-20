import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {createServer, type RequestListener} from 'node:http';
import {mkdtemp, mkdir, rm, writeFile, symlink, link} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {openLocalStore} from '../store.ts';
import {TelegramApi} from './transport.ts';

async function fixture(t:TestContext, handler:RequestListener) {
  const filesDir = await mkdtemp(join(tmpdir(),'tg-'));
  const directory = join(filesDir,'123:secret','documents');
  await mkdir(directory,{recursive:true});
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(filesDir,{recursive:true,force:true});
  });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as {port:number}).port;
  return {api:new TelegramApi('123:secret',{baseUrl,filesDir}),directory,filesDir};
}

const chunk = Buffer.alloc(1024*1024,0xab);
async function sample(path:string, count:number) {
  const hash = createHash('sha256');
  for(let i=0;i<count;i++) {
    chunk.writeUInt32LE(i);
    await writeFile(path,chunk,{flag:'a'});
    hash.update(chunk);
  }
  return hash.digest('hex');
}

test('local getFile streams a 21 MiB original from the bot directory',async t=>{
  const {api,directory} = await fixture(t,(req,res)=>{
    assert.equal(req.url,'/bot123:secret/getFile');
    res.end(JSON.stringify({ok:true,result:{file_path:path,file_size:21*chunk.length}}));
  });
  const path = join(directory,'файл.bin');
  const expected = await sample(path,21);
  const store = openLocalStore(join(directory,'..','..','test.sqlite'));
  const address = {userId:2,topicId:77};
  store.put({...address,history:[],request:{id:'task',text:'check',started:1}});
  const file = await store.saveStream(address,'task',{
    chunks:api.downloadStream('id',21*chunk.length),name:'file.bin',mime:'application/octet-stream',
  },new AbortController().signal,'id');
  const hash = createHash('sha256');
  const blob = await store.fileBlob(address,file.id);
  await assert.rejects(store.fileBlob({...address,topicId:78},file.id));
  store.close();
  for await(const part of blob.stream()) {
    assert.ok(part.length<=chunk.length);
    hash.update(part);
  }
  assert.equal(hash.digest('hex'),expected);
});

test('local getFile rejects traversal, other bots, links and truncated files without exposing paths',async t=>{
  let path = '';
  const {api,directory,filesDir} = await fixture(t,(_,res)=>{
    res.end(JSON.stringify({ok:true,result:{file_path:path,file_size:5}}));
  });
  const outside = join(filesDir,'other');
  await writeFile(outside,'hello');
  await symlink(outside,join(directory,'link'));
  await symlink(filesDir,join(directory,'..','photos'));
  await link(outside,join(directory,'hard'));
  await writeFile(join(directory,'short'),'hell');
  for(path of [outside,directory+'/../../other',directory+'/link',directory+'/hard',
    join(directory,'..','photos','other'),directory+'/short',directory.replace('123:secret','123:secret2')+'/file']) {
    await assert.rejects(async()=>{
      for await(const _ of api.downloadStream('id',5)) assert.fail('unexpected bytes');
    },(e:Error)=>e.name==='AttachmentError'&&!e.message.includes(filesDir)&&!e.message.includes('secret'));
  }
});

test('sendDocument retries the same 51 MiB disk file after disconnect and checks the receipt',async t=>{
  let attempt = 0;
  const size = 51*chunk.length;
  const {api,filesDir} = await fixture(t,async(req,res)=>{
    assert.equal(req.url,'/bot123:secret/sendDocument');
    if (++attempt===1) { req.once('data',()=>req.destroy()); return; }
    const hash = createHash('sha256');
    let header = Buffer.alloc(0), left = size, readingHeader = true;
    for await(let data of req) {
      if(readingHeader) {
        const bytes = Buffer.concat([header,data]);
        const filename = bytes.indexOf('filename=');
        const end = bytes.indexOf('\r\n\r\n',filename);
        if(filename<0 || end<0) { header=bytes; continue; }
        readingHeader=false;
        header=bytes.subarray(0,end);
        assert.match(header.toString(),/message_thread_id"\r\n\r\n77/);
        data=bytes.subarray(end+4);
      }
      const payload = data.subarray(0,left);
      hash.update(payload);
      left-=payload.length;
    }
    assert.equal(hash.digest('hex'),expected);
    res.end(JSON.stringify({ok:true,result:{message_id:7,document:{file_size:attempt===2?size-1:size}}}));
  });
  const path = join(filesDir,'answer');
  const expected = await sample(path,51);
  const {openAsBlob} = await import('node:fs');
  const send = async()=>api.sendStoredFile(2,{name:'answer',blob:await openAsBlob(path)}, {message_thread_id:77});
  await assert.rejects(send,/network error/);
  await assert.rejects(send,/не подтвердил.*размер/);
  assert.equal(await send(),7);
});

test('local settings must be paired and cannot point to an external server',async t=>{
  const {FileConfigSource}=await import('../config.ts');
  const root=await mkdtemp(join(tmpdir(),'config-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const env=join(root,'.env');
  for(const settings of ['TELEGRAM_FILES_DIR=/tmp/files','TELEGRAM_LOCAL_URL=http://127.0.0.1:8081',
    'TELEGRAM_LOCAL_URL=http://127.0.0.1:8081@example.org\nTELEGRAM_FILES_DIR=/tmp/files',
    'TELEGRAM_LOCAL_URL=http://127.0.0.1:8081\nTELEGRAM_FILES_DIR=/']) {
    await writeFile(env,'TELEGRAM_BOT_TOKEN=123:secret\nOWNER_TELEGRAM_ID=2\n'+settings);
    assert.throws(()=>new FileConfigSource(env),/TELEGRAM_LOCAL_URL/);
  }
});

test('getFile explains a refusal without exposing the remote description',async t=>{
  const {api}=await fixture(t,(_,res)=>{
    res.writeHead(400);
    res.end(JSON.stringify({ok:false,error_code:400,description:'Bad Request: file is too big /bot123:secret'}));
  });
  await assert.rejects(async()=>{
    for await(const _ of api.downloadStream('id')) assert.fail();
  },(error:Error)=>/размер/i.test(error.message)&&!error.message.includes('secret'));
});

test('local HTTP accepts large documents and confirms PNG fallback by size',async t=>{
  const bytes=Buffer.alloc(51*chunk.length);
  bytes.write('89504e470d0a1a0a','hex');
  bytes.writeUInt32BE(200,16);
  bytes.writeUInt32BE(8000,20);
  let count=0;
  const {api}=await fixture(t,async(req,res)=>{
    assert.equal(req.url,'/bot123:secret/sendDocument');
    let size=0;
    for await(const part of req) size+=part.length;
    assert.ok(size>bytes.length);
    const file_size=++count===2 ? bytes.length-1 : bytes.length;
    res.end(JSON.stringify({ok:true,result:{message_id:count,document:{file_size}}}));
  });
  const file={name:'large.png',mime:'image/png',bytes};
  assert.equal(await api.sendFile(2,file),1);
  const image={kind:'image' as const,name:file.name,mime:file.mime,base64:bytes.toString('base64')};
  await assert.rejects(api.sendPart(2,image),/не подтвердил/);
  assert.equal(await api.sendPart(2,image),3);
});
