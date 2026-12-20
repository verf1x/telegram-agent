import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createServer,type Socket} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import type {Rpc} from './rpc.ts';

// The two listeners live only as long as this turn's WebSocket.
const relayScript=`
socat TCP-LISTEN:3128,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/run/verfix/egress.sock &
listeners=$!
if test -S /run/verfix/public.sock; then
  socat TCP-LISTEN:1080,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/run/verfix/public.sock &
  listeners="$listeners $!"
fi
trap 'kill $listeners; wait' EXIT
socat - TCP:127.0.0.1:8888
`;

export async function connectEnvironment(rpc:Rpc,container:string,signal:AbortSignal){
  const key=randomUUID();
  let active:Socket|undefined, child:ChildProcessWithoutNullStreams|undefined;
  let closed=false;
  const sockets=new Set<Socket>();
  const server=createServer(socket=>{
    sockets.add(socket);
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>{
      sockets.delete(socket);
      if(socket===active){
        child?.stdin.end();
        if(!closed)rpc.stop();
      }
    });
    socket.setTimeout(5000,()=>socket.destroy());
    let bytes=Buffer.alloc(0);
    function handshake(chunk:Buffer){
      bytes=Buffer.concat([bytes,chunk]);
      const end=bytes.indexOf('\r\n\r\n');
      if(end<0 && bytes.length<16384)return;
      const header=bytes.subarray(0,end).toString('latin1');
      if(active || closed || end<0 || end>16384 || !header.includes(key))return socket.destroy();
      active=socket;
      server.close();
      socket.off('data',handshake);
      socket.setTimeout(0);
      child=spawn('docker',['exec','-i',container,'/bin/sh','-c',relayScript],{env:{PATH:process.env.PATH}});
      child.stderr.resume();
      child.on('error',()=>socket.destroy());
      child.stdin.on('error',()=>socket.destroy());
      child.on('close',()=>socket.destroy());
      child.stdin.write(header.replaceAll(key,'remote')+'\r\n\r\n','latin1');
      child.stdin.write(bytes.subarray(end+4));
      socket.pipe(child.stdin);
      child.stdout.pipe(socket);
    }
    socket.on('data',handshake);
  });
  server.maxConnections=8;
  async function close(){
    closed=true;
    if(server.listening)server.close();
    for(const socket of sockets)socket.destroy();
    if(child && child.exitCode===null && !child.signalCode){
      const proc=child;
      await new Promise<void>(ok=>{
        const timer=setTimeout(()=>proc.kill('SIGKILL'),1500);
        proc.once('close',()=>{clearTimeout(timer);ok();});
        proc.stdin.end();
      });
    }
  }
  try {
    await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
    const addr=server.address();
    if(!addr || typeof addr==='string')throw new Error('Missing listener');
    const environmentId=container;
    await rpc.request('environment/add',{environmentId,execServerUrl:'ws://127.0.0.1:'+addr.port,
      websocketRequestId:key,connectTimeoutMs:5000},6000);
    const deadline=performance.now()+6000;
    while(performance.now()<deadline && !signal.aborted){
      const {status}=await rpc.request('environment/status',{environmentId},2000);
      if(status==='ready' && active && !active.destroyed)return {close,environmentId};
      await delay(40,undefined,{signal});
    }
    throw new Error('Remote execution unavailable');
  } catch(error){await close();throw error;}
}
