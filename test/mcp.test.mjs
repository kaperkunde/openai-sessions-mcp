import assert from "node:assert/strict";
import {chmod,copyFile,mkdtemp,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {createServer as tcp} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Client,StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
import {test} from "vitest";
import {planFixture} from "./usage-fixture.mjs";
import {codexBackend} from "../src/backend.mjs";
import {CliFailure,CloudCli,nativeNeed} from "../src/cli.mjs";
import {Provider} from "../src/provider.mjs";
import {createServer} from "../src/server.mjs";
import {CodexSignIn} from "../src/signin.mjs";

const environments=[{id:"saved_test",repo:"owner/repo",branch:"main"}];
const URI="urn:kaperkunde:a2a:coding-sessions:v1";
const thread="11111111-2222-4333-8444-555555555555";
const ownName=spec=>/`(codex\/[0-9a-f-]{36})`/.exec(spec.prompt)?.[1];
/** A Cloud turn that ends as `next` says: a reply, a failure, or nothing yet. */
class Fake{
 signedIn=true;next="reply";calls=[];remote=new Map();
 async startCommit(repo,branch){return "start of "+repo+" "+branch;}
 async pushState(_repo,branch,from){this.from=from;return this.remote.get(branch)??"none";}
 async planUsage(){return planFixture();}
 async auth(){if(!this.signedIn)throw new CliFailure("auth","signed out");}
 async run(spec,emit){
  this.calls.push(spec);
  if(this.next==="before-id")throw new CliFailure("uncertain","transport",true);
  emit({type:"thread.started",thread_id:thread});
  if(this.next==="hang")return new Promise(()=>{});
  if(this.next==="question"||this.next==="permission")throw new CliFailure("input","native",true,null,this.next);
  emit({type:"item.completed",item:{type:"agent_message",id:"a",text:"Done: "+spec.prompt}});
  emit({type:"turn.completed"});
 }
}
async function connected(cli,envs=environments,cloud=null){
 const provider=new Provider({cli,environments:envs,cloud});
 const server=createServer({provider,token:"test-token",publicUrl:"http://example.test/a2a"});
 await new Promise(r=>server.listen(0,"127.0.0.1",r));
 const url=new URL("http://127.0.0.1:"+server.address().port+"/mcp");
 const client=new Client({name:"test",version:"1"});
 await client.connect(new StreamableHTTPClientTransport(url,{requestInit:{headers:{authorization:"Bearer test-token"}}}));
 const call=(name,args={})=>client.callTool({name,arguments:args});
 const ok=async(name,args)=>{const r=await call(name,args);assert.ok(!r.isError,r.content[0].text);return r.structuredContent;};
 const code=r=>r._meta?.["gg.pcp/error"]?.code;
 /** The A2A door's SendMessage for a start: its task, or its error's message. */
 const a2a=async(messageId,meta)=>{
  const r=await fetch(new URL("/a2a",url),{method:"POST",headers:{authorization:"Bearer test-token"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"SendMessage",params:{message:{messageId,role:"ROLE_USER",parts:[{text:"read only"}],metadata:{[URI]:meta}}}})});
  const {result,error}=await r.json();return result?.task??error.message;
 };
 return {url,client,a2a,call,ok,code,async close(){await client.close();await new Promise(r=>{server.close(r);server.closeAllConnections();});}};
}

test("/mcp needs the bearer and serves only what Codex has, reads apart from writes",async()=>{
 const m=await connected(new Fake());
 try{
  assert.equal((await fetch(m.url,{method:"POST",body:"{}"})).status,401);
  const {tools}=await m.client.listTools();
  assert.deepEqual(tools.map(t=>[t.name,t.annotations.readOnlyHint]),[
   ["provider_info",true],["list_sessions",true],["get_session",true],["session_status",true],
   ["start_session",false],["send_message",false],["interrupt_session",false],
   ["list_environments",true],["plan_usage",true],["rename_session",false],["login_status",true],["login_start",false],["login_finish",false],["setup_status",true],
  ]);
  assert.match(tools.find(t=>t.name==="list_sessions").description,/cannot be deleted or archived from here/);
  assert.deepEqual((await m.ok("provider_info")).capabilities,["environments","usage.plan","rename","signin","optional_repo"]);
  const usage=await m.ok("plan_usage");assert.equal(usage.five_hour.used_percent,12);assert.equal(usage.weekly[0].key,"seven_day");assert.equal(usage.extra_usage.enabled,false);
  assert.deepEqual((await m.ok("list_environments")).environments,[{id:"saved_test",name:"owner/repo@main",kind:"codex_cloud"},{id:"codex_default",name:"Default Cloud project (repository default branch)",kind:"codex_cloud"}]);
 }finally{await m.close();}
});

