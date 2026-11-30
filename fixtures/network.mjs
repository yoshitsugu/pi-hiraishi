import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { readFileSync, mkdirSync } from 'node:fs';
import { once } from 'node:events';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { networkVerdict, runtimePolicy, sandboxPaths, validateConfig } from '../policy.ts';

const root=process.argv[2];
const part=process.env.HIRAISHI_TEST_PART ?? 'all';
const cert=readFileSync(`${root}/server.crt`),key=readFileSync(`${root}/server.key`);
const seen=[];
const handler=(req,res)=>{seen.push(req.method);res.end(`accepted ${req.method}`)};
const plain=http.createServer(handler), secure=https.createServer({key,cert},handler);
plain.listen(0);secure.listen(0);await Promise.all([once(plain,'listening'),once(secure,'listening')]);
const plainPort=plain.address().port,securePort=secure.address().port;
for(const d of ['project','session','session/home','session/temp'])mkdirSync(`${root}/${d}`);
const input={cwd:`${root}/project`,configPath:`${root}/config`,runtimeRoot:'/opt/hiraishi',srtRoot:'/usr',temp:`${root}/session/temp`,home:`${root}/session/home`,config:validateConfig({socatPath:process.env.HIRAISHI_TEST_SOCAT})};
function proxyRequest(method,agent) {
  return new Promise((resolve,reject)=>{
    const r=http.request({host:'localhost',port:securePort,path:'/',method,agent},res=>{let body='';res.on('data',d=>body+=d);res.on('end',()=>resolve({status:res.statusCode,body,reused:r.reusedSocket}));});
r.setTimeout(4000,()=>r.destroy(Error('request timeout '+method)));r.on('error',reject);r.end();
  });
}
async function tlsAgent() {
  const socket=await new Promise((resolve,reject)=>{
    const r=http.request({host:'127.0.0.1',port:SandboxManager.getProxyPort(),method:'CONNECT',path:`localhost:${securePort}`,headers:{'Proxy-Authorization':`Basic ${Buffer.from(`srt:${SandboxManager.getProxyAuthToken()}`).toString('base64')}`}});
    r.on('connect',(res,socket)=>{if(res.statusCode!==200){socket.destroy();reject(Error(`CONNECT ${res.statusCode}`));}else resolve(socket);});r.on('error',reject);r.end();
  });
  const wrapped=tls.connect({socket,servername:'localhost',ca:SandboxManager.getMitmCA().certPem});
  await once(wrapped,'secureConnect');
  const agent=new http.Agent({keepAlive:true,maxSockets:1});agent.createConnection=()=>wrapped;
  return agent;
}
// Raw proxy exchange: the status line and whatever body follows it, for requests that never reach an upstream.
function raw(request) {
  return new Promise((resolve,reject)=>{
    const socket=net.connect(SandboxManager.getProxyPort(),'127.0.0.1');
    let text='';
    let quiet;
    const done=()=>{clearTimeout(quiet);socket.destroy();resolve({status:Number((text.match(/^HTTP\/1\.[01] (\d{3})/)??[])[1]),text});};
    socket.setTimeout(10000,()=>{socket.destroy();reject(Error(`proxy timeout: ${request.split('\r\n')[0]}`));});
    socket.on('data',d=>{text+=d.toString();if(text.includes('\r\n\r\n')){clearTimeout(quiet);quiet=setTimeout(done,150);}});
    socket.on('end',done);
    socket.on('error',reject);
    socket.write(request);
  });
}
const proxyAuth=()=>`Basic ${Buffer.from(`srt:${SandboxManager.getProxyAuthToken()}`).toString('base64')}`;
const connectTarget=(host,port)=>raw(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Authorization: ${proxyAuth()}\r\n\r\n`);
function plainRequest(method,url,body) {
  const parsed=new URL(url);
  return raw(`${method} ${url} HTTP/1.1\r\nHost: ${parsed.host}\r\nProxy-Authorization: ${proxyAuth()}\r\nConnection: close\r\n${body===undefined?'':`Content-Length: ${Buffer.byteLength(body)}\r\n`}\r\n${body??''}`);
}
// The connection hook judges the destination before any DNS lookup, so a denial needs no upstream.
async function withPolicy(mode,config,check) {
  const policy=runtimePolicy({...input,mode,config,paths:sandboxPaths({...input,config})});
  const ask=async({host,port})=>{
    const verdict=networkVerdict({mode,stage:'connect',host,port,allow:config.networkAllow,deny:config.networkDeny});
    return verdict.allow?true:{allow:false,reason:verdict.reason};
  };
  await initialize(policy,ask);
  try {await check();} finally {await SandboxManager.reset();}
}
// A stuck initialization must fail the check, not hold the whole test file open.
async function initialize(policy,ask) {
  let timer;
  const slow=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('SRT initialization timed out')),20000);});
  try {await Promise.race([SandboxManager.initialize(policy,ask,false),slow]);} finally {clearTimeout(timer);}
}
try {
  if(part!=='allowlist') {
  for(const mode of ['http-get','http-all']) {
    const policy=runtimePolicy({...input,mode,paths:sandboxPaths(input)});
    // Only this fixture admits localhost so no external service or public DNS is needed.
    policy.network.allowedDomains=[`localhost:${plainPort}`,`localhost:${securePort}`];
    // These servers listen on localhost, which the destination rule refuses in production. Substitute a public-looking
    // name for the destination only, so the real method and body rules still decide; the destination rules are covered
    // by the allowlist part below, which needs no upstream server.
    const decide=policy.network.filterRequest;
    policy.network.filterRequest=(request,info)=>decide(request,{...info,target:{host:'fixture.example',port:443},scheme:'https'});
    await initialize(policy,undefined);
    const agent=await tlsAgent();
    try {
      assert.equal((await proxyRequest('GET',agent)).status,200);

      const before=seen.length;
      const post=await proxyRequest('POST',agent);
      assert.equal(post.status,mode==='http-get'?403:200);assert.equal(post.reused,true);
      if(mode==='http-get') {
        assert.match(post.body,/network mode http-get/);
        // The reason and the next step travel in the body, whatever the guidance says word for word: the method that was
        // refused, and a closing that never asks the model to wait on the user.
        assert.match(post.body,/POST is not allowed; only GET and HEAD are admitted/);
        assert.match(post.body,/never change permissions yourself, and do not repeat the same request unchanged/i);
      }
      for(const method of ['PUT','DELETE']) {
        const next=await tlsAgent();
        try {assert.equal((await proxyRequest(method,next)).status,mode==='http-get'?403:200);}finally{next.destroy();}
      }
      assert.equal(seen.length-before,mode==='http-get'?0:3);
      const result=await new Promise((resolve,reject)=>{
        const r=http.request({host:'127.0.0.1',port:SandboxManager.getProxyPort(),path:`http://localhost:${plainPort}/`,method:'POST',headers:{Host:`localhost:${plainPort}`,'Proxy-Authorization':`Basic ${Buffer.from(`srt:${SandboxManager.getProxyAuthToken()}`).toString('base64')}`}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});r.on('error',reject);r.end();
      });
      assert.equal(result,mode==='http-get'?403:200);
    } finally {agent.destroy();await SandboxManager.reset();}
  }
  console.log('local HTTP/HTTPS method and keep-alive checks passed');
  }
  if(part!=='modes') {
  const listed=validateConfig({...(process.env.HIRAISHI_TEST_SOCAT?{socatPath:process.env.HIRAISHI_TEST_SOCAT}:{}),network:{allow:['listed.invalid','denied.invalid'],deny:['denied.invalid']}});
  const bare=validateConfig({...(process.env.HIRAISHI_TEST_SOCAT?{socatPath:process.env.HIRAISHI_TEST_SOCAT}:{})});
  await withPolicy('allowlist',listed,async()=>{
    const notListed=await connectTarget('not-listed.invalid',443);
    assert.equal(notListed.status,403,notListed.text);
    assert.match(notListed.text,/not in the allow list/);
    const otherPort=await connectTarget('listed.invalid',8443);
    assert.equal(otherPort.status,403,otherPort.text);
    assert.match(otherPort.text,/port 443 only/);
    const denied=await connectTarget('denied.invalid',443);
    assert.equal(denied.status,403,denied.text);
    assert.match(denied.text,/deny list/);
    for(const host of ['127.0.0.1','localhost']) {
      const literal=await connectTarget(host,443);
      assert.equal(literal.status,403,literal.text);
      assert.match(literal.text,/public DNS hostname/);
    }
    const admitted=await connectTarget('listed.invalid',443);
    assert.equal(admitted.status,200,`the list must admit the host: ${admitted.text}`);
    // A plain request to port 80 is judged by SRT's destination filter before the request hook, and that refusal keeps
    // SRT's own text. The request hook's HTTPS-only rule shows on a cleartext absolute https URI: the destination filter
    // admits port 443, and the request hook then refuses it for not being terminated TLS.
    assert.equal((await plainRequest('GET','http://listed.invalid/')).status,403,'the allow list stops plain HTTP');
    const cleartextTls=await plainRequest('GET','https://listed.invalid/');
    assert.equal(cleartextTls.status,403,cleartextTls.text);
    assert.match(cleartextTls.text,/port 443 only/, 'the list admits terminated TLS only');
  });
  await withPolicy('http-get',bare,async()=>{
    const otherPort=await connectTarget('listed.invalid',8443);
    assert.equal(otherPort.status,200,`http-get keeps its own ports: ${otherPort.text}`);
    const literal=await connectTarget('127.0.0.1',443);
    assert.equal(literal.status,403,literal.text);
    assert.match(literal.text,/public DNS hostname/);
    const plainPost=await plainRequest('POST','http://listed.invalid/','data');
    assert.equal(plainPost.status,403,plainPost.text);
    assert.match(plainPost.text,/network mode http-get/, 'the request hook refuses the method with its own reason');
  });
  await withPolicy('http-all',bare,async()=>{
    const otherPort=await connectTarget('listed.invalid',8443);
    assert.equal(otherPort.status,200,`http-all keeps its own ports: ${otherPort.text}`);
    const getWithBody=await plainRequest('GET','http://listed.invalid/','data');
    assert.equal(getWithBody.status,403,getWithBody.text);
    assert.match(getWithBody.text,/with a body/);
  });
  console.log('allowlist and connection-hook checks passed');
  }
} finally {await SandboxManager.reset();plain.closeAllConnections();secure.closeAllConnections();plain.close();secure.close();}
