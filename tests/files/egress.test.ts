import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request} from 'node:http';
import {startEgress} from '../../src/files/egress.ts';

test('workspace egress rejects loopback, private networks, metadata and non-HTTP destinations',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'verfix-proxy-'));
 const socket=join(dir,'proxy.sock');const close=await startEgress(socket);
 try {
  for(const url of ['http://127.0.0.1/','http://10.0.0.1/','http://172.17.0.1/','http://192.168.1.1/','http://169.254.169.254/','http://[::1]/','http://[::ffff:127.0.0.1]/','http://localhost/','file:///etc/passwd','http://example.com:2375/']) {
   const status=await new Promise<number|undefined>((accept,reject)=>{
    const req=request({socketPath:socket,path:url},res=>{res.resume();accept(res.statusCode);});req.on('error',reject);req.end();
   });
   assert.equal(status,403,url);
  }
 } finally {await close();await rm(dir,{recursive:true,force:true});}
});

import {connect} from 'node:net';
import {networkInterfaces} from 'node:os';
import {startPublicTcp} from '../../src/files/egress.ts';

test('SOCKS denies private, special, host and translated addresses before connecting',async()=>{
 const root=await mkdtemp(join(tmpdir(),'vfx-tcp-'));
 const path=join(root,'socket');
 const close=await startPublicTcp(path);
 try {
  const local=Object.values(networkInterfaces()).flatMap(items=>items?.map(x=>x.address)??[]);
  for(const name of ['localhost','127.1','10.0.0.1','169.254.169.254','172.17.0.2','192.168.0.1','100.64.0.1',
    '::1','::ffff:127.0.0.1','fe80::1','fd00::1','2002:7f00:1::','64:ff9b::7f00:1','2001:db8::1',...local]){
    const client=connect(path);
    client.setTimeout(3000,()=>client.destroy(new Error('timeout')));
    client.write(Buffer.concat([Buffer.from([5,1,0,5,1,0,3,name.length]),Buffer.from(name),Buffer.from([0,80])]));
    const chunks:Buffer[]=[];
    for await(const chunk of client)chunks.push(chunk);
    assert.deepEqual([...Buffer.concat(chunks).subarray(0,4)],[5,0,5,2],name);
  }
 } finally {await close();await rm(root,{recursive:true,force:true});}
});