test("a service that makes environments says so, and hands the shared tool's repositories on",async()=>{
 const asked=[],environment={id:"asenvcfg_1",name:"Tools",kind:"codex_cloud"};
 const m=await connected(new Fake(),environments,{async list(){return [];},async create(spec){asked.push(spec);return {environment,created:true,note:"Made."};}});
 try{
  const info=await m.ok("provider_info"),names=(await m.client.listTools()).tools.map(t=>t.name);
  assert.ok(info.capabilities.includes("environments.create"));assert.equal(info.limits.environment_repos,10);
  assert.deepEqual(names.filter(n=>/_environment(_hosts)?$/.test(n)),["create_environment","set_environment_hosts"]);
  assert.deepEqual((await m.ok("create_environment",{name:"Tools",repos:["owner/app","Owner/App"],allowed_hosts:["api.example.com"]})).environment,environment);
  assert.deepEqual([asked[0].repos,asked[0].network],[["owner/app"],{defaultHosts:true,allowedHosts:["api.example.com"]}]);
 }finally{await m.close();}
});

test("setup_status says whose step is missing, without starting anything",async()=>{
 const cli=new Fake(),m=await connected(cli,[]);
 const plan=used=>{const p=planFixture();p.weekly[0].used_percent=used;return p;};
 try{
  const read=async()=>{const {state,allowance,next}=await m.ok("setup_status");return [state,allowance,next];};
  cli.signedIn=false;
  let [state,allowance,next]=await read();assert.deepEqual([state,allowance],["setup_required",null]);assert.match(next,/sign-in page in PCP/);
  cli.signedIn=true;
  assert.deepEqual((await read()).slice(0,2),["ready","included"]);
  cli.planUsage=async()=>plan(100);assert.deepEqual((await read()).slice(0,2),["limited","exhausted"]);
  cli.planUsage=async()=>{throw Error("synthetic private diagnostic");};
  [state,allowance,next]=await read();assert.deepEqual([state,allowance],["limited","unverified"]);assert.doesNotMatch(next,/synthetic/);
  cli.auth=async()=>{throw new CliFailure("unavailable","x");};assert.deepEqual((await read()).slice(0,2),["unavailable",null]);
  const {saved_environments,private_branch_lookup}=await m.ok("setup_status");
  assert.deepEqual([saved_environments,private_branch_lookup,cli.calls.length],[0,false,0]);
 }finally{await m.close();}
});

test("a start takes what Kaido sends; it, a follow-up and the views share the store",async()=>{
 const cli=new Fake(),m=await connected(cli);
 try{
  const started=await m.ok("start_session",{repo:"owner/repo",task:"hello",connectors:false,extra_repos:[]});
  assert.equal(started.url,"https://chatgpt.com/local/"+thread);
  assert.deepEqual([started.repos,started.connectors,started.launch_id,started.routine_id],[["owner/repo"],[],null,null]);
  const session_id=started.session_id;
  await m.ok("send_message",{session_id,message:"again"});
  const status=await m.ok("session_status",{session_id:thread,messages:1});
  assert.deepEqual([status.session.id,status.state,status.messages[0].text],[session_id,"waiting","Done: again"]);
  assert.equal(cli.calls[1].threadId,thread);
  const older=await m.ok("session_status",{session_id,events:2});
  assert.equal((await m.ok("session_status",{session_id,events:2,cursor:older.next_cursor})).recent[0].seq,older.recent[1].seq-1);
  const {session}=await m.ok("get_session",{session_id});
  assert.equal(session.url,started.url);
  assert.deepEqual([session.native_id,session.environment_kind,session.usage],[thread,"codex_cloud",null]);
  for(const asked of [{connectors:true},{extra_repos:["owner/other"]}])
   assert.equal((await m.call("start_session",{repo:"owner/repo",task:"x",...asked})).isError,true);
  assert.equal(m.code(await m.call("start_session",{repo:"owner/unlisted",branch:"feature",task:"x"})),"refused");
  assert.equal(cli.calls.length,2);
 }finally{await m.close();}
});

