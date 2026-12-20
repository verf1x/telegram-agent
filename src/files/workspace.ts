import {frameBudget} from '../resources.ts';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {GeneratedFile,ModelRequest} from '../contracts.ts';
import {RESPONSE_FILE_LIMITS,ResponseFileError} from '../contracts.ts';
import {startEgress,startPublicTcp} from './egress.ts';

const unavailable='Изолированная среда документов недоступна. Попросите владельца проверить Docker и образ verfix-files:1.';
const exporter=String.raw`
import os,stat,sys
parts=sys.argv[1].split('/')
if parts[:2]!=['','work'] or len(parts)<3 or any(p in ('','.','..') for p in parts[2:]): raise RuntimeError('Path denied')
fd=os.open('/work',os.O_RDONLY|os.O_DIRECTORY)
try:
 for part in parts[2:-1]:
  next_fd=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd);os.close(fd);fd=next_fd
 try:
  file=os.open(parts[-1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
 except FileNotFoundError:
  if sys.argv[2:]==['selection']: sys.exit(3)
  raise
 try:
  info=os.fstat(file)
  if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1: raise RuntimeError('File denied')
  if sys.argv[2:]==['selection']: os.unlink(parts[-1],dir_fd=fd)
  size=0
  while True:
   data=os.read(file,65536)
   if not data: break
   size+=len(data)
   if size>info.st_size: raise RuntimeError('File changed')
   sys.stdout.buffer.write(data)
  if size!=info.st_size or os.fstat(file).st_mtime_ns!=info.st_mtime_ns: raise RuntimeError('File changed')
 finally: os.close(file)
finally: os.close(fd)
`;

