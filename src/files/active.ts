import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {DialogueFile,ModelRequest} from '../contracts.ts';
import {IsolatedWorkspace} from './workspace.ts';

const docker=promisify(execFile);
type Entry={box:IsolatedWorkspace; user:number; expires?:number; failed?:boolean; work:string; originals:string};

/** One owner per thread. Only idle entries have a deadline. */
export class ActiveWorkspaces {
  private entries=new Map<string,Entry>();
  private timer:NodeJS.Timeout|undefined;
  private label:string;
  private binary:string;
  private idleMs:number;
  private stopped=false;
  private closing=new Map<string,Promise<void>>();
  constructor(root:string,binary:string,idleMs=30000){
    this.label='verfix.runtime='+createHash('sha256').update(root).digest('hex');
    this.binary=binary;
    this.idleMs=idleMs;
  }

  /** Called under the runtime lock before opening the material store. */
  async recover(){
    const options={env:{PATH:process.env.PATH},timeout:15000};
    const {stdout}=await docker('docker',['ps','-aq','--no-trunc','--filter','label='+this.label],options);
    for(const id of stdout.split('\n').filter(Boolean)){
      if(!/^[a-f0-9]{64}$/.test(id))throw new Error('Invalid container ID');
      await docker('docker',['rm','-f',id],options);
    }
  }

  async acquire(id:string,user:number,files:DialogueFile[],mounts:ModelRequest['workspace'],signal:AbortSignal){
    // A replacement thread may use the same persistent work directory.
    // Wait for uncertain removals before any new bind mount.
    await Promise.all([...this.entries].filter(([,e])=>e.failed).map(([key])=>this.drop(key)));
    await this.closing.get(id);
    if(this.stopped || signal.aborted)throw new Error('Workspace unavailable');
    if(process.availableMemory()<1024**3)await this.pressure();
    const previous=this.entries.get(id);
    if(previous && (previous.failed || previous.expires===undefined || previous.user!==user))throw new Error('Dialogue busy');
    const expires=previous?.expires;
    if(previous)delete previous.expires;
    try {
      const dirs=mounts?.();
      if(!dirs || signal.aborted)throw new Error('Missing workspace');
      if(previous){
        if(expires!>performance.now() && dirs.work===previous.work && dirs.originals===previous.originals &&
           await previous.box.clean()){
          await previous.box.listen();
          return previous.box;
        }
        await this.drop(id);
      }
      if(this.stopped || signal.aborted)throw new Error('Workspace unavailable');
      const box=new IsolatedWorkspace(files,()=>dirs,{binary:this.binary,label:this.label});
      this.entries.set(id,{box,user,...dirs});
      await box.open(signal);
      return box;
    } catch(error){await this.drop(id);throw error;}
  }

  async release(id:string,completed:boolean){
    const entry=this.entries.get(id);
    if(!entry)return this.closing.get(id);
    await entry.box.disconnect();
    if(process.availableMemory()<1024**3){
      await Promise.all([this.drop(id),this.pressure()]);
      return;
    }
    if(!completed || !await entry.box.clean())return this.drop(id);
    if(this.entries.get(id)!==entry)return this.closing.get(id);
    entry.expires=performance.now()+this.idleMs;
    this.schedule();
  }

  private schedule(){
    clearTimeout(this.timer);
    let next=Infinity;
    for(const {expires} of this.entries.values())if(expires!==undefined)next=Math.min(next,expires);
    if(this.stopped || !Number.isFinite(next))return;
    this.timer=setTimeout(()=>{
      for(const [id,{expires}] of this.entries)if(expires!==undefined && expires<=performance.now())
        void this.drop(id).catch(()=>console.error('Docker cleanup failed'));
      this.schedule();
    },Math.max(1,next-performance.now())).unref();
  }

  async drop(id:string){
    const entry=this.entries.get(id);
    if(!entry || this.closing.has(id))return this.closing.get(id);
    delete entry.expires;
    entry.failed=true;
    const pending=entry.box.close().then(()=>{
      this.entries.delete(id);
    },error=>{
      entry.expires=performance.now()+5000;
      this.schedule();
      throw error;
    }).finally(()=>this.closing.delete(id));
    this.closing.set(id,pending);
    await pending;
  }
  async pressure(){
    await Promise.all([...this.entries].filter(([,e])=>e.expires!==undefined).map(([id])=>this.drop(id)));
  }
  async restrict(allowed:readonly number[]){
    await Promise.all([...this.entries].filter(([,e])=>!allowed.includes(e.user)).map(([id])=>this.drop(id)));
  }
  async close(){
    this.stopped=true;
    clearTimeout(this.timer);
    await Promise.all([...this.entries.keys()].map(id=>this.drop(id)));
  }
}