test("a start without a repository runs in no project, and says that none comes later",async()=>{
 const cli=new Fake(),m=await connected(cli);
 cli.startCommit=cli.pushState=async()=>assert.fail("there is no repository to look at");
 try{
  const {inputSchema}=(await m.client.listTools()).tools.find(t=>t.name==="start_session");
  assert.deepEqual(inputSchema.required,["task"]);
  const {session_id,note,...started}=await m.ok("start_session",{task:"just talk"});
  assert.deepEqual([started.repos,started.environment_id,started.title],[[],"codex_default","just talk"]);assert.match(note,/without a repository/);
  assert.deepEqual(cli.calls[0],{noRepo:true,threadId:undefined,prompt:"just talk"});
  await m.ok("send_message",{session_id,message:"again"});assert.equal(cli.calls[1].threadId,thread);
  const {session}=await m.ok("get_session",{session_id});
  assert.deepEqual([session.repo,session.repos,session.branch,session.pending_note??null],[null,[],null,null]);
  assert.deepEqual((await m.ok("list_sessions")).sessions.map(s=>[s.id,s.repo]),[[session_id,null]]);
  assert.deepEqual((await m.ok("start_session",{task:"x",environment_id:"codex_default"})).repos,[]);
  const sent=cli.calls.length;
  for(const [asked,why] of [[{branch:"main"},/give repo too/],[{environment_id:"saved_test"},/belongs to its repository/],[{repo:"none"},/owner\/name/],[{task:" "},/say what to do/],[{extra_repos:["owner/other"]},/extra_repos/]]){
   const r=await m.call("start_session",{task:"x",...asked});assert.ok(r.isError);assert.match(r.content[0].text,why);
  }
  assert.equal(m.code(await m.call("start_session",{task:"x",branch:"main"})),"refused");
  assert.equal(cli.calls.length,sent);
 }finally{await m.close();}
});

test("both doors hand Codex a text of 64,000 characters whole, and refuse one more",async()=>{
 const cli=new Fake(),{url,ok,call,close}=await connected(cli);
 const long="€".repeat(64000),target={repo:"owner/repo",branch:"main"};
 // As UTF-8, which splits characters across chunks, or with each one escaped.
 const a2a=async(text,escaped)=>{
  const body=JSON.stringify({jsonrpc:"2.0",id:1,method:"SendMessage",params:{message:{messageId:"m"+text.length+escaped,role:"ROLE_USER",parts:[{text}],metadata:{[URI]:target}}}});
  return (await fetch(new URL("/a2a",url),{method:"POST",headers:{authorization:"Bearer test-token"},body:escaped?body.replaceAll("€","\\u20ac"):body})).json();
 };
 const got=text=>assert.ok(cli.calls.at(-1).prompt.startsWith(text+"\n\n---\n"));
 try{
  assert.deepEqual((({task_chars,message_chars})=>[task_chars,message_chars])((await ok("provider_info")).limits),[64000,64000]);
  const {session_id}=await ok("start_session",{...target,task:long});got(long);
  await ok("send_message",{session_id,message:long});assert.ok(cli.calls.at(-1).prompt.startsWith(long));
  for(const escaped of [false,true]){const {error}=await a2a(long,escaped);assert.equal(error,undefined);got(long);}
  assert.equal(cli.calls.length,4);
  assert.ok((await call("start_session",{...target,task:long+"€"})).isError);
  assert.match((await a2a(long+"€",false)).error.message,/1–64000/);
  assert.equal(cli.calls.length,4);
 }finally{await close();}
});

test("shared MCP preserves omitted branch and starts default project without saved mapping",async()=>{
 const cli=new Fake(),m=await connected(cli);
 try{
  const args={repo:"owner/unlisted",task:"read only"};
  const started=await m.ok("start_session",args);
  assert.equal(started.environment_id,"codex_default");
  assert.equal(cli.calls[0].projectRepo,"owner/unlisted");
  assert.equal(cli.calls[0].environmentId,undefined);
  assert.equal(m.code(await m.call("start_session",{...args,branch:"main"})),"refused");
  assert.equal(cli.calls.length,1);
 }finally{await m.close();}
});

