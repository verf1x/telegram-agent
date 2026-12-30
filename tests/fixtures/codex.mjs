#!/usr/bin/env node
import readline from 'node:readline';
import {crc32} from 'node:zlib';
import {existsSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
const memory=process.env.CODEX_HOME+'/fake-memory';
const authPath=process.env.CODEX_HOME+'/auth.json';
const currentAuth=existsSync(authPath)&&JSON.parse(readFileSync(authPath,'utf8')).tokens.access_token==='fresh';
const catalogError=process.env.CODEX_HOME+'/fake-catalog-error';
let steerTurn='turn-1';
let toolTurn,threadParams,threadMethod,fileScenario,modelInstructions;
const instructions=process.env.CODEX_HOME+'/fake-instructions';
const stoppedMemory=process.env.CODEX_HOME+'/fake-stopped-memory';
const legacyHistory=process.env.CODEX_HOME+'/fake-legacy-history';
const send=x=>process.stdout.write(JSON.stringify(x)+'\n');
const chunk=(kind,data)=>{const bytes=Buffer.alloc(data.length+12);bytes.writeUInt32BE(data.length);bytes.write(kind,4);data.copy(bytes,8);bytes.writeUInt32BE(crc32(bytes.subarray(4,-4)),bytes.length-4);return bytes;};
const paddedPng=size=>{const png=readFileSync(new URL('./attachments/tiny.png',import.meta.url));return Buffer.concat([png.subarray(0,-12),chunk('vpAg',Buffer.alloc(size-png.length-12)),png.subarray(-12)]);};
const dimensions=(width,height)=>{const png=readFileSync(new URL('./attachments/tiny.png',import.meta.url));png.writeUInt32BE(width,16);png.writeUInt32BE(height,20);png.writeUInt32BE(crc32(png.subarray(12,29)),29);return png;};
readline.createInterface({input:process.stdin}).on('line',line=>{
 const x=JSON.parse(line);
 if(fileScenario&&x.id===999&&(x.result||x.error)){
  send({method:'turn/completed',params:{threadId:toolTurn,turn:{id:'turn-1',status:fileScenario==='partial'?'failed':'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:'Created CSV'}]}}});return;
 }
 if(x.id===undefined)return;
 if(x.method==='initialize')send({id:x.id,result:{}});
 else if(x.method==='model/list'&&existsSync(catalogError)){
  unlinkSync(catalogError);send({id:x.id,error:{code:-32603,message:'PRIVATE'}});
 }
 else if(x.method==='model/list')send({id:x.id,result:{data:[
  ...(currentAuth?[{model:'gpt-6.3-astra',displayName:'Astra',supportedReasoningEfforts:[{reasoningEffort:'medium'}],defaultReasoningEffort:'medium',inputModalities:['text']}]:[]),
  {model:'gpt-6.2-sol',displayName:'GPT-6.2-Sol',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'}],defaultReasoningEffort:'low',inputModalities:['text','image']},{model:'gpt-6.1-sol',displayName:'Sol',supportedReasoningEfforts:[{reasoningEffort:'medium'}],defaultReasoningEffort:'low',inputModalities:['text','image']},{model:'text-only',displayName:'Text Only',supportedReasoningEfforts:[{reasoningEffort:'medium'}],defaultReasoningEffort:'medium',inputModalities:['text']}],nextCursor:null}});
 else if(x.method==='account/read')send({id:x.id,result:{account:{type:'chatgpt'}}});
 else if(x.method==='thread/start'||x.method==='thread/resume'){
  const reject=process.env.CODEX_HOME+'/reject-resume';
  if(x.method==='thread/resume' && existsSync(reject)){
    unlinkSync(reject);send({id:x.id,error:{code:-32603,message:'PRIVATE'}});return;
  }
  threadParams=x.params;threadMethod=x.method;
  // Native resume retains the original model-visible instructions even when
  // developerInstructions is supplied again in the resume request.
  if(x.method==='thread/start')writeFileSync(instructions,x.params.developerInstructions);
  modelInstructions=readFileSync(instructions,'utf8');
  send({id:x.id,result:{model:x.params.model,thread:{id:x.params.threadId??'native-thread'}}});
 }
 else if(x.method==='thread/inject_items'){
  const item=x.params.items.at(-1);
  modelInstructions=item.content.map(c=>c.text).join('\n');writeFileSync(instructions,modelInstructions);
  send({id:x.id,result:{}});
 }
 else if(x.method==='turn/interrupt'){
  send({id:x.id,result:{}});
  send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:x.params.turnId,status:'interrupted',items:[]}}});
 }
 else if(x.method==='thread/revert' || x.method==='thread/fork'){
  if((x.method==='thread/revert' && (existsSync(legacyHistory) || x.params.beforeTurnId!=='turn-stop')) ||
     (x.method==='thread/fork' && x.params.lastTurnId!=='turn-1')) {
   send({id:x.id,error:{code:-32602,message:'Unavailable history operation'}});return;
  }
  writeFileSync(memory,readFileSync(stoppedMemory));
  send({id:x.id,result:{thread:{id:x.method==='thread/fork'?'native-fork':x.params.threadId}}});
 }
 else if(x.method==='thread/turns/list')send({id:x.id,result:{data:[{id:'turn-1'}]}});
 else if(x.method==='turn/steer'){
  const mode=x.params.input[0].text;
  if(mode==='restart'||mode==='stop'){
   send({method:'item/started',params:{threadId:'native-thread',turnId:'turn-1',item:{type:'webSearch',id:'steering'}}});
   return;
  }
  if(mode==='ended')send({id:x.id,error:{code:-32602,message:'No active turn: PRIVATE'}});
  else send({id:x.id,result:{turnId:mode==='mismatch'?'other':steerTurn}});
  send({method:'turn/completed',params:{threadId:'native-thread',turn:{id:steerTurn,status:'completed',items:[
    {id:'a',type:'agentMessage',phase:'final_answer',text:JSON.stringify(x.params)}
  ]}}});
 }
 else if(x.method==='turn/start'){
  if(x.params.input[0].text==='reject-start'){
   send({id:x.id,error:{code:-32603,message:'PRIVATE'}});return;
  }
  const text=x.params.input[0].text;
  if(text==='next-steer'){
   steerTurn='turn-2';
   send({id:x.id,result:{turn:{id:steerTurn}}});
   return;
  }
  if(text==='stream:stop' || text==='stream:stop-legacy'){
   writeFileSync(stoppedMemory,readFileSync(memory));
   writeFileSync(memory,'interrupted output');
   if(text.endsWith('legacy'))writeFileSync(legacyHistory,'1');
   send({id:x.id,result:{turn:{id:'turn-stop'}}});
   send({method:'item/started',params:{threadId:x.params.threadId,turnId:'turn-stop',item:{id:'unfinished',type:'agentMessage',phase:'final_answer',text:''}}});
   send({method:'item/agentMessage/delta',params:{threadId:x.params.threadId,turnId:'turn-stop',itemId:'unfinished',delta:'Starting to answer'}});
   return;
  }
  send({id:x.id,result:{turn:{id:'turn-1'}}});
  if(text==='inspect-steer')return;
  if(text==='silent'){
   setInterval(()=>send({method:'item/started',params:{threadId:'unrelated',turnId:'other',item:{type:'webSearch',id:'s'}}}),100);
   return;
  }
  if(text==='long-turn'){
   const threadId=x.params.threadId;
   for(let i=1;i<=6;i++)setTimeout(()=>send({method:'item/started',params:{threadId,turnId:'turn-1',item:{type:'webSearch',id:String(i)}}}),100*i);
   setTimeout(()=>send({method:'turn/completed',params:{threadId,turn:{id:'turn-1',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:'done'}]}}}),750);
   return;
  }
  if(text==='reject-photo'){
   send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:'failed',error:{codexErrorInfo:'badRequest',message:'Invalid image: SECRET'}}}});
   return;
  }
  if(threadParams.ephemeral){
   const data=JSON.parse(text);
   const summary=JSON.stringify({data,dynamicTools:threadParams.dynamicTools,permissions:threadParams.permissions});
   send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:summary}]}}});return;
  }
  if(text==='search'){
    const threadId=x.params.threadId;
    const params={threadId,turnId:'turn-1',item:{type:'webSearch',id:'s'}};
    send({method:'item/started',params});
    send({method:'item/completed',params});
    const text=['[Data](https://example.org)','','| x |','|---|','| $x^2$ |','','```js','x*x','```'].join('\n');
    send({method:'turn/completed',params:{threadId,turn:{id:'turn-1',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text}]}}});return;
  }
  if(text==='stream:complete'){
   const event=(method,details)=>send({method,params:{threadId:x.params.threadId,turnId:'turn-1',...details}});
   event('item/started',{item:{id:'comment',type:'agentMessage',phase:'commentary',text:''}});
   event('item/agentMessage/delta',{itemId:'comment',delta:'PRIVATE COMMENTARY'});
   event('item/reasoning/textDelta',{itemId:'reason',delta:'PRIVATE REASONING'});
   event('item/started',{item:{id:'a',type:'agentMessage',phase:'final_answer',text:''}});
   event('item/agentMessage/delta',{itemId:'a',turnId:'previous-turn',delta:'PRIVATE OLD TURN'});
   event('item/agentMessage/delta',{itemId:'a',threadId:'unrelated',delta:'PRIVATE OTHER TOPIC'});
   event('item/agentMessage/delta',{itemId:'a',delta:'Hello '});
   event('item/agentMessage/delta',{itemId:'a',delta:'world'});
   event('turn/completed',{turn:{id:'turn-1',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:'Hello world'}]}});return;
  }
  if(text==='model-not-found'){
   send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:'failed',items:[],error:{message:'PRIVATE',codexErrorInfo:'modelNotFound'}}}});return;
  }
  if(text==='context-window-exceeded'){
   send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:'failed',items:[],error:{codexErrorInfo:'contextWindowExceeded'}}}});return;
  }
  if(text==='context-window-pressure'){
   send({method:'thread/tokenUsage/updated',params:{threadId:x.params.threadId,turnId:'turn-1',tokenUsage:{modelContextWindow:50_000,last:{totalTokens:26_000}}}});
   send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:'Answered within model window'}]}}});return;
  }
  if(x.params.input.some(item=>item.type==='text'&&item.text==='inspect-input')){
   send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:JSON.stringify(x.params.input)}]}}});return;
  }
  if(x.params.input.some(item=>item.type==='text'&&item.text==='accept-large-input')){
   send({method:'item/completed',params:{threadId:x.params.threadId,turnId:'turn-1',item:{id:'u',type:'userMessage',content:x.params.input}}});
   send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:`native images: ${x.params.input.filter(item=>item.type==='image').length}; history tail: ${x.params.input.some(item=>item.text?.endsWith('HISTORY-END'))}`}]}}});return;
  }
  if(text.startsWith('files:')){
   fileScenario=text.slice(6);toolTurn=x.params.threadId;
   send({id:999,method:'item/tool/call',params:{threadId:toolTurn,turnId:'turn-1',callId:'export-1',tool:'export_files',arguments:{files:fileScenario==='stream'?Array.from({length:12},(_,i)=>({path:'/work/'+i+'.csv',name:i+'.csv',mime:'text/csv'})):[...(fileScenario==='missing-first'?[{path:'/work/missing.csv',name:'missing.csv',mime:'text/csv'}]:[]),{path:'/work/result.csv',name:'result.csv',mime:'text/csv'},...(fileScenario==='partial'?[{path:'/work/missing.csv',name:'missing.csv',mime:'text/csv'}]:[])]}}});return;
  }
  if(text.startsWith('native-image:')){
   const scenario=text.slice('native-image:'.length);
   const image=(id='image-1',file='tiny.png')=>({type:'imageGeneration',id,status:'completed',result:readFileSync(new URL('./attachments/'+file,import.meta.url)).toString('base64'),failure:null,savedPath:'/etc/passwd'});
   const event=(method,item,scope={})=>send({method,params:{threadId:x.params.threadId,turnId:'turn-1',item,...scope}});
   let items=[image(),{id:'a',type:'agentMessage',phase:'final_answer',text:'Created artwork'}];
   if(scenario==='edit-reference'){
    const expected='data:image/jpeg;base64,'+readFileSync(new URL('./attachments/question.jpg',import.meta.url)).toString('base64');
    if(!x.params.input.some(item=>item.type==='image' && item.url===expected))items=[items[1]];
   }
   if(scenario==='ordered'){
    const first=image('first'),second=image('second','transparent.png');
    event('item/started',{...first,status:'in_progress',result:''});event('item/started',{...second,status:'in_progress',result:''});
    event('item/completed',second);event('item/completed',second);event('item/completed',first);
    event('item/completed',image('foreign'),{threadId:'other-thread'});event('item/completed',image('old'),{turnId:'other-turn'});
    items=[first,second,items[1]];
   }
   if(scenario==='image-only')items=[image()];
   if(scenario==='wait'){event('item/started',{...image(),status:'in_progress',result:''});return;}
   if(scenario==='completed-then-wait'){event('item/completed',image());return;}
   if(scenario==='notification-only'){event('item/completed',image());items=[items[1]];}
   if(scenario==='wrong-turn-summary')send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'other-turn',status:'failed',items:[image('foreign')]}}});
   if(scenario==='oversized-frame'){process.stdout.write('x'.repeat(64*1024*1024+1));return;}
   if(scenario==='unavailable')items=[{id:'a',type:'agentMessage',phase:'final_answer',text:'Native image generation is unavailable for this model. Ordinary text is available.'}];
   if(scenario==='failed'||scenario==='mixed'||scenario==='failed-turn'){
    const failed={...image('failed'),status:'failed',result:'',failure:{type:'usageLimitExceeded',limitId:'SECRET-PROVIDER-DETAIL',resetsAt:null}};
    items=scenario==='mixed'?[image(),failed,items[1]]:[failed];
   }
   if(scenario==='failed-with-result')items=[{...image(),status:'failed'}];
   if(['mixed-missing-inline','mixed-malformed','mixed-unfinished'].includes(scenario)){
    const first=image('first'),second=image('second','transparent.png'),broken={...image('broken'),result:'SECRET'};
    if(scenario==='mixed-missing-inline'){delete broken.result;broken.fileId='remote-SECRET';}
    if(scenario==='mixed-unfinished')broken.status='in_progress';
    event('item/started',{...first,status:'in_progress',result:''});
    event('item/started',{...second,status:'in_progress',result:''});
    event('item/completed',second);event('item/completed',broken);event('item/completed',first);event('item/completed',second);
    event('item/completed',image('foreign'),{threadId:'other-thread'});
    items=[first,broken,second,items[1]];
   }
   if(scenario==='in-progress')items=[{...image(),status:'in_progress'}];
   if(scenario==='started-only'){event('item/started',{...image(),status:'in_progress',result:''});items=[items[1]];}
   if(scenario==='missing-inline'){const missing=image();delete missing.result;items=[{...missing,fileId:'remote-SECRET',savedPath:new URL('./attachments/tiny.png',import.meta.url).pathname}];}
   if(scenario==='missing-result')items=[{...image(),result:''}];
   if(scenario==='too-many')items=Array.from({length:5},(_,index)=>image('image-'+index));
   if(scenario==='four')items=Array.from({length:4},(_,index)=>image('image-'+index));
   const malformed={url:'https://example.invalid/SECRET',dataurl:'data:image/png;base64,'+image().result,whitespace:image().result+'\n',invalid:'a===',truncated:Buffer.from(image().result,'base64').subarray(0,-1).toString('base64'),trailer:Buffer.concat([Buffer.from(image().result,'base64'),Buffer.from('x')]).toString('base64'),signature:Buffer.alloc(78).toString('base64'),crc:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhH8AAAAASUVORK5CYII=',dimensions:dimensions(0x80000000,1).toString('base64'),pixels:dimensions(8192,8192).toString('base64'),zero:dimensions(0,1).toString('base64'),object:{result:image().result},noncanonical:paddedPng(100).toString('base64').slice(0,-3)+'h=='};
   if(scenario.startsWith('malformed-'))items=[{...image(),result:malformed[scenario.slice('malformed-'.length)]}];
   if(['max-budget','total-limit','image-limit'].includes(scenario)){
    const sizes=scenario==='max-budget'?[8000000,8000000,8000000]:scenario==='total-limit'?[8000000,8000000,8000001]:[12000001];
    items=sizes.map((size,index)=>({...image('large-'+index),result:paddedPng(size).toString('base64')}));
    if(scenario==='max-budget')items.unshift({id:'user-input',type:'userMessage',content:x.params.input});
   }
   if(scenario==='policy')items=[{id:'a',type:'agentMessage',phase:'final_answer',text:JSON.stringify({config:readFileSync(process.env.CODEX_HOME+'/config.toml','utf8'),threadParams,threadMethod,modelInstructions,turnParams:x.params})}];
   send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:['failed-turn','completed-failed-turn'].includes(scenario)?'failed':'completed',items}}});return;
  }
  if(text==='wait'){
   send({method:'item/started',params:{threadId:x.params.threadId,turnId:'turn-1',item:{id:'waiting',type:'agentMessage',phase:'final_answer',text:''}}});
   send({method:'item/agentMessage/delta',params:{threadId:x.params.threadId,turnId:'turn-1',itemId:'waiting',delta:'Starting'}});
   return;
  }
  if(text.startsWith('remember:')||text==='recall'){
   if(text==='remember:CATALOG_TRANSIENT')writeFileSync(catalogError,'1');
   if(text.startsWith('remember:'))writeFileSync(memory,text.slice(9));
   let answer='empty';try{answer=readFileSync(memory,'utf8');}catch{}
   send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:answer}]}}});return;
  }
  send({method:'item/completed',params:{threadId:x.params.threadId,turnId:'turn-1',item:{id:'r',type:'reasoning',text:'private'}}});
  send({method:'item/completed',params:{threadId:x.params.threadId,turnId:'turn-1',item:{id:'c',type:'agentMessage',phase:'commentary',text:'working'}}});
  send({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn-1',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:'42'}]}}});
 } else send({id:x.id,result:{}});
});
