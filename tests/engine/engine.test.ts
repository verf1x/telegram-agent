import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,rm,readFile,writeFile,truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { CodexEngine } from '../../src/codex/engine.ts';
import { RequestStopped, type ModelProgress } from '../../src/contracts.ts';

// The RPC fixture must never inherit an operator profile.
const originalHome=process.env.HOME;
const profile=await mkdtemp(join(tmpdir(),'verfix-fixture-home-'));
process.env.HOME=profile;
after(async()=>{
  if(originalHome===undefined)delete process.env.HOME;
  else process.env.HOME=originalHome;
  await rm(profile,{recursive:true,force:true});
});

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhH8AAAAASUVORK5CYII=';
test('native input includes complete prepared material and references to originals in attachment order',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 try {
  const complete='First page\n'+('полный текст '.repeat(10000))+'\nEND';
  const id='11111111-1111-4111-8111-111111111111';
  const response=await engine.run({userId:1,text:'inspect-input',attachments:[
   {name:'../scan.pdf',text:complete,images:[{name:'page-1.png',mime:'image/png',base64:png}]},
   {name:'page.html',text:'',images:[],originalFileId:id},
   {name:'notes.txt',text:'Second document',images:[]},
  ],files:[{id,name:'page.html',mime:'text/html',size:4}],model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}});
  const input=JSON.parse(response.text);
  assert.deepEqual(input.filter((x:any)=>x.type==='image'),[{type:'image',url:'data:image/png;base64,'+png}]);
  const texts=input.filter((x:any)=>x.type==='text').map((x:any)=>x.text);
  assert.ok(texts.some((text:string)=>text.includes(complete)));
  assert.ok(texts.some((text:string)=>text.includes('../scan.pdf')));
  assert.ok(texts.some((text:string)=>text.includes('Second document')));
  assert.ok(texts.every((text:string)=>!text.includes(png)));
  const originalIndex=input.findIndex((x:any)=>x.text?.includes(id));
  assert.match(input[originalIndex]?.text??'',/page\.html.*isolated document workspace/);
  assert.ok(input.findIndex((x:any)=>x.type==='image')<originalIndex);
  assert.ok(originalIndex<input.findIndex((x:any)=>x.text?.includes('Second document')));
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('long lecture pages all reach native input, including when restored from history',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const attachments=[{name:'lecture.pdf',text:'Complete lecture text',images:Array.from({length:101},(_,i)=>({name:`page-${i+1}.png`,mime:'image/png' as const,base64:png}))}];
 const base={userId:1,text:'inspect-input',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  for(const material of [{attachments},{history:[{role:'user' as const,text:'Напиши конспект',attachments}]}]){
   const response=await engine.run({...base,...material});
   const input=JSON.parse(response.text);
   assert.equal(input.filter((item:any)=>item.type==='image').length,101);
   assert.ok(input.some((item:any)=>item.text?.includes('Complete lecture text')));
   const labels=input.filter((item:any)=>item.text?.startsWith('Image ')).map((item:any)=>item.text);
   assert.equal(labels.length,101);
   assert.match(labels[0],/page-1\.png/);
   assert.match(labels.at(-1),/page-101\.png/);
  }
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('resumed native dialogs retain old images and interrupted dialogs never silently restart',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const options={runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')};
 let engine=new CodexEngine(options);
 const base={userId:1,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 const attachments=[{name:'scan.pdf',text:'Complete saved document',images:[{name:'page.png',mime:'image/png' as const,base64:png}]}];
 const history=[{role:'user' as const,text:'Original task',attachments},{role:'assistant' as const,text:'Saved answer'}];
 try {
  const first=await engine.run({...base,text:'inspect-input',attachments});
  await engine.close();engine=new CodexEngine(options);
  const resumed=JSON.parse((await engine.run({...base,threadId:first.threadId,text:'inspect-input',history})).text);
  assert.deepEqual(resumed,[{type:'text',text:'inspect-input',text_elements:[]}]);
  const abort=new AbortController();
  await assert.rejects(engine.run({...base,threadId:first.threadId,text:'wait',
   signal:AbortSignal.any([abort.signal,AbortSignal.timeout(5000)]),onProgress:()=>abort.abort()}),/cancelled/);
  await assert.rejects(engine.run({...base,threadId:first.threadId,text:'inspect-input',history}),/продолжить диалог/);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('a rebuilt thread includes earlier generated images before the current task', async () => {
  const runtimeDir = await mkdtemp(join(tmpdir(), 'verfix-engine-test-'));
  const engine = new CodexEngine({runtimeDir, codexCommand: resolve('tests/fixtures/codex.mjs')});
  try {
    const bytes = Buffer.from(png, 'base64');
    const response = await engine.run({
      userId: 1, text: 'inspect-input', model: 'gpt-6.1-sol', effort: 'medium',
      signal: new AbortController().signal, onThread: () => {},
      history: [
        {role: 'user', text: 'Draw a picture'},
        {role: 'assistant', text: 'Picture ready', imageIds: ['previous']},
      ],
      files: [{id: 'previous', name: 'picture.png', mime: 'image/png', size: bytes.length}],
      readFile: id => {
        assert.equal(id, 'previous');
        return bytes;
      },
    });
    const input = JSON.parse(response.text);
    assert.deepEqual(input.at(-3), {type: 'image', url: 'data:image/png;base64,' + png});
    assert.equal(input.at(-1).text, 'inspect-input');
  } finally {
    await engine.close();
    await rm(runtimeDir, {recursive: true, force: true});
  }
});

test('invalid inputs fail before allocation and unsupported images return an explicit error',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 let persisted=false;
 const base={userId:1,text:'inspect-input',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{persisted=true;}};
 try {
  for(const image of [{mime:'image/png',base64:'https://api.telegram.org/file/botSECRET/x'},{mime:'image/svg+xml',base64:png}]) {
   await assert.rejects(engine.run({...base,attachments:[{name:'invalid',text:'',images:[{name:'x',...image} as any]}]}),(error:Error)=>error.name==='AttachmentError'&&!error.message.includes('SECRET'));
  }
  assert.equal(persisted,false);
  await assert.rejects(engine.run({...base,model:'text-only',attachments:[{name:'scan',text:'',images:[{name:'x.png',mime:'image/png',base64:png}]}]}),(error:Error)=>error.name==='ModelSelectionError'&&/изображени/.test(error.message));
  assert.equal(persisted,true); // The allocation is tracked for cleanup even if model validation fails.
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('full multimodal rebuild and large echoed user input fit bounded app-server frames',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const image=(size:number)=>{const bytes=Buffer.alloc(size);Buffer.from(png,'base64').copy(bytes);return {name:'page.png',mime:'image/png' as const,base64:bytes.toString('base64')};};
 try {
  const result=await engine.run({userId:1,text:'accept-large-input',history:[{role:'user',text:'prior task',attachments:[{name:'old.pdf',text:'all old text',images:[image(2_900_000)]}]},{role:'assistant',text:'h'.repeat(30_000)+'HISTORY-END'}],attachments:[{name:'current.pdf',text:'all current text',images:[image(5_800_000)]}],model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}});
  assert.equal(result.text,'native images: 2; history tail: true');
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('oversized current input fails safely without persisting or silently truncating the task under memory pressure',async t=>{
 t.mock.method(process,'availableMemory',()=>256*1024**2);
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 let persisted=false;
 try {
  await assert.rejects(engine.run({userId:1,text:'h'.repeat(24*1024*1024),model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{persisted=true;}}),(error:Error)=>error.name==='AttachmentError'&&/разделите/.test(error.message));
  assert.equal(persisted,false);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('Codex owns compaction and reports a hard context error',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const base={model:'gpt-6.1-sol',effort:'medium',userId:1,signal:new AbortController().signal,onThread:()=>{}};
 try {
  const response=await engine.run({...base,text:'context-window-pressure'});
  assert.ok(!('contextPressure' in response));
  assert.equal(response.text,'Answered within model window');
  await assert.rejects(engine.run({...base,text:'context-window-exceeded'}),/окно контекста модели/);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('a failed resume never starts a replacement or exposes provider details',async t=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-resume-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 t.after(async()=>{await engine.close();await rm(runtimeDir,{recursive:true,force:true});});
 const base={userId:1,model:'gpt-6.1-sol',effort:'medium',text:'remember:OLD',signal:new AbortController().signal,onThread:()=>{}};
 const first=await engine.run(base);
 await writeFile(join(runtimeDir,'codex','dialogs',first.threadId,'home','reject-resume'),'1');
 const follow={...base,threadId:first.threadId,text:'recall'};
 await assert.rejects(engine.run(follow),(error:Error)=>/продолжить диалог/.test(error.message)&&!error.message.includes('PRIVATE'));
 assert.equal((await engine.run(follow)).text,'OLD');
 await assert.rejects(engine.run({...follow,requestId:'failed',text:'reject-start'}),/Codex request failed/);
 assert.equal((await engine.run(follow)).text,'OLD');
});

test('catalog preserves supported model and reasoning levels',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 try { assert.deepEqual(await engine.listModels(),[
  {id:'gpt-6.2-sol',displayName:'GPT-6.2-Sol',supportedEfforts:['low','medium'],defaultEffort:'low'},
  {id:'gpt-6.1-sol',displayName:'Sol',supportedEfforts:['medium'],defaultEffort:'low'},
  {id:'text-only',displayName:'Text Only',supportedEfforts:['medium'],defaultEffort:'medium'},
 ]); }
 finally {await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('a missing model or unsupported effort rejects the request and preserves the completed native dialogue',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const base={userId:1,model:'gpt-6.2-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  const first=await engine.run({...base,text:'remember:MODEL_CHECK'});
  const followUp={...base,threadId:first.threadId,text:'recall'};
  await assert.rejects(engine.run({...followUp,model:'missing-model'}),/Модель этого диалога недоступна/);
  await assert.rejects(engine.run({...followUp,effort:'high'}),/Уровень рассуждения недоступен/);
  const result=await engine.run(followUp);
  assert.equal(result.text,'MODEL_CHECK');
  assert.equal(result.threadId,first.threadId);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('a transient catalog failure can be retried in the same native dialogue',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const base={userId:1,model:'gpt-6.2-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  const first=await engine.run({...base,text:'remember:CATALOG_TRANSIENT'});
  const followUp={...base,threadId:first.threadId,text:'recall'};
  await assert.rejects(engine.run(followUp),
   (error:Error)=>/Каталог моделей Codex сейчас недоступен/.test(error.message)&&!error.message.includes('PRIVATE'));
  const result=await engine.run(followUp);
  assert.equal(result.text,'CATALOG_TRANSIENT');
  assert.equal(result.threadId,first.threadId);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('a model rejected by inference produces a safe availability error',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 try {
  await assert.rejects(engine.run({userId:1,model:'gpt-6.2-sol',effort:'medium',text:'model-not-found',signal:new AbortController().signal,onThread:()=>{}}),
   (error:Error)=>/Модель этого диалога недоступна/.test(error.message)&&!error.message.includes('PRIVATE'));
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('a dialog persists its thread before returning only the final answer',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 let saved='';
 try {
  const result=await engine.run({userId:123,text:'What is six times seven?',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:id=>{saved=id;}});
  assert.equal(result.threadId,saved);assert.equal(result.text,'42');assert.deepEqual(result.images,[]);
 } finally {await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('dialogs resume independently after restart and deleted context cannot resume',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const options={runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')};
 let engine=new CodexEngine(options);
 const query=(userId:number,text:string,threadId?:string)=>engine.run({userId,text,...(threadId?{threadId}:{}),model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}});
 try {
  const first=await query(1,'remember:ALPHA');const second=await query(2,'remember:BETA');
  await engine.close();engine=new CodexEngine(options);
  assert.equal((await query(1,'recall',first.threadId)).text,'ALPHA');assert.equal((await query(2,'recall',second.threadId)).text,'BETA');
  await assert.rejects(query(2,'recall',first.threadId),/unavailable/);
  await engine.deleteThread(first.threadId);
  await assert.rejects(query(1,'recall',first.threadId),/продолжить диалог/);
  assert.equal((await query(2,'recall',second.threadId)).text,'BETA');
 }finally {await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('cancellation while opening a saved dialog preserves its completed context',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const base={userId:1,model:'gpt-6.1-sol',effort:'medium',onThread:()=>{}};
 try {
  const first=await engine.run({...base,text:'remember:COMMITTED',signal:new AbortController().signal});
  const abort=new AbortController();let persisted=false;
  const pending=engine.run({...base,threadId:first.threadId,text:'recall',signal:abort.signal,onThread:()=>{persisted=true;}});
  abort.abort();
  await assert.rejects(pending,/cancelled/);assert.equal(persisted,false);
  const next=await engine.run({...base,threadId:first.threadId,text:'recall',signal:new AbortController().signal});
  assert.equal(next.text,'COMMITTED');assert.equal(next.threadId,first.threadId);
 }finally {await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('the caller controls request lifetime beyond ten minutes and can still cancel',async(t)=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const abort=new AbortController();
 t.mock.timers.enable({apis:['setTimeout']});
 try {
  const result=await engine.run({userId:1,text:'six times seven',model:'gpt-6.1-sol',effort:'medium',signal:abort.signal,onThread:()=>{t.mock.timers.tick(600001);}});
  assert.equal(result.text,'42');assert.equal(abort.signal.aborted,false);
  await assert.rejects(engine.run({userId:1,text:'wait',model:'gpt-6.1-sol',effort:'medium',signal:abort.signal,onThread:()=>abort.abort()}),/cancelled/);
 }finally {await engine.close();t.mock.timers.reset();await rm(runtimeDir,{recursive:true,force:true});}
});


test('a native generated image returns verified inline PNG bytes without reading its savedPath',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 try {
  const result=await engine.run({userId:1,text:'native-image:valid',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}});
  assert.equal(result.text,'Created artwork');
  assert.equal(result.images.length,1);
  assert.equal(result.images[0]!.mime,'image/png');
  assert.equal(result.images[0]!.name,'generated-image-1.png');
  assert.deepEqual(Buffer.from(result.images[0]!.bytes),await readFile('tests/fixtures/attachments/tiny.png'));
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});


test('native images retain generation order and duplicate or foreign notifications do not add images',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 try {
  const result=await engine.run({userId:1,text:'native-image:ordered',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}});
  assert.deepEqual(result.images.map(image=>image.name),['generated-image-1.png','generated-image-2.png']);
  assert.deepEqual(Buffer.from(result.images[0]!.bytes),await readFile('tests/fixtures/attachments/tiny.png'));
  assert.deepEqual(Buffer.from(result.images[1]!.bytes),await readFile('tests/fixtures/attachments/transparent.png'));
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('native artwork without assistant prose still returns an image and a friendly explanation',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 try {
  const result=await engine.run({userId:1,text:'native-image:image-only',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}});
  assert.equal(result.images.length,1);assert.match(result.text,/Изображени/);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});


test('new and restarted dialogs enable artwork and documents while retaining the isolated worker policy',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const options={runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')};
 let engine=new CodexEngine(options);
 const base={userId:1,text:'native-image:policy',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  const first=await engine.run(base);
  await engine.close();engine=new CodexEngine(options);
  const resumed=await engine.run({...base,threadId:first.threadId});
  for(const [index,response] of [first,resumed].entries()){
   const report=JSON.parse(response.text);
   assert.equal(report.threadMethod,index?'thread/resume':'thread/start');
   assert.match(report.config,/web_search = "live"/);
   assert.match(report.config,/image_generation = true/);
   assert.match(report.config,/omit_app_server_notification_media = false/);
   for(const feature of ['shell_tool','view_image','apps','plugins','hooks','computer_use','in_app_browser','code_mode','multi_agent','memories','request_permissions_tool'])assert.ok(report.config.includes(feature+' = false'));
   assert.match(report.config,/code_mode_host = true/);assert.match(report.config,/enabled = false/);
   assert.deepEqual(report.turnParams.environments,[]);
   if(index===0)assert.deepEqual(report.threadParams.environments,[]);
   assert.equal(report.threadParams.permissions,'bot');assert.equal(report.turnParams.permissions,'bot');
   assert.doesNotMatch(report.threadParams.developerInstructions,/isolated_|dialogue_materials|image_gen|Python/);
   assert.match(report.threadParams.developerInstructions,/export_files/);
   if(index===0)assert.deepEqual(report.threadParams.dynamicTools.map((tool:any)=>tool.name),['export_files']);
  }
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('resume refreshes model-visible document instructions and current materials in legacy native history',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const options={runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')};
 let engine=new CodexEngine(options);
 const base={userId:1,topicId:7,text:'native-image:policy',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  const first=await engine.run(base);
  await engine.close();
  await writeFile(join(runtimeDir,'codex','dialogs',first.threadId,'home','fake-instructions'),'Only numerical Python calculations are available.');
  engine=new CodexEngine(options);
  const files=[{id:'11111111-1111-4111-8111-111111111111',name:'saved.pdf',mime:'application/pdf',size:42}];
  const resumed=await engine.run({...base,threadId:first.threadId,files});
  assert.equal(resumed.threadId,first.threadId);
  const report=JSON.parse(resumed.text);
  assert.doesNotMatch(report.modelInstructions,/isolated_|dialogue_materials/);
  assert.match(report.modelInstructions,/export_files/);
  assert.ok(report.modelInstructions.includes('/work/materials/index.json'));
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});


test('completed native images survive another image hitting quota with their explanation and a safe partial notice',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 try {
  const result=await engine.run({userId:1,text:'native-image:mixed',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}});
  assert.deepEqual(result.images.map(image=>image.name),['generated-image-1.png']);
  assert.deepEqual(Buffer.from(result.images[0]!.bytes),await readFile('tests/fixtures/attachments/tiny.png'));
  assert.match(result.text,/^Created artwork\n\n/);
  assert.match(result.text,/часть изображений/);
  assert.match(result.text,/лимит/);
  assert.doesNotMatch(result.text,/SECRET|\/etc/);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('a failed turn retains its completed native image without silently replacing the thread',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const base={userId:1,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  const result=await engine.run({...base,text:'native-image:completed-failed-turn'});
  assert.equal(result.incomplete,true);
  assert.equal(result.images.length,1);
  assert.match(result.text,/^Created artwork\n\n/);
  assert.match(result.text,/часть изображений/);
  await assert.rejects(engine.run({...base,threadId:result.threadId,text:'native-image:valid'}),/продолжить диалог/);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('failed, unfinished or non-inline native generation never claims successful delivery',async(t)=>{
 for(const scenario of ['failed','failed-with-result','failed-turn','in-progress','started-only','missing-inline','missing-result'])await t.test(scenario,async()=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
  try {
   await assert.rejects(engine.run({userId:1,text:'native-image:'+scenario,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}}),(error:Error)=>error.name==='ImageGenerationError'&&!error.message.includes('SECRET')&&!error.message.includes('/etc'));
  }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
 });
});

test('mixed malformed or non-inline results keep verified images ordered and deduplicated with a partial notice',async(t)=>{
 for(const scenario of ['missing-inline','malformed','unfinished'])await t.test(scenario,async()=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
  try {
   const result=await engine.run({userId:1,text:'native-image:mixed-'+scenario,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}});
   assert.deepEqual(result.images.map(image=>image.name),['generated-image-1.png','generated-image-2.png']);
   assert.deepEqual(Buffer.from(result.images[0]!.bytes),await readFile('tests/fixtures/attachments/tiny.png'));
   assert.deepEqual(Buffer.from(result.images[1]!.bytes),await readFile('tests/fixtures/attachments/transparent.png'));
   assert.match(result.text,/^Created artwork\n\n/);assert.match(result.text,/часть изображений/);
   assert.doesNotMatch(result.text,/SECRET|\/etc|file:\/\//);
  }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
 });
});


test('native image results reject malformed base64, broken PNG chunks and invalid dimensions',async(t)=>{
 for(const scenario of ['url','dataurl','whitespace','invalid','truncated','trailer','signature','crc','dimensions','zero','object','noncanonical'])await t.test(scenario,async()=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
  try {
   await assert.rejects(engine.run({userId:1,text:'native-image:malformed-'+scenario,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}}),(error:Error)=>error.name==='ImageGenerationError'&&!error.message.includes('SECRET'));
  }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
 });
});

test('native output supports four images and large results alongside echoed image inputs',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const base={userId:1,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  assert.equal((await engine.run({...base,text:'native-image:four'})).images.length,4);
  const bytes=Buffer.alloc(5500000);Buffer.from(png,'base64').copy(bytes);
  const result=await engine.run({...base,text:'native-image:max-budget',attachments:[{name:'scan.png',text:'',images:[{name:'scan.png',mime:'image/png',base64:bytes.toString('base64')}]}]});
  assert.deepEqual(result.images.map(image=>image.bytes.length),[8000000,8000000,8000000]);
  assert.ok(result.text);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('native output accepts valid PNGs beyond former per-file, count and aggregate limits',async(t)=>{
 for(const [scenario,count] of [['image-limit',1],['too-many',5],['total-limit',3]] as const)await t.test(scenario,async()=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
  try {
   const result=await engine.run({userId:1,text:'native-image:'+scenario,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}});
   assert.equal(result.images.length,count);
   assert.doesNotMatch(result.text,/часть изображений/);
  }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
 });
});


test('notification-only native completion delivers its image and wrong turn summaries are ignored',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const base={userId:1,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  for(const scenario of ['notification-only','wrong-turn-summary']){
   const response=await engine.run({...base,text:'native-image:'+scenario});
   assert.equal(response.images.length,1);assert.equal(response.text,'Created artwork');
  }
  const ordinary=await engine.run({...base,text:'native-image:unavailable'});
  assert.deepEqual(ordinary.images,[]);assert.match(ordinary.text,/unavailable/);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('cancelling native generation returns promptly and does not reuse its incomplete thread',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const abort=new AbortController();let timer:NodeJS.Timeout|undefined,saved='';
 const base={userId:1,model:'gpt-6.1-sol',effort:'medium',signal:abort.signal,onThread:(id:string)=>{saved=id;timer=setTimeout(()=>abort.abort(),200);}};
 try {
  await assert.rejects(engine.run({...base,text:'native-image:wait'}),/cancelled/);
  await assert.rejects(engine.run({...base,threadId:saved,text:'native-image:valid',signal:new AbortController().signal,onThread:()=>{}}),/продолжить диалог/);
 }finally{if(timer)clearTimeout(timer);await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('cancellation after native image completion still rejects delivery',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const abort=new AbortController();let timer:NodeJS.Timeout|undefined;
 try {
  await assert.rejects(engine.run({userId:1,text:'native-image:completed-then-wait',model:'gpt-6.1-sol',effort:'medium',signal:abort.signal,onThread:()=>{timer=setTimeout(()=>abort.abort(),200);}}),/cancelled/);
 }finally{if(timer)clearTimeout(timer);await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('an app-server frame above the available memory budget fails safely',async t=>{
 t.mock.method(process,'availableMemory',()=>512*1024**2);
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 try {
  await assert.rejects(engine.run({userId:1,text:'native-image:oversized-frame',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}}),/^Error: Codex request failed$/);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('native contexts reject reuse from another topic of the same user and bind legacy context only once',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-topics-'));
 const options={runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')};
 let engine=new CodexEngine(options);
 const base={userId:1,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  const work=await engine.run({...base,topicId:11,text:'remember:WORK'});
  const study=await engine.run({...base,topicId:12,text:'remember:STUDY'});
  await assert.rejects(engine.run({...base,topicId:12,threadId:work.threadId,text:'recall'}),/unavailable/);
  const legacy=await engine.run({...base,text:'remember:LEGACY'});
  await engine.bindLegacyThread(legacy.threadId,{userId:1,topicId:13});
  await engine.bindLegacyThread(legacy.threadId,{userId:1,topicId:13});
  await assert.rejects(engine.bindLegacyThread(legacy.threadId,{userId:1,topicId:14}),/unavailable/);
  await assert.rejects(engine.bindLegacyThread(legacy.threadId,{userId:2,topicId:13}),/unavailable/);
  await engine.close();engine=new CodexEngine(options);
  assert.equal((await engine.run({...base,topicId:11,threadId:work.threadId,text:'recall'})).text,'WORK');
  assert.equal((await engine.run({...base,topicId:12,threadId:study.threadId,text:'recall'})).text,'STUDY');
  assert.equal((await engine.run({...base,topicId:13,threadId:legacy.threadId,text:'recall'})).text,'LEGACY');
 } finally {await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('cancelled thread allocation creates no native files after its cleanup has completed',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-allocation-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 let allocated='';
 try {
  await assert.rejects(engine.run({userId:1,topicId:11,text:'remember:SECRET',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:id=>{allocated=id;throw new Error('allocation cancelled');}}));
  await assert.rejects(readFile(join(runtimeDir,'codex','dialogs',allocated,'state.json')),{code:'ENOENT'});
 } finally {await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

async function exportFixture(root:string,stream=false){
  const work=join(root,'work'), originals=join(root,'originals');
  await mkdir(join(work,'materials'),{recursive:true});
  await mkdir(originals);
  await writeFile(join(work,'result.csv'),'a,b\n1,2');
  if(stream){
    for(let i=0;i<12;i++)await writeFile(join(work,i+'.csv'),'');
    await truncate(join(work,'0.csv'),51*1024*1024);
  }
  return ()=>({work,originals});
}

for(const scenario of ['complete','partial','missing-first'])test('document tool exports completed files through persistence: '+scenario,{skip:!process.env.VERFIX_TEST_FILES},async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-files-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const files:any[]=[];
 try {
  const result=await engine.run({workspace:await exportFixture(runtimeDir),userId:2,text:'files:'+scenario,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{},onFile:async file=>{
   files.push(file);return {id:'stored-'+files.length,name:file.name,mime:file.mime,size:file.bytes.length};
  }});
  assert.equal(files.length,1);assert.equal(Buffer.from(files[0].bytes).toString(),'a,b\n1,2');
  assert.deepEqual(result.fileIds,['stored-1']);
  if(scenario==='partial'||scenario==='missing-first')assert.match(result.text,/Не удалось/);
 } finally {await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('engine startup collects document staging left by an interrupted previous process',async()=>{
 const {mkdir,writeFile,stat}=await import('node:fs/promises');
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-staging-'));
 const directory=join(runtimeDir,'codex','dialogs','11111111-1111-4111-8111-111111111111','workspaces');
 await mkdir(directory,{recursive:true});await writeFile(join(directory,'private-source'),'private material');
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 try {
  assert.equal((await engine.health()).available,true);
  await assert.rejects(stat(directory));
 } finally {await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});
test('Codex streams only public answer fragments from the active turn', async () => {
  const runtimeDir = await mkdtemp(join(tmpdir(), 'verfix-engine-test-'));
  const engine = new CodexEngine({runtimeDir, codexCommand: resolve('tests/fixtures/codex.mjs')});
  const events: ModelProgress[] = [];
  try {
    const result = await engine.run({userId: 1, topicId: 7, text: 'stream:complete',
      model: 'gpt-6.2-sol', effort: 'medium', signal: AbortSignal.timeout(5000),
      onThread: () => {}, onProgress: event => events.push(event)});
    assert.deepEqual(events, [{kind: 'text', delta: 'Hello '}, {kind: 'text', delta: 'world'}]);
    assert.equal(result.text, 'Hello world');
  } finally { await engine.close(); await rm(runtimeDir, {recursive: true, force: true}); }
});

for (const history of ['paginated', 'legacy'] as const) {
  test(`stop preserves previous native context with ${history} Codex history`, {timeout: 8000}, async () => {
    const runtimeDir = await mkdtemp(join(tmpdir(), 'verfix-engine-test-'));
    const engine = new CodexEngine({runtimeDir, codexCommand: resolve('tests/fixtures/codex.mjs')});
    const base = {userId: 1, topicId: 7, model: 'gpt-6.2-sol', effort: 'medium', onThread: () => {}};
    try {
      const previous = await engine.run({...base, requestId: 'previous', text: 'remember:PREVIOUS ART', signal: AbortSignal.timeout(2000)});
      const stop = new AbortController();
      const stopped = await engine.run({...base, requestId: 'stopped', threadId: previous.threadId,
        text: history === 'legacy' ? 'stream:stop-legacy' : 'stream:stop',
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
        onProgress(event) { if (event.kind === 'text') stop.abort(new RequestStopped()); },
      }).catch(error => error as Error);
      assert.match((stopped as Error).message, /cancelled/);
      assert.equal(await engine.restoreStoppedThread(previous.threadId, 'stopped', base), true);
      const followUp = await engine.run({...base, text: 'recall', threadId: previous.threadId, signal: AbortSignal.timeout(2000)});
      assert.equal(followUp.text, 'PREVIOUS ART');
      assert.equal(followUp.threadId, previous.threadId);
    } finally { await engine.close(); await rm(runtimeDir, {recursive: true, force: true}); }
  });
}

test('local export_files routes a large Docker result through streaming persistence',{skip:!process.env.VERFIX_TEST_FILES},async t=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-stream-'));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
  t.after(async()=>{ await engine.close(); await rm(runtimeDir,{recursive:true,force:true}); });
  let size=0;
  const result=await engine.run({
    workspace:await exportFixture(runtimeDir,true),userId:2,text:'files:stream',model:'gpt-6.1-sol',effort:'medium',
    signal:AbortSignal.timeout(30000),onThread:()=>{},
    onFile:async()=>assert.fail('buffered export'),
    onStreamFile:async ({chunks,name,mime})=>{
      for await(const part of chunks) size+=part.byteLength;
      return {id:name,name,mime,size};
    },
  });
  assert.equal(size,51*1024*1024);
  assert.deepEqual(result.fileIds,Array.from({length:12},(_,i)=>i+'.csv'));
  const instructions=await readFile(join(runtimeDir,'codex','dialogs',result.threadId,'home','fake-instructions'),'utf8');
  assert.doesNotMatch(instructions,/50 MB each/);
});

test('photo input keeps JPEG bytes and the scoped workspace path even for text-only models',async t=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-photo-'));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
  t.after(async()=>{ await engine.close(); await rm(runtimeDir,{recursive:true,force:true}); });
  const bytes=await readFile('tests/fixtures/attachments/question.jpg');
  const id='11111111-1111-4111-8111-111111111111';
  const file={id,name:'photo.jpg',size:bytes.length,mime:'image/jpeg'};
  for(const model of ['gpt-6.1-sol','text-only']){
    const result=await engine.run({userId:1,text:'inspect-input',model,effort:'medium',
      signal:new AbortController().signal,onThread:()=>{},files:[file],
      attachments:[{name:file.name,text:'',images:[],photo:true,originalFileId:id}],
      readFile:key=>{assert.equal(model,'gpt-6.1-sol');assert.equal(key,id);return bytes;}});
    const input=JSON.parse(result.text);
    assert.ok(input.some((item:any)=>item.text?.includes('/work/materials/'+id+'.jpg')));
    const images=input.filter((item:any)=>item.type==='image');
    assert.deepEqual(images,model==='text-only'?[]:[{type:'image',url:'data:image/jpeg;base64,'+bytes.toString('base64')}]);
  }
});

test('photo beyond the RPC frame stays accessible alongside a native editing reference',async t=>{
  t.mock.method(process,'availableMemory',()=>256*1024**2);
  const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-edit-'));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
  t.after(async()=>{ await engine.close(); await rm(runtimeDir,{recursive:true,force:true}); });
  const jpeg=await readFile('tests/fixtures/attachments/question.jpg');
  const files=[{id:'large',name:'long.jpg',size:30_000_000,mime:'image/jpeg'},
    {id:'sample',name:'reference.jpg',size:jpeg.length,mime:'image/jpeg'}];
  const base={userId:1,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{},
    files,attachments:files.map(file=>({name:file.name,text:'',images:[],photo:true,originalFileId:file.id})),
    readFile:(key:string)=>{assert.equal(key,'sample');return jpeg;}};
  const policy=JSON.parse((await engine.run({...base,text:'native-image:policy'})).text);
  assert.ok(policy.turnParams.input.some((item:any)=>item.text?.includes('/work/materials/bGFyZ2U.jpg')));
  assert.deepEqual(policy.turnParams.input.filter((item:any)=>item.type==='image'),
    [{type:'image',url:'data:image/jpeg;base64,'+jpeg.toString('base64')}]);
  await assert.rejects(engine.run({...base,text:'reject-photo'}),(error:Error)=>
    /Codex.*фото/.test(error.message) && !error.message.includes('SECRET'));
  const edited=await engine.run({...base,text:'native-image:edit-reference'});
  assert.deepEqual(Buffer.from(edited.images[0]!.bytes),await readFile('tests/fixtures/attachments/tiny.png'));
});

test('web search on a resumed turn keeps Markdown, formulas, tables and code intact',async t=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-search-'));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
  t.after(async()=>{await engine.close();await rm(runtimeDir,{recursive:true,force:true});});
  const base={userId:1,model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
  const first=await engine.run({...base,text:'start'});
  const events:ModelProgress[]=[];
  const answer=await engine.run({...base,threadId:first.threadId,text:'search',onProgress:event=>events.push(event)});
  assert.deepEqual(events,[{kind:'stage',stage:'searching'},{kind:'stage',stage:'responding'}]);
  assert.equal(answer.text,'[Data](https://example.org)\n\n| x |\n|---|\n| $x^2$ |\n\n```js\nx*x\n```');
});

test('turn/steer binds native IDs and sends the photo with the clarification', {timeout:5000}, async t=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-steer-'));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
  t.after(async()=>{await engine.close();await rm(runtimeDir,{recursive:true,force:true});});
  let result:Promise<string>|undefined;
  const response=await engine.run({userId:1,text:'inspect-steer',model:'gpt-6.1-sol',effort:'medium',
    signal:AbortSignal.timeout(3000),onThread:()=>{},onTurn:steer=>{
      result=steer({text:'detail',attachments:[{name:'a.jpg',originalFileId:'a',photo:true,text:'',images:[]}],
        files:[{id:'a',name:'a.jpg',mime:'image/jpeg',size:3}],readFile:()=>Buffer.from('ffd8ff','hex')});
    }});
  assert.equal(await result,'accepted');
  const {threadId,expectedTurnId,input}=JSON.parse(response.text);
  assert.equal(threadId,'native-thread');
  assert.equal(expectedTurnId,'turn-1');
  assert.equal(input[0].text,'detail');
  assert.deepEqual(input.at(-1),{type:'image',url:'data:image/jpeg;base64,/9j/'});
});

test("a turn above the former 24 MiB cap reaches Codex intact",async t=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),"verfix-large-"));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve("tests/fixtures/codex.mjs")});
  t.after(async()=>{await engine.close();await rm(runtimeDir,{recursive:true,force:true});});
  const result=await engine.run({userId:1,text:"accept-large-input",history:[{role:"user",text:"x".repeat(25*1024**2)+"HISTORY-END"}],
    model:"gpt-6.1-sol",effort:"medium",signal:new AbortController().signal,onThread:()=>{}});
  assert.match(result.text,/history tail: true/);
});

test("RPC activity renews the silence deadline and a stalled turn is cancelled",{timeout:5000},async t=>{
  const runtimeDir=await mkdtemp(join(tmpdir(),"verfix-silence-"));
  const engine=new CodexEngine({runtimeDir,codexCommand:resolve("tests/fixtures/codex.mjs")});
  t.after(async()=>{await engine.close();await rm(runtimeDir,{recursive:true,force:true});});
  const timer=globalThis.setTimeout;
  t.mock.method(globalThis,"setTimeout",(fn,ms,...args)=>timer(fn,ms===1_200_000?500:ms,...args));
  const base={userId:1,model:"gpt-6.1-sol",effort:"medium",signal:new AbortController().signal,onThread:()=>{}};
  assert.equal((await engine.run({...base,text:"long-turn"})).text,"done");
  await assert.rejects(engine.run({...base,text:"silent"}),/cancelled/);
});

test('personal style starts and rolls back in the same native thread',async()=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-style-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const base={userId:1,topicId:7,text:'native-image:policy',model:'gpt-6.1-sol',effort:'medium',signal:new AbortController().signal,onThread:()=>{}};
 try {
  const style=(await readFile(resolve("prompts/tsundere.txt"),"utf8")).trim();
  const first=await engine.run({...base,chatStyle:style});
  const start=JSON.parse(first.text);
  assert.ok(start.turnParams.input.at(-1).text.includes(JSON.stringify(style)));
  assert.ok(!start.modelInstructions.includes(style));
  const resumed=await engine.run({...base,threadId:first.threadId});
  assert.equal(first.threadId,resumed.threadId);
  assert.match(JSON.parse(resumed.text).modelInstructions,/указания по стилю чата отменены/);
  const again=await engine.run({...base,threadId:first.threadId,chatStyle:"Коротко"});
  assert.match(JSON.parse(again.text).turnParams.input.at(-1).text,/Коротко/);
 }finally{await engine.close();await rm(runtimeDir,{recursive:true,force:true});}
});

test('catalog and resumed dialogue pick up newer ChatGPT credentials for the same account',async t=>{
 const runtimeDir=await mkdtemp(join(tmpdir(),'verfix-engine-test-'));
 const engine=new CodexEngine({runtimeDir,codexCommand:resolve('tests/fixtures/codex.mjs')});
 const home=join(profile,'.codex');
 await mkdir(home,{recursive:true});
 t.after(async()=>{await engine.close();await rm(runtimeDir,{recursive:true,force:true});await rm(home,{recursive:true,force:true});});
 const login=(account_id:string,access_token:string,last_refresh:string)=>writeFile(join(home,'auth.json'),
  JSON.stringify({auth_mode:'chatgpt',tokens:{account_id,access_token},last_refresh,OPENAI_API_KEY:'ignored'}));
 const hasAstra=async()=> (await engine.listModels()).some(m=>m.id==='gpt-6.3-astra');
 await login('owner','old','2026-11-18T00:00:00Z');
 assert.equal(await hasAstra(),false);
 const base={userId:1,model:'gpt-6.2-sol',effort:'medium',signal:AbortSignal.timeout(10000),onThread:()=>{}};
 const first=await engine.run({...base,text:'remember:ASTRA'});
 await login('owner','fresh','2026-12-29T00:00:00Z');
 assert.equal(await hasAstra(),true);
 assert.equal((await engine.run({...base,threadId:first.threadId,model:'gpt-6.3-astra',text:'recall'})).text,'ASTRA');
 assert.ok(!(await readFile(join(runtimeDir,'codex/catalog/home/auth.json'),'utf8')).includes('ignored'));
 await login('owner','old','2026-11-18T00:00:00Z');
 assert.equal(await hasAstra(),true);
 await login('other','different','2026-12-30T00:00:00Z');
 assert.equal(await hasAstra(),true);
});