test("both doors start a named private default, and refuse each other case with its own reason",async()=>{
 const cli=new Fake(),m=await connected(cli,[...environments,...["one","two"].map(n=>({id:"twin_"+n,repo:"owner/twin",branch:"main"}))]);
 const lookups={"owner/private":{branch:"main"},"owner/tokenless":{reason:"no_token"},"owner/denied":{reason:"denied"},"owner/down":{reason:"unavailable"}};
 cli.defaultBranch=async repo=>lookups[repo];
 try{
  const started=await m.ok("start_session",{repo:"owner/private",branch:"main",task:"read only"});
  assert.equal(started.environment_id,"codex_default");assert.match(started.note,/not branch-pinned/);
  const task=await m.a2a("private",{repo:"owner/private",branch:"main"});
  assert.equal(task.status.state,"TASK_STATE_COMPLETED");assert.match(task.metadata[URI].start.note,/not branch-pinned/);
  assert.deepEqual(cli.calls.map(c=>[c.projectRepo,c.environmentId]),[["owner/private",undefined],["owner/private",undefined]]);
  for(const [repo,branch,environment,reason] of [
   ["owner/private","feature",undefined,/not the repository's default branch/],
   ["owner/tokenless","main",undefined,/has no GitHub token.*Leave the branch out/],
   ["owner/denied","main",undefined,/no access.*Leave the branch out/],
   ["owner/down","main",undefined,/GitHub did not answer.*Leave the branch out/],
   ["owner/private","main","saved_test",/No saved Cloud environment of that id/],
   ["owner/twin","main",undefined,/Multiple saved Cloud environments/],
  ]){
   const refused=await m.call("start_session",{repo,branch,task:"x",...(environment?{environment_id:environment}:{})});
   assert.equal(m.code(refused),"refused");assert.match(refused.content[0].text,reason);
   assert.match(await m.a2a(repo+branch,{repo,branch,...(environment?{environmentId:environment}:{})}),reason);
  }
  assert.equal((await m.call("start_session",{repo:"owner/private",branch:"main",task:"x",extra_repos:["owner/other"]})).isError,true);
  assert.match(await m.a2a("extra",{repo:"owner/private",branch:"main",extraRepos:["owner/other"]}),/extraRepos limit 0/);
  // The allowance is still checked before the turn.
  cli.planUsage=async()=>{throw Error("no");};
  assert.match((await m.call("start_session",{repo:"owner/private",branch:"main",task:"x"})).content[0].text,/allowance/);
  assert.equal(cli.calls.length,2);
 }finally{await m.close();}
});

test("MCP denies unverified or exhausted allowance before Cloud start and follow-up",async()=>{
 const cli=new Fake(),m=await connected(cli);
 const start={repo:"owner/repo",task:"read only"};
 try{
  cli.planUsage=async()=>{throw Error("synthetic private diagnostic");};
  const denied=await m.call("start_session",start);assert.equal(m.code(denied),"refused");assert.equal(cli.calls.length,0);
  assert.match(denied.content[0].text,/Nothing was submitted/);assert.doesNotMatch(JSON.stringify(denied),/synthetic private diagnostic|Session .* started/);
  cli.planUsage=async()=>planFixture();const {session_id}=await m.ok("start_session",start);assert.equal(cli.calls.length,1);
  cli.planUsage=async()=>{const p=planFixture();p.weekly[0].used_percent=100;return p;};
  assert.equal((await m.ok("plan_usage")).weekly[0].used_percent,100);
  const follow=await m.call("send_message",{session_id,message:"again"});assert.equal(m.code(follow),"refused");assert.equal(cli.calls.length,1);
  cli.planUsage=async()=>planFixture();await m.ok("send_message",{session_id,message:"fresh explicit request"});assert.equal(cli.calls.length,2);assert.equal(cli.calls[1].threadId,thread);
 }finally{await m.close();}
});
test("get_session gives the branch a session pushed, never the one it started from",async()=>{
 const cli=new Fake(),m=await connected(cli);
 const start=task=>m.ok("start_session",{repo:"owner/repo",branch:"main",task});
 const branch=async({session_id})=>(await m.ok("get_session",{session_id})).session.branch;
 const idle=async({session_id})=>{while((await m.ok("session_status",{session_id})).state==="working");};
 // Two turns that run at once: the task says which one pushes.
 let release;const gate=new Promise(r=>{release=r;});let threads=0;
 cli.run=async(spec,emit)=>{
  cli.calls.push(spec);emit({type:"thread.started",thread_id:spec.threadId??thread.slice(0,-1)+ ++threads});
  await gate;
  if(spec.prompt.startsWith("push"))cli.remote.set(ownName(spec),"changed");
  emit({type:"item.completed",item:{type:"agent_message",id:"a",text:"Done"}});emit({type:"turn.completed"});
 };
 try{
  const [pushes,reads]=await Promise.all([start("push"),start("read")]);
  assert.deepEqual([await branch(pushes),await branch(reads)],[null,null]);
  release();await idle(pushes);await idle(reads);
  assert.deepEqual(cli.calls.map(ownName).sort(),[pushes,reads].map(s=>"codex/"+s.session_id).sort());
  assert.deepEqual([await branch(pushes),await branch(reads)],["codex/"+pushes.session_id,null]);
  // A follow-up goes as it is, and what it pushes is seen too.
  await m.ok("send_message",{session_id:reads.session_id,message:"now push"});await idle(reads);
  assert.equal(cli.calls.at(-1).prompt,"now push");
  cli.remote.set("codex/"+reads.session_id,"changed");
  assert.equal(await branch(reads),"codex/"+reads.session_id);
 }finally{await m.close();}
});
test("get_session tells nothing pushed from a push that is not known",async()=>{
 const cli=new Fake(),m=await connected(cli);
 try{
  const {session_id}=await m.ok("start_session",{repo:"owner/repo",branch:"main",task:"x"}),own="codex/"+session_id;
  while((await m.ok("session_status",{session_id})).state==="working");
  const see=async push=>{cli.remote.set(own,push);const {branch,pending_note}=(await m.ok("get_session",{session_id})).session;return [branch,pending_note];};
  for(const push of ["none","unchanged"])assert.deepEqual(await see(push),[null,null]);
  assert.deepEqual(cli.from,{base:"main",start:"start of owner/repo main"});
  for(const push of ["pending","unavailable"]){const [branch,note]=await see(push);assert.equal(branch,null);assert.match(note,/not known whether/);assert.ok(note.includes(own));}
  assert.deepEqual((await see("unverified")).map(x=>/could not be verified/.test(x)||x),[own,true]);
  // A failed look keeps what was seen; one that succeeds decides.
  assert.equal((await see("unavailable"))[0],own);assert.deepEqual(await see("unchanged"),[null,null]);
  assert.deepEqual(await see("changed"),[own,null]);assert.deepEqual(await see("none"),[own,null]);
 }finally{await m.close();}
});
test("a branch an earlier version took for pushed is checked again",async()=>{
 const cli=new Fake(),first=new Provider({cli,environments}),s=first.create(environments[0],"old");
 s.threadId=thread;s.pushedBranch="codex/"+s.id;
 const p=new Provider({cli,environments,store:first.store});
 assert.equal(p.detail(s).branch,"codex/"+s.id);
 await p.checkPushed(s);assert.equal(p.detail(s).branch,null);
});

test("interrupt is never acknowledged, and a busy session takes no message",async()=>{
 const cli=new Fake();cli.next="hang";const m=await connected(cli);
 try{
  const {session_id}=await m.ok("start_session",{repo:"owner/repo",task:"long"});
  assert.deepEqual(await m.ok("interrupt_session",{session_id}),{sent:true,acknowledged:false});
  const status=await m.ok("session_status",{session_id});
  assert.equal(status.state,"working");assert.match(status.pending_note,/cannot cancel/);
  assert.equal(m.code(await m.call("send_message",{session_id,message:"stop",interrupt_first:true})),"refused");
  assert.equal(cli.calls.length,1);
 }finally{await m.close();}
});

test("a rename sets the title both doors show, also mid-turn, and says Codex cloud keeps its own",async()=>{
 const cli=new Fake();cli.next="hang";const m=await connected(cli);
 const rpc=async(method,params)=>(await fetch(new URL("/a2a",m.url),{method:"POST",headers:{authorization:"Bearer test-token"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})})).json();
 try{
  const {session_id}=await m.ok("start_session",{repo:"owner/repo",task:"long",title:"First"});
  // By the Cloud thread's id too: the one a session may know itself by.
  assert.deepEqual(await m.ok("rename_session",{session_id:thread,title:" Second "}),{title:"Second"});
  assert.equal((await m.ok("list_sessions")).sessions[0].title,"Second");
  assert.equal((await rpc("sessions/get",{sessionId:session_id})).result.session.title,"Second");
  assert.deepEqual((await rpc("sessions/rename",{sessionId:session_id,title:" Third "})).result,{title:"Third"});
  assert.equal((await m.ok("get_session",{session_id})).session.title,"Third");
  for(const title of ["","  ","two\nlines","x".repeat(201),undefined])assert.equal((await rpc("sessions/rename",{sessionId:session_id,title})).error.code,-32602);
  assert.equal(m.code(await m.call("rename_session",{session_id:session_id.replace(/.$/,c=>c==="0"?"1":"0"),title:"x"})),"not_found");
  assert.equal((await m.ok("get_session",{session_id})).session.title,"Third");
  assert.equal(cli.calls.length,1);
  assert.match((await m.client.listTools()).tools.find(t=>t.name==="rename_session").description,/own page keeps its name/);
 }finally{await m.close();}
});