/** Host arguments and mounts are application-owned; commands run only in Docker. */
export class IsolatedWorkspace {
  private readonly name='verfix-files-'+randomUUID();
  private socketDirectory?:string;
  private listeners:Array<()=>Promise<void>>=[];
  private opening:Promise<void>|undefined;
  listen(){
    if(this.closed)throw new Error('Workspace closed');
    return this.opening=this.openListeners();
  }
  private async openListeners(){
    const dir=this.socketDirectory!;
    this.listeners.push(await startEgress(join(dir,'egress.sock')));
    if(this.native && process.env.VERFIX_TEST_PUBLIC==='1')this.listeners.push(await startPublicTcp(join(dir,'public.sock')));
  }
  async disconnect(){
    await this.opening?.catch(()=>{});
    await Promise.all(this.listeners.splice(0).map(close=>close()));
  }
  private ready?:Promise<void>;
  private closed=false;
  private readonly mounts:ModelRequest['workspace'];
  private native:{binary:string;label:string}|undefined;
  private baseline='';
  get container(){return this.name;}
  constructor(mounts?:ModelRequest['workspace'],native?:{binary:string;label:string}) {
    this.native=native;
    this.mounts=mounts;
  }
  private async docker(args:string[],signal:AbortSignal|undefined,maxBytes=131072,input?:Uint8Array):Promise<{code:number;bytes:Buffer}> {
    if(signal?.aborted)throw new Error('Cancelled');
    return new Promise((accept,reject)=>{
      const child=spawn('docker',args,{env:{PATH:process.env.PATH??'/usr/bin:/bin',LANG:'C.UTF-8'},stdio:['pipe','pipe','pipe']});
      const chunks:Buffer[]=[];let size=0,overflow=false,timedOut=false;
      const stop=()=>child.kill('SIGKILL');
      const timer=setTimeout(()=>{timedOut=true;stop();},130000);signal?.addEventListener('abort',stop,{once:true});
      child.stdin.on('error',()=>{});child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>maxBytes){overflow=true;stop();}else chunks.push(chunk);});
      child.stderr.on('data',()=>{});
      child.on('error',()=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);reject(new ResponseFileError(unavailable));});
      child.on('close',code=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);if(signal?.aborted)reject(new Error('Cancelled'));else if(timedOut)reject(new ResponseFileError('Время выполнения инструмента истекло. Готовые файлы сохранены.'));else if(overflow)reject(new ResponseFileError('Превышен размер вывода команды.'));else accept({code:code??1,bytes:Buffer.concat(chunks)});});
      child.stdin.end(input);
      if(signal?.aborted)stop();
    });
  }
  private async start(signal:AbortSignal) {
    if(this.closed)throw new Error('Workspace closed');
    const directories = this.mounts?.();
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (directories && (!uid || !gid || /[,"\n]/.test(directories.work + directories.originals)))
      throw new ResponseFileError(unavailable);
    let user = uid+':'+gid;
    if (directories) {
      // Rootless Docker maps namespace 0 to the unprivileged daemon owner.
      const info = await this.docker(['info','--format','{{json .SecurityOptions}}'],signal);
      if (info.code) throw new ResponseFileError(unavailable);
      const options: unknown = JSON.parse(info.bytes.toString());
      if (!Array.isArray(options)) throw new ResponseFileError(unavailable);
      if (options.includes('name=rootless')) user='0:0';
    }
    const storage = directories ? [
      '--user', user,
      '--mount', `type=bind,src=${directories.work},dst=/work`,
      '--mount', `type=bind,src=${directories.originals},dst=/work/materials,readonly`,
    ] : ['--user','65534:65534','--tmpfs','/work:rw,nosuid,nodev,size=640m,mode=1777'];
    // AF_UNIX paths are limited to 107 bytes, independent of runtime path.
    // Only the socket lives here; document bytes stay under the dialogue root.
    this.socketDirectory=await mkdtemp(join(tmpdir(),'vfx-'));
    await this.listen();
    const socket=join(this.socketDirectory,'egress.sock');
    const native=this.native;
    const extra=native?['--init','--label',native.label,'--mount',`type=bind,src=${native.binary},dst=/codex,readonly`,'--entrypoint','/codex']:[];
    const command=native?['exec-server','--listen','ws://127.0.0.1:8888']:[];
    const result=await this.docker(['run','--detach','--pull=never','--name',this.name,'--label','verfix.workspace=true','--rm','--network','none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',...storage,'--memory=1g','--memory-swap=1g','--cpus=1','--pids-limit=128','--ulimit','nofile=256:256','--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=128m,mode=1777','--mount',native?`type=bind,src=${this.socketDirectory},dst=/run/verfix,readonly`:`type=bind,src=${socket},dst=/run/egress.sock,readonly`,...extra,process.env.VERFIX_FILES_IMAGE??'verfix-files:1',...command],undefined);
    if(result.code)throw new ResponseFileError(unavailable);
  }
  private async ensure(signal:AbortSignal){this.ready??=this.start(signal);await this.ready;if(this.closed||signal.aborted)throw new Error('Workspace closed');}
  private async processes(){
    const result=await this.docker(['top',this.name,'-eo','pid,ppid,comm'],undefined);
    if(result.code)return '';
    const rows=result.bytes.toString().trim().split('\n').slice(1);
    if(rows.length!==2 || !rows[0]?.endsWith(' docker-init') || !rows[1]?.endsWith(' codex'))return '';
    return rows.join('\n');
  }
  async open(signal:AbortSignal){
    await this.ensure(signal);
    this.baseline=await this.processes();
    if(!this.baseline)throw new ResponseFileError(unavailable);
  }
  async clean(){
    if(this.closed || !this.baseline)return false;
    try {
      if(await this.processes()!==this.baseline)return false;
      const residue=await this.docker(['exec',this.name,'/usr/bin/find','/tmp','/dev/shm','-mindepth','1','-print','-quit'],undefined);
      return residue.code===0 && residue.bytes.length===0;
    } catch {return false;}
  }
  async run(command:string,signal:AbortSignal):Promise<{code:number;output:string}> {
    if(typeof command!=='string'||Buffer.byteLength(command)>65536)throw new ResponseFileError('Команда слишком большая.');
    await this.ensure(signal);
    const result=await this.docker(['exec','-i',this.name,'timeout','--signal=KILL','120','/bin/bash','-c','exec 2>&1\n'+command+'\n'],signal,131072);
    return {code:result.code,output:result.bytes.toString('utf8')};
  }
  // A pre-export thread can name its selection once. Never open a workspace path on the host.
  async readSelection(path:string,signal:AbortSignal):Promise<unknown>{
    if(!/^\/work\/\.export-[a-f0-9-]{36}\.json$/.test(path))throw new Error('Invalid selection');
    await this.ensure(signal);
    const result=await this.docker(['exec',this.name,'/usr/local/bin/python','-I','-c',exporter,path,'selection'],signal,frameBudget());
    if(result.code===3)return undefined;
    if(result.code!==0)throw new ResponseFileError('Не удалось прочитать список файлов для отправки.');
    return JSON.parse(result.bytes.toString('utf8'));
  }
  async *exportStream(path:string,signal:AbortSignal):AsyncGenerator<Buffer> {
    if(typeof path!=='string'||path.length>4096||!path.startsWith('/work/')||path.split('/').some(part=>part==='.'||part==='..'))throw new ResponseFileError('Выдавать можно только файлы из /work текущего задания.');
    await this.ensure(signal);
    const child=spawn('docker',['exec',this.name,'/usr/local/bin/python','-I','-c',exporter,path],{
      env:{PATH:process.env.PATH??'/usr/bin:/bin',LANG:'C.UTF-8'},stdio:['ignore','pipe','ignore'],signal,
    });
    const completed=new Promise<boolean>(resolve=>{
      child.once('error',()=>resolve(false));
      child.once('close',code=>resolve(code===0));
    });
    const stalled=setTimeout(()=>child.kill('SIGKILL'),130_000);
    try {
      for await(const chunk of child.stdout){
        stalled.refresh();
        yield chunk;
      }
      signal.throwIfAborted();
      if (!await completed) throw new ResponseFileError('Не удалось получить файл. Проверьте путь, ссылки и завершение записи.');
    } finally {
      clearTimeout(stalled);
      if(child.exitCode===null) child.kill('SIGKILL');
    }
  }
  async export(path:string,name:string,mime:string,signal:AbortSignal):Promise<GeneratedFile> {
    const chunks:Buffer[]=[];
    let size=0;
    for await(const chunk of this.exportStream(path,signal)) {
      size+=chunk.length;
      if(size>RESPONSE_FILE_LIMITS.fileBytes) throw new ResponseFileError('Файл превышает 50 МБ.');
      chunks.push(chunk);
    }
    return {bytes:Buffer.concat(chunks,size),name,mime};
  }
  async close():Promise<void> {
    this.closed=true;
    await this.ready?.catch(()=>{});
    if(!this.socketDirectory)return;
    await this.disconnect();
    try {
      const removed=await this.docker(['rm','--force',this.name],undefined);
      if(removed.code){
        const left=await this.docker(['ps','-aq','--filter','name=^/'+this.name+'$'],undefined);
        if(left.code || left.bytes.length)throw new ResponseFileError(unavailable);
      }
    } finally {await rm(this.socketDirectory,{recursive:true,force:true});}
  }
}
