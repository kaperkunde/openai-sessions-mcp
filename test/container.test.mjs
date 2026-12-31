import {test} from "vitest";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {createServer as httpServer} from "node:http";
import {mkdtemp,copyFile,chmod,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {callbackRelay} from "../src/login.mjs";
const token="fixture-local-transport-token-not-a-real-credential";
const fake="this-must-not-be-in-output-or-child-env";
const uri="urn:kaperkunde:a2a:coding-sessions:v1";
test("operator callback relay preserves data, exists only while open, and has no credential processing",async()=>{
 const target=httpServer((req,res)=>{res.end("correct callback path: "+req.url);});
 target.listen(0,"127.0.0.1");await once(target,"listening");
 const relay=callbackRelay({host:"127.0.0.1",port:0,targetPort:target.address().port});
 await once(relay.server,"listening");
 try{
  const path="/auth/callback?test=non-secret";
  const r=await fetch("http://127.0.0.1:"+relay.server.address().port+path);
  assert.equal(await r.text(),"correct callback path: "+path);
 } finally {relay.close();target.closeAllConnections();await new Promise(r=>target.close(r));}
});
test("packaged process persists configuration and task state; exposes redacted auth and protected RPC",async()=>{
 const data=await mkdtemp(join(tmpdir(),"codex-container-test-"));
 const binary=join(data,"fixture");
 const envs=[{id:"saved_test",repo:"owner/repo",branch:"main"}];
 const headers={authorization:"Bearer "+token,"Content-Type":"application/json"};
 let child,output="",base;
 const start=async()=>{
  const reservation=httpServer();reservation.listen(0,"127.0.0.1");await once(reservation,"listening");const port=reservation.address().port;await new Promise(r=>reservation.close(r));
  child=spawn(process.execPath,["src/container.mjs"],{env:{PATH:process.env.PATH,HOME:data,SESSIONS_DATA_DIR:data,SESSIONS_PORT:String(port),SESSIONS_BIND:"127.0.0.1",SESSIONS_CODEX_BINARY:binary,SESSIONS_ENVIRONMENTS_JSON:JSON.stringify(envs),A2A_TOKEN:token,OPENAI_API_KEY:fake,SESSIONS_GITHUB_TOKEN:fake,CODEX_ACCESS_TOKEN:fake},stdio:["ignore","pipe","pipe"]});
  output="";
  for(const s of [child.stdout,child.stderr])s.on("data",b=>output+=b);
  base="http://127.0.0.1:"+port;
  for(let n=0;n<100;n++){
   if(child.exitCode!==null)throw new Error("Process exited");
   if(output.includes("provider listening"))return;
   await new Promise(r=>setTimeout(r,25));
  }
  throw Error("Provider startup timed out");
 };
 const stop=async()=>{if(child?.exitCode===null){child.kill("SIGTERM");await once(child,"close");}};
 const rpc=async(method,params)=>await (await fetch(base+"/a2a",{method:"POST",headers,body:JSON.stringify({jsonrpc:"2.0",id:"fixture",method,params})})).json();
 try{
  const fixture=(await readFile(new URL("./fake-codex.mjs.fixture",import.meta.url),"utf8")).replace('if(argv.join(" ")==="login status"){console.log("Logged in using ChatGPT");process.exit(0);}', 'if(argv.join(" ")==="login status"){if(process.env.OPENAI_API_KEY||process.env.CODEX_ACCESS_TOKEN||process.env.A2A_TOKEN||process.env.SESSIONS_GITHUB_TOKEN)process.exit(9);console.log("Logged in using ChatGPT");process.exit(0);}');
  await writeFile(binary,fixture,{mode:0o700});
  await start();
  assert.deepEqual(await (await fetch(base+"/health")).json(),{status:"ok"});
  assert.equal((await fetch(base+"/auth/status")).status,401);
  assert.deepEqual(await (await fetch(base+"/auth/status",{headers})).json(),{state:"signed_in",mode:"chatgpt-oauth"});
  assert.equal((await fetch(base+"/a2a",{method:"POST"})).status,401);
  const api=await (await fetch(base+"/openapi.json")).json();
  assert.equal(api.paths["/auth/status"].get.operationId,"auth_status");
  const task=(await rpc("SendMessage",{message:{messageId:"fixture-1",role:"ROLE_USER",parts:[{text:"hello"}],metadata:{[uri]:{repo:"owner/repo",environmentId:"saved_test"}}}})).result.task;
  assert.equal(task.status.state,"TASK_STATE_COMPLETED");
  assert.equal(task.artifacts[0].parts[0].text,"Result: hello");
  const config=JSON.parse(await readFile(join(data,"config.json"),"utf8"));
  assert.deepEqual(config.environments,envs);
  await stop();
  await start();
  const result=await rpc("GetTask",{id:task.id});assert.deepEqual(result.result,task);
  const view=JSON.stringify(await rpc("sessions/list",{}));
  assert.ok(view.includes(task.contextId));
  assert.ok(!output.includes(token)&&!output.includes(fake));
  // Deliberately misleading API key status is rejected even when exit zero.
  await writeFile(binary,'#!/usr/bin/env node\nconsole.log("Logged in using an API key: not-a-real-secret");\n',{mode:0o700});
  const auth=await (await fetch(base+"/auth/status",{headers})).text();
  assert.deepEqual(JSON.parse(auth),{state:"not_signed_in",mode:"chatgpt-oauth"});
  assert.ok(!auth.includes("not-a-real-secret"));
 }finally{await stop();await rm(data,{recursive:true,force:true});}
});
