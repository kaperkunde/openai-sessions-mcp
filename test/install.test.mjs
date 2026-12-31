// A new install as PCP does it: its service definition read the way PCP reads
// it, and the packaged entrypoint started with what that definition gives it.
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:net";
import {chmod,copyFile,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {test} from "vitest";
import {parse} from "yaml";
import {createSessionsMcpServer} from "@kaperkunde/agent-sessions/mcp";
import {Client,InMemoryTransport,StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
import {fakeService} from "./fake-service.mjs";

const definition=parse(await readFile(new URL("../docs/pcp-service.yaml",import.meta.url),"utf8"));
const token="fixture-local-transport-token-not-a-real-credential";
const list='[{"id":"saved_test","repo":"owner/repo","branch":"main"}]';

test("PCP can take the service definition, and it fits what is served",async()=>{
 // PCP's limits (lib/core/services/limits.ts and servers.ts): over them it refuses or cuts.
 assert.ok(definition.description.length<=1000);
 for(const e of definition.env)assert.ok(e.description.length<=300,e.name+" has a description of over 300 characters");
 assert.match(definition.image,/^ghcr\.io\/kaperkunde\/openai-sessions-mcp@sha256:(?!0{64})[0-9a-f]{64}$/);
 // Nothing but the token PCP makes is needed to launch.
 assert.deepEqual(definition.env.filter(e=>e.required).map(e=>[e.name,e.generated]),[["MCP_AUTH_TOKEN",true]]);
 assert.deepEqual(definition.volumes.map(v=>v.path),["/data"]);
 const client=new Client({name:"test",version:"1"}),[a,b]=InMemoryTransport.createLinkedPair();
 await createSessionsMcpServer(fakeService().harness.backend).connect(a);await client.connect(b);
 const {tools}=await client.listTools();const tool=name=>tools.find(t=>t.name===name);
 const {status,start,finish}=definition.signin;
 assert.equal(tool(status.tool).annotations.readOnlyHint,true);
 assert.ok(tool(status.tool).outputSchema.properties[status.signed_in]);
 for(const field of [start.url,start.expires])assert.ok(tool(start.tool).outputSchema.properties[field]);
 assert.deepEqual(tool(finish.tool).inputSchema.required,[finish.argument]);
 await client.close();
});

test("a release's definition is this one with the released image pinned, and nothing but a digest is taken",()=>{
 const make=image=>spawnSync(fileURLToPath(new URL("../scripts/pcp-definition.sh",import.meta.url)),[image],{encoding:"utf8"});
 const image="ghcr.io/kaperkunde/openai-sessions-mcp@sha256:"+"a1".repeat(32),made=make(image);
 assert.equal(made.status,0,made.stderr);assert.deepEqual(parse(made.stdout),{...definition,image});
 for(const bad of ["","ghcr.io/kaperkunde/openai-sessions-mcp:latest",image.slice(0,-1),image+"\nsource: other"])assert.notEqual(make(bad).status,0,bad);
});

/** The entrypoint on a data folder, with only what PCP hands it. close() answers its log. */
async function launched(data,binary,env={}){
 const free=createServer();free.listen(0,"127.0.0.1");await once(free,"listening");const {port}=free.address();await new Promise(r=>free.close(r));
 const child=spawn(process.execPath,[fileURLToPath(new URL("../src/container.mjs",import.meta.url))],{env:{PATH:process.env.PATH,HOME:data,MCP_AUTH_TOKEN:token,SESSIONS_DATA_DIR:data,SESSIONS_CODEX_BINARY:binary,SESSIONS_BIND:"127.0.0.1",SESSIONS_PORT:String(port),...env},stdio:["ignore","pipe","pipe"]});
 let log="";const ended=once(child,"close");
 const up=new Promise(r=>{for(const s of [child.stdout,child.stderr])s.on("data",b=>{log+=b;if(log.includes("provider listening"))r(true);});});
 const close=async()=>{child.kill("SIGTERM");await ended;return log;};
 if(!await Promise.race([up,ended.then(()=>false)]))return {started:false,log};
 const client=new Client({name:"test",version:"1"});
 await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`),{requestInit:{headers:{authorization:"Bearer "+token}}}));
 return {started:true,async call(name,args={}){const r=await client.callTool({name,arguments:args});assert.ok(!r.isError,r.content[0].text);return r.structuredContent;},async close(){await client.close();return close();}};
}

test("an empty volume starts and asks for the sign-in only; an unusable list says so and can be taken back",async()=>{
 const root=await mkdtemp(join(tmpdir(),"codex-install-")),data=join(root,"data"),binary=join(root,"codex");
 await copyFile(new URL("./fake-codex-login.mjs.fixture",import.meta.url),binary);await chmod(binary,0o700);
 try{
  for(const bad of ["owner/repo",'[{"id":"saved_test"}]',"{}"]){
   const {started,log}=await launched(data,binary,{SESSIONS_ENVIRONMENTS_JSON:bad});
   assert.equal(started,false);assert.match(log,/Setup: SESSIONS_ENVIRONMENTS_JSON is not a list/);assert.ok(!log.includes(token));
   assert.ok(!(await readdir(data)).includes("config.json"));
  }
  const service=await launched(data,binary,{SESSIONS_ENVIRONMENTS_JSON:""});
  const status=await service.call("setup_status");
  assert.deepEqual([status.state,status.saved_environments,status.private_branch_lookup],["setup_required",0,false]);
  assert.deepEqual((await service.call("list_environments")).environments.map(e=>e.id),["codex_default"]);
  await service.close();
 }finally{await rm(root,{recursive:true,force:true});}
});

test("an upgrade keeps the login, the saved environments and the sessions on the volume",async()=>{
 const data=await mkdtemp(join(tmpdir(),"codex-upgrade-")),binary=join(data,"codex-fixture");
 await copyFile(new URL("./fake-codex.mjs.fixture",import.meta.url),binary);await chmod(binary,0o700);
 await mkdir(join(data,"codex"));await writeFile(join(data,"codex","auth.json"),"kept");
 await writeFile(join(data,"config.json"),JSON.stringify({environments:JSON.parse(list)}));
 try{
  let service=await launched(data,binary);
  assert.equal((await service.call("setup_status")).saved_environments,1);
  const {session_id,environment_id}=await service.call("start_session",{repo:"owner/repo",branch:"main",task:"hello"});
  assert.equal(environment_id,"saved_test");
  await service.close();
  // [] takes the saved environments away; without the variable they are back.
  service=await launched(data,binary,{SESSIONS_ENVIRONMENTS_JSON:"[]"});
  assert.equal((await service.call("setup_status")).saved_environments,0);await service.close();
  service=await launched(data,binary);
  assert.equal((await service.call("setup_status")).saved_environments,1);
  assert.deepEqual((await service.call("list_sessions")).sessions.map(s=>s.id),[session_id]);
  await service.close();
  assert.equal(await readFile(join(data,"codex","auth.json"),"utf8"),"kept");
 }finally{await rm(data,{recursive:true,force:true});}
});
