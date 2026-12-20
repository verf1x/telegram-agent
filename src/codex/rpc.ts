import { getHeapStatistics } from 'node:v8';
import { PhotoInputError } from '../contracts.ts';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

// Leave room for fragments, joined UTF-16 strings, parsed JSON, base64 and other turns.
export function frameBudget():number {
  const heap=getHeapStatistics();
  return Math.floor(Math.min(process.availableMemory(),heap.heap_size_limit-heap.used_heap_size)/16);
}

type Frame = {id?:number|string;method?:string;params?:any;result?:any;error?:unknown};
// Never expose provider diagnostics, which may contain URLs or private input.
export function rejectedPhoto(error:unknown):PhotoInputError|undefined {
  const message=(error as {message?:unknown} | null)?.message;
  if(typeof message==='string' && /(?:invalid|unsupported|failed to (?:process|decode)|cannot (?:process|decode))[_ ](?:input[_ ])?image|image.{0,60}(?:too large|invalid|unsupported|not supported|cannot be decoded)/i.test(message))
    return new PhotoInputError();
}

/** A bounded, newline-framed app-server connection. Error details never cross this boundary. */
export class Rpc {
  private child:ChildProcessWithoutNullStreams;
  private pending=new Map<number,{resolve:(x:any)=>void;reject:(e:Error)=>void;timer:NodeJS.Timeout;imageInput:boolean}>();
  private next=1;
  private stopped=false;
  onFrame:(frame:Frame)=>void=()=>{};
  onClose:()=>void=()=>{};
  constructor(command:string,cwd:string,env:NodeJS.ProcessEnv) {
    this.child=spawn(command,['app-server','--listen','stdio://','--strict-config'],{cwd,env,stdio:'pipe'});
    // A summary can contain native artwork plus echoed user inputs and tool results.
    // Accumulate fragments once; repeatedly scanning a growing base64 frame is quadratic.
    let frameLimit=0;
    let fragments:string[]=[],frameBytes=0;
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data',(chunk:string)=>{
      let offset=0;
      while(offset<chunk.length){
        const newline=chunk.indexOf('\n',offset),end=newline<0?chunk.length:newline;
        if(!frameBytes)frameLimit=frameBudget();
        const fragment=chunk.slice(offset,end);frameBytes+=Buffer.byteLength(fragment);
        if(frameBytes>frameLimit){this.stop();return;}
        fragments.push(fragment);
        if(newline<0)return;
        const line=fragments.join('');fragments=[];frameBytes=0;offset=newline+1;
        if(!line.trim())continue;
        try{
          const frame=JSON.parse(line) as Frame;
          if(frame.method){this.onFrame(frame);continue;}
          if(typeof frame.id!=='number')continue;
          const wait=this.pending.get(frame.id);if(!wait)continue;
          this.pending.delete(frame.id);clearTimeout(wait.timer);
          if(frame.error) {
            const photoError=wait.imageInput ? rejectedPhoto(frame.error) : undefined;
            wait.reject(photoError??new Error('Codex request failed'));
          }else wait.resolve(frame.result);
        }catch{this.stop();return;}
      }
    });
    // Drain and discard: diagnostics can include credentials, prompts or local paths.
    this.child.stderr.on('data',()=>{});
    this.child.on('error',()=>this.stop());
    this.child.on('exit',()=>this.stop());
    this.child.stdin.on('error',()=>this.stop());
  }
  async initialize(){await this.request('initialize',{clientInfo:{name:'verfix_telegram_agent',version:'0.1.0'},capabilities:{experimentalApi:true,requestAttestation:false}});this.send({method:'initialized'});}
  send(frame:Frame){
    if(this.stopped)throw new Error('Codex unavailable');
    const serialized=JSON.stringify(frame)+'\n';
    if(Buffer.byteLength(serialized)>frameBudget())throw new Error('Codex payload too large');
    this.child.stdin.write(serialized);
  }
  request(method:string,params:any,timeout=30000):Promise<any>{
    if(this.stopped)return Promise.reject(new Error('Codex unavailable'));
    const id=this.next++;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('Codex deadline exceeded'));this.stop();},timeout);
      const imageInput=method==='turn/start' && Array.isArray(params.input) && params.input.some((item:any)=>item.type==='image');
      this.pending.set(id,{resolve,reject,timer,imageInput});
      try{this.send({id,method,params});}
      catch{clearTimeout(timer);this.pending.delete(id);reject(new Error('Codex request failed'));}
    });
  }
  get alive(){return !this.stopped;}
  stop(){
    if(this.stopped)return;this.stopped=true;this.child.kill('SIGKILL');
    for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('Codex unavailable'));}
    this.pending.clear();this.onClose();
  }
}