test("a question is needs_answer, an approval needs_permission",async()=>{
 const cli=new Fake(),m=await connected(cli);
 try{
  for(const [next,state] of [["question","needs_answer"],["permission","needs_permission"]]){
   cli.next=next;
   const {session_id,note}=await m.ok("start_session",{repo:"owner/repo",task:"ask"});
   const status=await m.ok("session_status",{session_id});
   assert.deepEqual([status.state,status.pending_question,status.pending_permission],[state,null,null]);
   assert.match(status.pending_note,/Codex cloud/);assert.equal(note,status.pending_note);
  }
  assert.equal(nativeNeed("Cloud thread x is waiting for approval or user input."),"permission");
  assert.equal(nativeNeed("Cloud thread x is waiting for your answer."),"question");
  assert.equal(nativeNeed("Cloud thread x requires user input."),"question");
  assert.equal(nativeNeed("Cloud thread x failed."),null);
 }finally{await m.close();}
});

test("signed out refuses before anything is recorded; an ambiguous start names its session",async()=>{
 const cli=new Fake(),m=await connected(cli);
 try{
  cli.signedIn=false;
  assert.equal(m.code(await m.call("start_session",{repo:"owner/repo",task:"x"})),"signed_out");
  assert.deepEqual((await m.ok("list_sessions")).sessions,[]);
  assert.equal((await m.ok("login_status")).signed_in,false);
  cli.signedIn=true;cli.next="before-id";
  const failed=await m.call("start_session",{repo:"owner/repo",task:"x"});
  const [session]=(await m.ok("list_sessions")).sessions;
  assert.equal(m.code(failed),"backend");
  assert.ok(failed.content[0].text.startsWith("Session "+session.id+" started"));
  assert.equal(cli.calls.length,1);
 }finally{await m.close();}
});

