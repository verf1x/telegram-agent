import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {CodexEngine} from '../../src/codex/engine.ts';

const binary=process.env.VERFIX_TEST_EXEC;
test('real app-server resumes only inside Docker with synthetic credentials',{skip:!binary},async()=>{
  const root=mkdtempSync(resolve('node_modules/native-'));
  const work=join(root,'work'), originals=join(root,'originals');
  mkdirSync(join(work,'materials'),{recursive:true});
  mkdirSync(originals);
  const old=process.env.HOME;
  process.env.HOME=root;
  mkdirSync(join(root,'.codex'));
  writeFileSync(join(root,'.codex/auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'synthetic'}}));
  let pending='',output='',extra='',mode='normal';
  let denied='';
  let schemas:string[]=[],history='',exported=false,revisionVerified=false;
  const cancel=new AbortController();
  const running=(id:string)=>execFileSync('docker',['ps','-q','--filter','id='+id]).length>0;
  const server=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    const data=JSON.parse(body);
    schemas=data.tools.map((tool:any)=>tool.name);
    history=JSON.stringify(data.input);
    let result=data.input.find((x:any)=>x.type==='function_call_output' && x.call_id===pending);
    if(mode==='manifest' && !result){
      const path=history.match(/\/work\/\.export-[a-f0-9-]+\.json/g)?.at(-1);
      const selection={files:[{path:'/work/chosen.txt',name:'chosen.txt',mime:'text/plain'}]};
      extra=path ? `echo chosen > chosen.txt; echo draft > draft.txt; echo '${JSON.stringify(selection)}' > ${path};` : '';
    }
    const obsolete=mode==='obsolete' && !result;
    if(mode==='obsolete' && result){
      denied=JSON.stringify(result.output);
      result=undefined;
      mode='normal';
    }
    if(result){
      output=result.output;
      if(mode==='drop'){
        const id=readFileSync(join(work,'result'),'utf8').trim().split('\n').at(-1)!;
        assert.match(id,/^[a-f0-9]{12}$/);
        execFileSync('docker',['rm','-f',id]);
        const item={type:'function_call',name:'exec_command',call_id:randomUUID(),
          arguments:JSON.stringify({cmd:`touch ${root}/fallback`})};
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.end('event: response.output_item.done\ndata: '+JSON.stringify({type:'response.output_item.done',item})+'\n\n');
        return;
      }
      if(mode==='stop'){cancel.abort();return res.end();}
    }
    const select=result && mode==='export' && !exported;
    if(select){
      exported=true;
      revisionVerified=String(result.output).includes('revision-verified');
    }
    const item=mode==='view' && !result
      ? {type:'function_call',name:'view_image',call_id:pending=randomUUID(),
        arguments:JSON.stringify({path:'/work/detail.png'})}
      : obsolete?{type:'function_call',name:'isolated_compute',call_id:pending=randomUUID(),
      arguments:JSON.stringify({code:JSON.stringify({command:'touch /work/obsolete'})})}:select?{type:'function_call',name:'export_files',call_id:pending=randomUUID(),
      arguments:JSON.stringify({files:[{path:'/work/edited.xlsx',name:'edited.xlsx',mime:'application/octet-stream'}]})}:result?{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'OK'}]}:
      {type:'function_call',name:'exec_command',call_id:pending=randomUUID(),arguments:JSON.stringify({
        cmd:`set -e; test -f /.dockerenv; test ! -e ${root}/.codex/auth.json; test ! -e /var/run/docker.sock; test ! -e "$HOME/.codex/auth.json"; test ! -e /run/docker.sock; test ! -w /work/materials; hostname >> /work/result; ${extra} echo PASS`
      })};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    for(const event of [{type:'response.created',response:{id:'resp_1'}},{type:'response.output_item.done',item},
      {type:'response.completed',response:{id:'resp_1',output:[item]}}])
      res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
    res.end();
  });
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
  const port=(server.address() as {port:number}).port;
  // Seed the actual app-server with the old tools on first start only.
  const legacy=['isolated_compute','isolated_workspace','dialogue_materials'];
  const tools=legacy.map(name=>({type:'function',name,description:'Legacy operation',
    inputSchema:{type:'object',properties:{code:{type:'string'}},additionalProperties:false}}));
  const command=join(root,'wrapper');
  writeFileSync(command,`#!/bin/bash
if [[ -f "${root}/oldest" ]]; then
  exec < <(sed -u 's/"dynamicTools":\\[.*\\]}/"dynamicTools":[${JSON.stringify(tools[0])}]}/')
elif [[ -f "${root}/seed" ]]; then
  exec < <(sed -u 's/"dynamicTools":\\[/"dynamicTools":[${JSON.stringify(tools).slice(1,-1)},/')
fi
exec "${binary}" "$@" -c 'model_provider="fixture"' -c 'model_providers.fixture={name="Fixture",base_url="http://127.0.0.1:${port}/v1",wire_api="responses"}'
`,{mode:0o700});
  const engine=new CodexEngine({runtimeDir:root,codexCommand:command,execBinary:binary});
  try {
    const request={userId:1,model:'gpt-5.5',effort:'medium',text:'test',onThread:()=>{},
      workspace:()=>({work,originals}),signal:new AbortController().signal};
    const start=performance.now();
    writeFileSync(join(root,'seed'),'');
    const first=await engine.run({...request,text:'OLD_MARKER '+ 'long history '.repeat(5500)});
    rmSync(join(root,'seed'));
    const cold=performance.now()-start;
    assert.match(output,/PASS/);
    output='';pending='';
    const resume=()=>engine.run({...request,threadId:first.threadId});
    mode='obsolete';
    const again=performance.now();
    await resume();
    assert.match(denied,/retired/);
    assert.ok(!existsSync(join(work,'obsolete')));
    for(const name of [...legacy,'export_files','exec_command'])assert.ok(schemas.includes(name),name);
    assert.ok(history.includes('OLD_MARKER'));
    console.log('Cold and resumed (ms)',Math.round(cold),Math.round(performance.now()-again));
    assert.match(output,/PASS/);
    // Resume a pre-upload thread. Only the provider is simulated.
    pending=''; output='';
    const script=readFileSync('tests/fixtures/originals.py','utf8');
    const files=['pdf','zip','xlsx','txt','jpg'].map(ext=>({id:randomUUID(),name:'sample.'+ext,
      mime:ext==='jpg'?'image/jpeg':'application/octet-stream',size:0}));
    const paths=files.map(file=>file.id+file.name.slice(6));
    const security=JSON.parse(execFileSync('docker',['info','--format','{{json .SecurityOptions}}'],{encoding:'utf8'}));
    const owner=security.includes('name=rootless')?'0:0':process.getuid!()+':'+process.getgid!();
    execFileSync('docker',['run','--rm','--pull=never','--network','none','--read-only','--cap-drop=ALL',
      '--user',owner,'--mount','type=bind,src='+originals+',dst=/work',
      '--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=64m',process.env.VERFIX_FILES_IMAGE??'verfix-files:1',
      'python','-I','-c',script,'create',...paths]);
    const bytes=paths.map(path=>readFileSync(join(originals,path)));
    files.forEach((file,i)=>{file.size=bytes[i]!.length;});
    extra=`python -I - check ${paths.map(p=>'/work/materials/'+p).join(' ')} <<'END_SCRIPT'
${script}
END_SCRIPT
`;
    await engine.run({...request,threadId:first.threadId,files,
      attachments:files.map(file=>({name:file.name,text:'',images:[],originalFileId:file.id,photo:file.mime==='image/jpeg'})),
      readFile:id=>{assert.equal(id,files[4]!.id);return bytes[4]!;}});
    assert.match(output,/PASS/,String(output));
    assert.ok(existsSync(join(work,'edited.xlsx')) && existsSync(join(work,'detail.png')));
    for(const [i,path] of paths.entries())assert.deepEqual(readFileSync(join(originals,path)),bytes[i]);
    extra='';
    pending='';mode='view';
    await resume();
    assert.ok(schemas.includes('view_image'));
    assert.match(JSON.stringify(output),/data:image\/png;base64,/);
    mode='normal';
    const names=readFileSync(join(work,'result'),'utf8').trim().split('\n');
    assert.equal(names.length,3);
    assert.equal(names[0],names[1]);
    const cid=names[0]!;
    assert.match(cid,/^[a-f0-9]{12}$/);
    const top=execFileSync('docker',['top',cid,'-eo','pid,comm'],{encoding:'utf8'});
    assert.deepEqual(top.trim().split('\n').slice(1).map(row=>row.trim().split(/\s+/)[1]),['docker-init','codex']);
    pending=''; output='';
    const doc={id:randomUUID(),name:'detail.txt',size:6,mime:'text/plain'};
    const filename=doc.id+'.txt';
    extra=`test "$(cat /work/materials/${filename})" = detail;`;
    let ack:Promise<string>|undefined;
    await engine.run({...request,threadId:first.threadId,onTurn:steer=>{
      writeFileSync(join(originals,filename),'detail');
      ack=steer({text:'STEER_MARKER',files:[doc],attachments:[
        {name:doc.name,originalFileId:doc.id,text:'',images:[]},
      ]});
    }});
    assert.equal(await ack,'accepted');
    assert.match(output,/PASS/);
    assert.ok(history.includes('STEER_MARKER') && history.includes(filename));
    assert.equal(readFileSync(join(work,'result'),'utf8').trim().split('\n').at(-1),cid);
    if(process.env.VERFIX_TEST_PUBLIC==='1'){
      pending='';output='';
      extra=`python -I -c 'import socket
s=socket.create_connection(("127.0.0.1",1080),5)
s.sendall(bytes([5,1,0,5,1,0,3,10])+b"github.com"+bytes([0,22]))
f=s.makefile("rb")
assert f.read(12)==bytes([5,0,5,0,0,1,0,0,0,0,0,0])
assert f.readline().startswith(b"SSH-")';`;
      await resume();
      assert.match(output,/PASS/);
    }
    else {
      pending='';output='';extra='test ! -S /run/verfix/public.sock;';
      await resume();
      assert.match(output,/PASS/);
    }
    if(process.env.VERFIX_MEASURE_IDLE){
      const full=execFileSync('docker',['inspect','-f','{{.Id}}',cid],{encoding:'utf8'}).trim();
      const group='/sys/fs/cgroup/system.slice/docker-'+full+'.scope';
      const cpu=()=>Number(readFileSync(join(group,'cpu.stat'),'utf8').split(/\s+/)[1]);
      const before=cpu();
      await delay(5000);
      console.log('Idle 5s, bytes and CPU us',readFileSync(join(group,'memory.current'),'utf8').trim(),cpu()-before);
    }
    pending='';extra=`python -I - <<'PYTHON'
from openpyxl import load_workbook
import matplotlib.pyplot as plt
n = int(load_workbook('/work/materials/${paths[2]}').active['B2'].value[1:3]) + 2
assert n == 42
book = load_workbook('edited.xlsx')
assert book.active['A1'].value == 'edited'
book.active['A2'] = n
book.save('edited.xlsx')
sheet = load_workbook('edited.xlsx').active
assert sheet['A2'].value == 42 and sheet['B2'].value == '=40+2'
plt.plot([0, n])
plt.savefig('chart.png')
print('revision-verified')
PYTHON
`;mode='export';
    const selected:string[]=[];
    const answer=await engine.run({...request,threadId:first.threadId,files,onFile:async file=>{
      assert.deepEqual(Buffer.from(file.bytes),readFileSync(join(work,'edited.xlsx')));
      selected.push(file.name);
      return {id:'selected',name:file.name,mime:file.mime,size:file.bytes.length};
    }});
    assert.ok(history.includes('OLD_MARKER'));
    assert.ok(history.includes('PASS'));
    assert.ok(revisionVerified);
    assert.ok(readFileSync(join(work,'chart.png')).length>1000);
    assert.deepEqual(selected,['edited.xlsx']);
    assert.deepEqual(answer.fileIds,['selected']);
    assert.deepEqual(readFileSync(join(originals,paths[2]!)),bytes[2]);
    pending='';extra='';mode='drop';
    await assert.rejects(resume());
    assert.ok(!running(cid));
    assert.ok(!existsSync(join(root,'fallback')));
    pending='';mode='stop';
    await assert.rejects(engine.run({...request,signal:cancel.signal}));
    assert.ok(cancel.signal.aborted);
    const last=readFileSync(join(work,'result'),'utf8').trim().split('\n').at(-1)!;
    assert.ok(!running(last));
    await engine.deleteThread(first.threadId);

    // Reproduce a checkpoint created before export_files was registered.
    pending='';mode='normal';
    writeFileSync(join(root,'oldest'),'');
    const oldest=await engine.run(request);
    rmSync(join(root,'oldest'));
    const path=join(root,'codex','dialogs',oldest.threadId,'state.json');
    const state=JSON.parse(readFileSync(path,'utf8'));
    delete state.hasExportTool;
    writeFileSync(path,JSON.stringify(state));
    pending='';mode='manifest';
    const sent:string[]=[];
    const legacyAnswer=await engine.run({...request,threadId:oldest.threadId,onFile:async file=>{
      sent.push(Buffer.from(file.bytes).toString());
      return {id:file.name,name:file.name,mime:file.mime,size:file.bytes.length};
    }});
    assert.ok(schemas.includes('isolated_compute') && !schemas.includes('export_files'));
    assert.equal(legacyAnswer.threadId,oldest.threadId);
    assert.deepEqual(sent,['chosen\n']);
    assert.deepEqual(legacyAnswer.fileIds,['chosen.txt']);
    await engine.deleteThread(oldest.threadId);
  } finally {
    await engine.close();
    server.close();
    process.env.HOME=old;
    rmSync(root,{recursive:true,force:true});
  }
});
