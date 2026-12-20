import {createServer, request as httpRequest} from 'node:http';
import {BlockList,createServer as createTcpServer,connect, isIP, type Socket} from 'node:net';
import {lookup} from 'node:dns/promises';
import {networkInterfaces} from 'node:os';
import {chmod} from 'node:fs/promises';

const globalV6=new BlockList(),specialV6=new BlockList();
globalV6.addSubnet('2000::',3,'ipv6');
specialV6.addSubnet('2001::',23,'ipv6');
specialV6.addSubnet('2001:db8::',32,'ipv6');
specialV6.addSubnet('2002::',16,'ipv6');
specialV6.addSubnet('3fff::',20,'ipv6');

/** Only public internet destinations; resolved once and pinned before connect. */
function publicAddress(ip:string): boolean {
  if(isIP(ip)===4) {
    const [a,b]=ip.split('.').map(Number) as [number,number];
    return !(a===0 || a===10 || a===127 || a>=224 || a===169&&b===254 || a===172&&b>=16&&b<=31 || a===192&&(b===168||b===0||b===2) || a===100&&b>=64&&b<=127 || a===198&&(b===18||b===19||b===51) || a===203&&b===0);
  }
  return isIP(ip)===6 && globalV6.check(ip,'ipv6') && !specialV6.check(ip,'ipv6');
}
async function destination(host:string) {
  const addresses=await lookup(host,{all:true});
  const local=new BlockList();
  for(const items of Object.values(networkInterfaces()))
    for(const item of items??[])local.addAddress(item.address,item.family==='IPv6'?'ipv6':'ipv4');
  if(!addresses.length || addresses.some(item=>!publicAddress(item.address)||local.check(item.address,item.family===6?'ipv6':'ipv4')))throw new Error('Destination denied');
  return addresses.find(item=>item.family===4)??addresses[0]!;
}

/** Unix socket grants HTTP(S), never access to the host network or Docker API. */
export async function startEgress(socketPath:string):Promise<()=>Promise<void>> {
  const sockets=new Set<Socket>();
  const server=createServer({maxHeaderSize:16384},(req,res)=>{
    void (async()=>{
      const url=new URL(req.url??'');
      if(url.protocol!=='http:' || url.port && url.port!=='80' || url.username || url.password)throw new Error('Denied');
      const target=await destination(url.hostname);
      if(req.destroyed || res.destroyed)return;
      const headers:Record<string,string|string[]|undefined>={...req.headers,host:url.host};
      delete headers['proxy-authorization'];delete headers['proxy-connection'];
      const upstream=httpRequest({hostname:target.address,family:target.family,port:80,method:req.method,path:url.pathname+url.search,headers,timeout:30000},response=>{
        res.writeHead(response.statusCode??502,response.headers);response.pipe(res);
      });
      upstream.on('socket',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
      upstream.on('timeout',()=>upstream.destroy());upstream.on('error',()=>res.destroy());
      req.on('aborted',()=>upstream.destroy());res.on('close',()=>upstream.destroy());req.pipe(upstream);
    })().catch(()=>{if(!res.headersSent)res.writeHead(403);res.end('Destination denied');});
  });
  server.maxConnections=32;server.requestTimeout=60000;server.headersTimeout=10000;
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.setTimeout(60000,()=>socket.destroy());});
  server.on('connect',(req,client,head)=>{
    void (async()=>{
      const url=new URL('https://'+req.url);
      if(url.port && url.port!=='443' || url.username || url.password || url.pathname!=='/')throw new Error('Denied');
      const target=await destination(url.hostname);
      if(client.destroyed)return;
      const upstream=connect({host:target.address,family:target.family,port:443});
      sockets.add(upstream);upstream.on('close',()=>sockets.delete(upstream));
      upstream.setTimeout(60000,()=>upstream.destroy());upstream.on('error',()=>client.destroy());client.on('error',()=>upstream.destroy());client.on('close',()=>upstream.destroy());
      upstream.on('connect',()=>{client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);client.pipe(upstream);upstream.pipe(client);});
    })().catch(()=>client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
  });
  await new Promise<void>((accept,reject)=>{server.once('error',reject);server.listen(socketPath,()=>accept());});
  await chmod(socketPath,0o666);
  return async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(accept=>server.close(()=>accept()));};
}

// SOCKS5 CONNECT only. No UDP, BIND, client-selected resolver or direct route.
export async function startPublicTcp(path:string){
  const sockets=new Set<Socket>();
  const server=createTcpServer(client=>{
    sockets.add(client);
    client.on('close',()=>sockets.delete(client));
    client.on('error',()=>client.destroy());
    client.setTimeout(10000,()=>client.destroy());
    let greeting=true, data=Buffer.alloc(0);
    const reply=(status:number)=>Buffer.from([5,status,0,1,0,0,0,0,0,0]);
    function read(chunk:Buffer){
      data=Buffer.concat([data,chunk]);
      if(greeting){
        if(data.length<2 || data.length<2+data[1]!)return;
        if(data[0]!==5 || !data.subarray(2,2+data[1]!).includes(0))return client.end(Buffer.from([5,255]));
        client.write(Buffer.from([5,0]));
        data=data.subarray(2+data[1]!);
        greeting=false;
      }
      if(data.length<5)return;
      const type=data[3];
      if(data[0]!==5 || data[1]!==1 || data[2]!==0 || ![1,3,4].includes(type!))
        return client.end(reply(7));
      const end=type===1?8:type===4?20:5+data[4]!;
      if(data.length<end+2)return;
      client.off('data',read);
      client.pause();
      const host=type===1?data.subarray(4,8).join('.'):type===4?
        data.subarray(4,20).toString('hex').match(/..../g)!.join(':'):data.subarray(5,end).toString();
      const port=data.readUInt16BE(end);
      if(!host || !port || [2375,2376].includes(port))return client.end(reply(2));
      void destination(host).then(target=>{
        if(client.destroyed)return;
        const remote=connect({host:target.address,family:target.family,port});
        sockets.add(remote);
        remote.setTimeout(60000,()=>remote.destroy());
        remote.on('error',()=>remote.destroy());
        remote.on('close',()=>{sockets.delete(remote);client.destroy();});
        client.on('close',()=>remote.destroy());
        remote.on('connect',()=>{
          client.setTimeout(60000);
          client.write(reply(0));
          remote.write(data.subarray(end+2));
          client.pipe(remote).pipe(client);
        });
      }).catch(()=>client.end(reply(2)));
    }
    client.on('data',read);
  });
  server.maxConnections=32;
  await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen(path,ok);});
  await chmod(path,0o666);
  return async()=>{
    for(const socket of sockets)socket.destroy();
    await new Promise<void>(ok=>server.close(()=>ok()));
  };
}