test("a slow submission answers with a note instead of blocking",async()=>{
 const cli={async auth(){},async planUsage(){return planFixture();},run:()=>new Promise(()=>{})};
 const backend=codexBackend(new Provider({cli,environments}),{startWaitMs:10});
 const started=await backend.start({repos:[{repo:"owner/repo",branch:"main"}],task:"t",title:"t"});
 assert.equal(started.url,"https://chatgpt.com/codex");
 assert.equal((await backend.get(started.sessionId)).session.url,started.url);
 assert.match(started.note,/do not send it again/);
});

test("the sign-in drives codex login, and takes only its own pasted address",async()=>{
 const home=await mkdtemp(join(tmpdir(),"codex-login-"));
 const free=tcp();await new Promise(r=>free.listen(0,"127.0.0.1",r));const {port}=free.address();await new Promise(r=>free.close(r));
 const binary=join(home,"codex");
 await copyFile(new URL("./fake-codex-login.mjs.fixture",import.meta.url),binary);await chmod(binary,0o700);
 await writeFile(join(home,"port"),String(port));
 const signin=new CodexSignIn({cli:new CloudCli({binary,codexHome:home}),port});
 const callback=(code,state="fixture-state")=>`http://localhost:${port}/auth/callback?code=${code}&state=${state}`;
 try{
  await assert.rejects(signin.finish(callback("good-code")),/No sign-in is waiting/);
  assert.equal((await signin.status()).state,"signed_out");
  const started=await signin.start();
  assert.match(started.url,/^https:\/\/auth\.openai\.com\/oauth\/authorize\?/);
  assert.equal((await signin.status()).login_pending,true);
  // PCP shows next to the owner: one line, at most 500 characters.
  assert.match(started.next,/^Sign in [^\n]*127\.0\.0\.1[^\n]*copy that whole address[^\n]*$/);assert.ok(started.next.length<=500);
  for(const wrong of ["good-code",callback("good-code","other"),`http://example.com:${port}/auth/callback?state=fixture-state`,`http://localhost:1/auth/callback?state=fixture-state`,`http://localhost:${port}/shutdown?state=fixture-state`])
   await assert.rejects(signin.finish(wrong),/address|sign-in/);
  await assert.rejects(signin.finish(callback("bad-code")),e=>/did not take/.test(e.message)&&!e.message.includes("bad-code"));
  await signin.start();
  await assert.rejects(signin.finish(callback("exchange-failed")),e=>/OpenAI token exchange failed/.test(e.message)&&!e.message.includes("synthetic-secret-marker"));
  await signin.start();
  assert.deepEqual(await signin.finish(` ${callback("good-code")} `),{signed_in:true,email:null,organization:null});
  assert.equal((await signin.status()).login_pending,false);
  // Signing in again keeps the login on file until the new one is complete.
  const onFile=()=>readFile(join(home,"auth.json"),"utf8");
  await writeFile(join(home,"auth.json"),"first");
  await signin.start();
  assert.equal((await signin.status()).signed_in,true);
  for(const [given,why] of [[callback("exchange-failed"),/token exchange failed/],[callback("bad-code"),/did not take/],[`http://127.0.0.1:${port}/auth/callback?error=access_denied&error_description=synthetic-secret-marker&state=fixture-state`,/without access \(access_denied\).*admin/]]){
   if(!(await signin.status()).login_pending)await signin.start();
   await assert.rejects(signin.finish(given),e=>why.test(e.message)&&!e.message.includes("synthetic-secret-marker"));
   assert.equal(await onFile(),"first");assert.equal((await signin.status()).signed_in,true);
  }
  await signin.start();
  assert.equal((await signin.finish(callback("good-code").replace("http://localhost","127.0.0.1")+"&account=second")).signed_in,true);
  assert.equal(await onFile(),"second");
  assert.deepEqual((await readdir(home)).filter(n=>n.startsWith("signin-")),[]);
 }finally{signin.close();await rm(home,{recursive:true,force:true});}
});

