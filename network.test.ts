import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';

// The two checks below drive real SRT through fixtures/network.mjs. They live in their own file so the rest of the
// integration suite can be run without them: each one starts several SRT instances, and together they are the slowest
// part of the suite.
const socatPath = process.env.HIRAISHI_TEST_SOCAT;
const dependencyErrors = SandboxManager.checkDependencies().errors.filter(e => !(socatPath && e === 'socat not installed'));
const probe = spawnSync('/usr/bin/bwrap', ['--unshare-user','--unshare-pid','--ro-bind','/','/','--','/bin/true'], { encoding: 'utf8' });
const unavailable = dependencyErrors.length ? dependencyErrors.join('; ') : probe.status !== 0 ? probe.stderr || String(probe.error) : '';
if (unavailable && process.env.HIRAISHI_REQUIRE_SANDBOX === '1') throw new Error(unavailable);
const integration = (name: string, fn: () => Promise<void>) => test(name, { skip: unavailable || false }, fn);

async function networkFixture(part: string, expected: RegExp) {
  const root=mkdtempSync('/tmp/hiraishi-network-');
  try {
    const cert=spawnSync('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',`${root}/server.key`,'-out',`${root}/server.crt`,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost'],{encoding:'utf8'});
    assert.equal(cert.status,0,cert.stderr);
    const {spawn}=await import('node:child_process');
    const child=spawn(process.execPath,['fixtures/network.mjs',root],{env:{PATH:process.env.PATH,HOME:process.env.HOME,HIRAISHI_TEST_SOCAT:socatPath,TMPDIR:root,NODE_EXTRA_CA_CERTS:`${root}/server.crt`,HIRAISHI_TEST_PART:part},detached:true,stdio:['ignore','pipe','pipe']});
    let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);
    const timer=setTimeout(()=>process.kill(-child.pid!,'SIGKILL'),30000);
    try{const [code]=await once(child,'close');assert.equal(code,0,output);assert.match(output,expected);}finally{clearTimeout(timer);try{process.kill(-child.pid!,'SIGKILL')}catch(e){if((e as NodeJS.ErrnoException).code!=='ESRCH')throw e;}}
  }finally{rmSync(root,{recursive:true,force:true});}
}
integration('SRT enforces methods on local HTTP and TLS-terminated HTTPS including keep-alive', async () => {
  await networkFixture('modes', /local HTTP\/HTTPS method and keep-alive checks passed/);
});
integration('the connection hook and the request hook judge allowlist destinations and keep the other modes as they were', async () => {
  await networkFixture('allowlist', /allowlist and connection-hook checks passed/);
});