test("a lost turn reads as stalled over MCP, and its session takes a message",async()=>{
 const cli=new Fake();cli.run=async(_spec,emit)=>{emit({type:"thread.started",thread_id:thread});await new Promise(r=>setTimeout(r,200));throw new CliFailure("timeout","too long",true);};
 const m=await connected(cli);
 try{
  const {session_id}=await m.ok("start_session",{repo:"owner/repo",task:"long work",title:"Long"});
  assert.equal((await m.ok("session_status",{session_id})).state,"working");await new Promise(r=>setTimeout(r,400));
  const s=await m.ok("session_status",{session_id});assert.equal(s.state,"stalled");assert.match(s.pending_note,/Once Codex cloud has finished, send a message/);
  delete cli.run;
  await m.ok("send_message",{session_id,message:"how did it end?"});
  const after=await m.ok("session_status",{session_id});assert.equal(after.state,"waiting");assert.equal(after.messages[0].text,"Done: how did it end?");
 }finally{await m.close();}
});

test("a thread busy with another turn refuses the message over MCP, and takes it later",async()=>{
 const cli=new Fake(),m=await connected(cli);
 try{
  const {session_id}=await m.ok("start_session",{repo:"owner/repo",task:"work",title:"Busy"});
  cli.run=async()=>{throw new CliFailure("busy","busy");};
  const r=await m.call("send_message",{session_id,message:"more"});assert.ok(r.isError);assert.match(r.content[0].text,/busy with another turn.*send it again once/);
  assert.equal((await m.ok("session_status",{session_id})).state,"stalled");
  delete cli.run;await m.ok("send_message",{session_id,message:"more"});
  assert.equal((await m.ok("session_status",{session_id})).state,"waiting");
 }finally{await m.close();}
});
