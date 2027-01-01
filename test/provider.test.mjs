import {test,vi} from "vitest";
import {execFileSync} from "node:child_process";
import {planFixture} from "./usage-fixture.mjs";
import assert from "node:assert/strict";
import {Provider,Store,URI} from "../src/provider.mjs";
import {CloudCli,CliFailure,TURN_TIMEOUT_MS,cloudCommand,isolatedEnv,cloudFailureCategory,failureClue,publicDefaultBranch,tokenDefaultBranch,tokenPushState,judgeChange,parsePublicDefaultHead} from "../src/cli.mjs";
import {createServer} from "../src/server.mjs";
const thread="11111111-2222-4333-8444-555555555555";
const environments=[{id:"saved_test",repo:"owner/repo",branch:"main"}];
const meta={repo:"owner/repo",environmentId:"saved_test"};
const message=(messageId,text,opts={})=>({message:{messageId,role:"ROLE_USER",parts:[{text}],...opts},configuration:{returnImmediately:false}});
const start=(id="m",text="do work")=>message(id,text,{metadata:{[URI]:meta}});
class Fake{
 calls=[];signedIn=true;fail=null;authCalls=0;
 async planUsage(){return planFixture();}
 async auth(){this.authCalls++;if(!this.signedIn)throw new CliFailure("auth","signed out");}
 async run(spec,emit){this.calls.push(spec);
   if(this.fail==="before-id")throw new CliFailure("uncertain","transport",true);
   emit({type:"thread.started",thread_id:thread});
   emit({type:"turn.started"});
   if(this.fail==="input")throw new CliFailure("input","native input",true);
   if(this.fail==="missing")return;
   emit({type:"item.completed",item:{type:"agent_message",id:"answer",text:"Done"}});
   emit({type:"item.completed",item:{type:"agent_message",id:"answer",text:"Done"}});
   emit({type:"turn.completed",usage:{input_tokens:1,output_tokens:1}});
 }
}
test("CLI failures have fixed redacted categories, not arbitrary stderr",()=>{
 assert.equal(cloudFailureCategory("Not inside a trusted directory and --skip-git-repo-check was not specified. synthetic-secret-marker"),"Local Git-directory preflight failed");
 assert.equal(cloudFailureCategory("TLS certificate error; synthetic-secret-marker"),"Cloud transport failure");
 assert.equal(cloudFailureCategory("saved environment not found: synthetic-secret-marker"),"Saved environment rejected or unavailable");
 assert.equal(cloudFailureCategory("HTTP 403 synthetic-secret-marker"),"Cloud authentication or access rejected");
 assert.equal(cloudFailureCategory("HTTP 429 synthetic-secret-marker"),"Cloud quota or spend restriction");
 assert.equal(cloudFailureCategory("unexpected arbitrary data synthetic-secret-marker"),"Unclassified CLI failure");
});
test("the log's clue keeps plain words only",()=>{
 assert.equal(failureClue("old line\na\nb\n\x1b[31mError:\x1b[0m the remote refused it, status 409"),"a | b | Error: the remote refused it, status 409");
 const secret=failureClue("Error: user Jane jane@example.test at https://example.test/x?k=1 /data/codex sk-abc123 said \"my private words\" `open\ntoken=hunter now\nauthorization: Bearer abcdef");
 for(const s of ["Jane","jane","example","data","sk-","private","open","hunter","abcdef"])assert.ok(!secret.includes(s),s+" in "+secret);
 assert.equal(failureClue("Error: can't resume 'it's private' here"),"Error: can't resume […] here");
 assert.equal(failureClue(""),"no text");
});
test("explicit Cloud-only argv and credentials excluded",()=>{
 assert.deepEqual(cloudCommand({environmentId:"saved_test"}),["exec","--cloud","--env","saved_test","--skip-git-repo-check","--json","-"]);
 assert.deepEqual(cloudCommand({threadId:thread}),["exec","resume","--cloud","--skip-git-repo-check","--json",thread,"-"]);
 assert.deepEqual(cloudCommand({environmentId:"11111111-2222-4333-8444-555555555555~asenvcfg_fixture"}),["exec","--cloud","--env","11111111-2222-4333-8444-555555555555~asenvcfg_fixture","--skip-git-repo-check","--json","-"]);
 assert.throws(()=>cloudCommand({environmentId:"--bad value"}));assert.throws(()=>cloudCommand({environmentId:"account~--bad"}));assert.throws(()=>cloudCommand({threadId:"--last"}));
 assert.deepEqual(isolatedEnv({PATH:"x",OPENAI_API_KEY:"secret",CODEX_API_KEY:"secret",CODEX_ACCESS_TOKEN:"secret",CODEX_WORKLOAD_IDENTITY_PROVIDER:"secret",HOME:"home"},"dedicated"),{PATH:"x",HOME:"home",CODEX_HOME:"dedicated"});
});
test("start, resume same native thread, event status, task identity and idempotency",async()=>{
 const cli=new Fake(),p=new Provider({cli,environments});
 let a=(await p.rpc("SendMessage",start())).task;
 assert.equal(a.status.state,"TASK_STATE_COMPLETED");assert.equal(a.id,a.contextId+":0");
 assert.equal(a.metadata[URI].start.url,"https://chatgpt.com/local/"+thread);
 assert.equal(a.metadata[URI].start.nativeId,thread);assert.equal(a.artifacts[0].parts[0].text,"Done");
 assert.equal(a.history.filter(m=>m.role==="ROLE_AGENT").length,1);
 let duplicate=(await p.rpc("SendMessage",start())).task;
 assert.equal(duplicate.id,a.id);assert.equal(cli.calls.length,1);
 let b=(await p.rpc("SendMessage",message("m2","continue",{contextId:a.contextId}))).task;
 assert.equal(b.id,a.contextId+":3");assert.equal(cli.calls[1].threadId,thread);
 const observed=await p.rpc("sessions/status",{sessionId:a.contextId});assert.equal(observed._meta["gg.pcp/codex"].freshness,"last_observed");assert.equal(observed.state,"waiting");assert.equal(observed.session.id,a.contextId);assert.equal(observed.recent[0].kind,"result");assert.equal(observed.recent[0].seq,6);
 assert.equal((await p.rpc("sessions/list",{limit:0})).sessions.length,0);
 assert.equal((await p.rpc("ListTasks",{contextId:a.contextId})).tasks.length,2);
});
test("common alias maps to exact account-qualified saved Cloud ID",async()=>{
 const cli=new Fake(),nativeId="11111111-2222-4333-8444-555555555555~asenvcfg_fixture";
 const p=new Provider({cli,environments:[{...environments[0],nativeId}]});
 assert.equal((await p.environmentList(1))[0].id,"saved_test");
 const a=(await p.rpc("SendMessage",start())).task;
 assert.equal(a.metadata[URI].start.environmentId,"saved_test");
 assert.equal(cli.calls[0].environmentId,nativeId);
 await p.rpc("SendMessage",message("m2","continue",{contextId:a.contextId}));
 assert.equal(cli.calls[1].threadId,thread);
 assert.throws(()=>new Provider({cli,environments:[{...environments[0],nativeId:"account~--bad"}]}));
});
test("default project is automatic for an omitted branch",async()=>{
 const cli=new Fake(),p=new Provider({cli,environments});
 const env=await p.resolveEnv({repo:"owner/other"});assert.equal(env.id,"codex_default");
 assert.equal(env.branch,undefined);assert.equal((await p.resolveEnv({repo:"owner/repo"})).id,"saved_test");
 for(const branch of ["main","feature"])await assert.rejects(p.resolveEnv({repo:"owner/other",branch}),/could not be verified/);
 await assert.rejects(p.resolveEnv({repo:"owner/other",environmentId:"unknown"}),/No saved Cloud environment of that id/);
 const a=(await p.rpc("SendMessage",message("default","task",{metadata:{[URI]:{repo:"owner/other"}}}))).task;
 assert.equal(a.status.state,"TASK_STATE_COMPLETED");assert.equal(cli.calls[0].projectRepo,"owner/other");assert.equal(cli.calls[0].environmentId,undefined);
 assert.deepEqual(cloudCommand({projectRepo:"owner/other"}),["exec","--cloud","--skip-git-repo-check","--json","-"]);
 assert.throws(()=>cloudCommand({projectRepo:"owner/../bad"}));
 assert.deepEqual(cloudCommand({noRepo:true}),["exec","--cloud","--skip-git-repo-check","--json","-"]);
 assert.throws(()=>cloudCommand({}));
});

test("explicit default is checked exactly, rejected on mismatch or unverified",async()=>{
 const cli=new Fake(),p=new Provider({cli,environments});
 const checked=[];cli.defaultBranch=async repo=>{checked.push(repo);return repo.toLowerCase()==="badpirate/badcam"?{branch:"master"}:{reason:"denied"};};
 assert.equal((await p.resolveEnv({repo:"owner/repo",branch:"main"})).id,"saved_test");assert.equal(checked.length,0);
 const accepted=await p.resolveEnv({repo:"BadPirate/badcam",branch:"master"});
 assert.equal(accepted.projectDefaultVerified,true);assert.equal(accepted.branch,"master");
 for(const branch of ["main","Master","feature"])await assert.rejects(p.resolveEnv({repo:"BadPirate/badcam",branch}),/not the repository's default branch/);
 await assert.rejects(p.resolveEnv({repo:"owner/private",branch:"master"}),/could not be verified.*no access/);
 await assert.rejects(p.resolveEnv({repo:"BadPirate/badcam",branch:"master",environmentId:"unknown"}),/No saved Cloud environment of that id/);
 const task=(await p.rpc("SendMessage",message("verified-public","task",{metadata:{[URI]:{repo:"badpirate/BADCAM",branch:"master"}}}))).task;
 assert.equal(task.status.state,"TASK_STATE_COMPLETED");assert.equal(cli.calls[0].projectRepo,"badpirate/BADCAM");assert.equal(cli.calls[0].environmentId,undefined);assert.match(task.metadata[URI].start.note,/not branch-pinned/);
});
test("public forge probe uses only exact canonical HTTPS, no credentials or git redirects",async()=>{
 const value="ref: refs/heads/master\tHEAD\n"+"a".repeat(40)+"\tHEAD\n";
 assert.equal(parsePublicDefaultHead(value),"master");
 for(const bad of ["ref: refs/heads/main\tOTHER\n",value+"unexpected", "ref: refs/heads/../bad\tHEAD\n"+"a".repeat(40)+"\tHEAD\n"])assert.equal(parsePublicDefaultHead(bad),null);
 let ran=0;
 const run=(cmd,args,opts,done)=>{ran++;assert.equal(cmd,"git");assert.equal(args.at(-2),"https://github.com/badpirate/badcam");assert.equal(args.at(-1),"HEAD");assert.ok(args.includes("http.followRedirects=false"));assert.equal(opts.env.GIT_TERMINAL_PROMPT,"0");assert.equal(opts.env.GIT_CONFIG_GLOBAL,"/dev/null");assert.equal(opts.env.GITHUB_TOKEN,undefined);assert.equal(opts.env.GIT_ASKPASS,"/bin/false");assert.equal(opts.timeout,10000);assert.equal(opts.maxBuffer,16384);done(null,value);};
 assert.equal(await publicDefaultBranch("BadPirate/BADCAM",{PATH:"/usr/bin",GITHUB_TOKEN:"fixture"},run),"master");
 assert.equal(await publicDefaultBranch("owner/../../bad",{},run),null);assert.equal(ran,1);
 assert.equal(await publicDefaultBranch("owner/private",{},(_c,_a,_o,done)=>done(Error("private"))),null);
});
test("private default is read from GitHub's metadata with the token, and nothing of it leaks",async()=>{
 const token="fixture-github-token";let asked;
 const answer=(status,body,headers={})=>async(url,opts)=>{asked={url,opts};return new Response(status===200?JSON.stringify(body):"private words",{status,headers});};
 const repo={full_name:"Owner/Private",default_branch:"trunk"};
 assert.deepEqual(await tokenDefaultBranch("owner/private",token,answer(200,repo)),{branch:"trunk"});
 assert.equal(asked.url,"https://api.github.com/repos/owner/private");assert.equal(asked.opts.headers.authorization,"Bearer "+token);assert.equal(asked.opts.redirect,"manual");assert.ok(asked.opts.signal);
 for(const status of [301,401,403,404])assert.deepEqual(await tokenDefaultBranch("owner/private",token,answer(status)),{reason:"denied"});
 assert.deepEqual(await tokenDefaultBranch("owner/private",token,answer(403,null,{"x-ratelimit-remaining":"0"})),{reason:"unavailable"});
 for(const run of [answer(500),answer(429),answer(200,{...repo,full_name:"owner/other"}),answer(200,{full_name:"owner/private"}),async()=>{throw Error(token);}])assert.deepEqual(await tokenDefaultBranch("owner/private",token,run),{reason:"unavailable"});
 asked=null;assert.deepEqual(await tokenDefaultBranch("owner/../../user",token,answer(200,repo)),{reason:"denied"});assert.equal(asked,null);
 const cli=new CloudCli({codexHome:"/tmp/home",env:{PATH:"/usr/bin",SESSIONS_GITHUB_TOKEN:token},githubToken:token});
 assert.ok(!JSON.stringify(cli).includes(token));
});
test("a private default goes from the CLI's lookup to a start; the token is asked only when the public lookup fails",async()=>{
 const fs=await import("node:fs/promises"),os=await import("node:os"),path=await import("node:path");
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),"codex-lookup-fixture-"));const real=globalThis.fetch;
 try{
  // A git that finds only owner/open in public.
  await fs.writeFile(path.join(directory,"git"),"#!/bin/sh\ncase \"$*\" in *owner/open*) printf 'ref: refs/heads/main\\tHEAD\\n"+"a".repeat(40)+"\\tHEAD\\n';; *) exit 128;; esac\n",{mode:0o700});
  const asked=[];globalThis.fetch=async url=>{asked.push(url);return Response.json({full_name:"owner/private",default_branch:"main"});};
  const options={codexHome:directory,env:{PATH:directory+":/usr/bin:/bin"}};
  const cli=new CloudCli({...options,githubToken:" fixture\n"});
  assert.deepEqual(await cli.defaultBranch("owner/open"),{branch:"main"});assert.equal(asked.length,0);
  assert.deepEqual(await cli.defaultBranch("owner/private"),{branch:"main"});assert.equal(asked.length,1);
  assert.deepEqual(await new CloudCli(options).defaultBranch("owner/private"),{reason:"no_token"});assert.equal(asked.length,1);
 }finally{globalThis.fetch=real;await fs.rm(directory,{recursive:true,force:true});}
});
const sha=c=>c.repeat(40);
test("a change is what the branch has beyond the start branch, as it was and as it is",async()=>{
 const diffs={"new>work":[1,2],"start>work":[3,4],"start>empty":[1,0],"new>empty":[1,0],"new>start":[0,0],"new>merged":[0,0],"start>merged":[2,3],"new>new":[0,0],"start>new":[2,3]};
 const asked=[],judge=(head,start="start",base="new")=>judgeChange({start,base,head},async(a,b)=>{asked.push(a+">"+b);const d=diffs[a+">"+b];return d?{commits:d[0],files:d[1]}:null;});
 assert.equal(await judge("start"),"unchanged");assert.equal(asked.length,0);
 assert.equal(await judge("work"),"changed");assert.equal(asked.length,1);
 assert.equal(await judge("empty"),"unchanged");
 // The start branch did not move: one comparison is enough.
 asked.length=0;assert.equal(await judge("empty","start","start"),"unchanged");assert.equal(asked.length,1);
 // Merged already, or never more than a newer start branch: not known, so not called unchanged.
 for(const head of ["merged","new"])assert.equal(await judge(head),"unverified");
 // Unknown commits, or comparisons that fail.
 assert.equal(await judge("work",null),"changed");
 assert.equal(await judge("start",null),"unverified");assert.equal(await judge("work","start",null),"unverified");assert.equal(await judge("other"),"unverified");
});
test("a pushed branch is compared in public first, then with the token",async()=>{
 const fs=await import("node:fs/promises"),os=await import("node:os"),path=await import("node:path");
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),"codex-branch-fixture-"));const real=globalThis.fetch;
 try{
  // A git that reads only owner/open: its default is at a, codex/same too, codex/there at b.
  await fs.writeFile(path.join(directory,"git"),`#!/bin/sh
case "$*" in *owner/open*) ;; *) exit 128;; esac
printf '${sha("a")}\\tHEAD\\n${sha("a")}\\trefs/heads/main\\n'
case "$*" in *refs/heads/codex/same*) printf '${sha("a")}\\trefs/heads/codex/same\\n';; *refs/heads/codex/there*) printf '${sha("b")}\\trefs/heads/codex/there\\n';; esac
`,{mode:0o700});
  let asked=[],limited=false;
  globalThis.fetch=async(url,{headers})=>{
   asked.push([url.replace("https://api.github.com/repos/",""),headers.authorization??null]);
   if(limited&&!headers.authorization)return new Response("",{status:403});
   if(url.includes("/compare/"))return Response.json({ahead_by:1,files:[{}]});
   if(url.includes("/branches/"))return Response.json({commit:{sha:sha(url.endsWith("main")?"a":"b")}});
   return Response.json({full_name:"owner/private",default_branch:"main"});
  };
  const options={codexHome:directory,env:{PATH:directory+":/usr/bin:/bin"}},cli=new CloudCli({...options,githubToken:"fixture"}),open=new CloudCli(options);
  assert.deepEqual([await cli.startCommit("owner/open"),await cli.startCommit("owner/open","main"),await cli.startCommit("owner/open","gone")],[sha("a"),sha("a"),null]);
  const from={start:sha("a")};
  assert.deepEqual([await cli.pushState("owner/open","codex/other",from),await cli.pushState("owner/open","codex/same",from)],["none","unchanged"]);assert.equal(asked.length,0);
  const compare="owner/open/compare/"+sha("a")+"..."+sha("b")+"?per_page=1";
  assert.equal(await cli.pushState("owner/open","codex/there",{...from,base:"main"}),"changed");assert.deepEqual(asked,[[compare,null]]);
  // Out of GitHub's anonymous allowance: the token, or else not known.
  limited=true;asked=[];
  assert.equal(await cli.pushState("owner/open","codex/there",from),"changed");assert.deepEqual(asked,[[compare,null],[compare,"Bearer fixture"]]);
  assert.equal(await open.pushState("owner/open","codex/there",from),"unverified");
  asked=[];
  assert.equal(await cli.startCommit("owner/private"),sha("a"));assert.equal(await cli.pushState("owner/private","codex/there",from),"changed");
  assert.ok(asked.every(([,auth])=>auth==="Bearer fixture"));
  asked=[];assert.deepEqual([await open.startCommit("owner/private"),await open.pushState("owner/private","codex/there",from)],[null,"unavailable"]);assert.equal(asked.length,0);
 }finally{globalThis.fetch=real;await fs.rm(directory,{recursive:true,force:true});}
});
test("a missing branch is one only to a token that reads the start branch",async()=>{
 const state=answers=>tokenPushState("owner/private","codex/x",{base:"main",start:sha("a")},"fixture",async url=>answers[Object.keys(answers).find(k=>url.includes(k))]());
 const at=c=>()=>Response.json({commit:{sha:sha(c)}}),no=status=>()=>new Response("",{status});
 assert.equal(await state({"codex%2Fx":no(404),"/branches/main":at("a")}),"none");
 assert.equal(await state({"codex%2Fx":no(404),"/branches/main":no(404),"/events":()=>Response.json([])}),"pending");
 assert.equal(await state({"codex%2Fx":at("a"),"/branches/main":at("a")}),"unchanged");
 assert.equal(await state({"codex%2Fx":at("b"),"/branches/main":at("a"),"/compare/":no(500)}),"unverified");
});
test("a Metadata-only token sees that a branch was pushed in the events, never that nothing was",async()=>{
 const urls=[],github=events=>async(url,opts)=>{urls.push(url);assert.equal(opts.headers.authorization,"Bearer fixture");return url.includes("/branches/")?new Response("",{status:403}):events;};
 const state=events=>tokenPushState("owner/private","codex/x",{base:"main"},"fixture",github(events));
 const push={type:"PushEvent",payload:{ref:"refs/heads/codex/x"}},ref=(type,name="codex/x",ref_type="branch")=>({type,payload:{ref:name,ref_type}});
 assert.equal(await state(Response.json([{type:"WatchEvent",payload:{}},push])),"unverified");
 assert.deepEqual(urls,["https://api.github.com/repos/owner/private/branches/codex%2Fx","https://api.github.com/repos/owner/private/events?per_page=100"]);
 assert.equal(await state(Response.json([ref("CreateEvent")])),"unverified");
 for(const events of [[],[ref("CreateEvent","codex/y"),ref("CreateEvent","codex/x","tag")],[ref("DeleteEvent"),push]])assert.equal(await state(Response.json(events)),"pending");
 // Not in the order they happened.
 assert.equal(await state(Response.json([{...push,created_at:"2026-01-01T00:00:00Z"},{...ref("DeleteEvent"),created_at:"2026-01-02T00:00:00Z"}])),"pending");
 assert.equal(await state(new Response("",{status:404})),"unavailable");
 assert.equal(await tokenPushState("owner/private","codex/x",{},"fixture",async()=>{throw Error("down");}),"unavailable");
});
test("a message repeated while its default branch is looked up starts one session",async()=>{
 const cli=new Fake(),p=new Provider({cli,environments});
 cli.defaultBranch=async()=>{await new Promise(r=>setTimeout(r,10));return {branch:"main"};};
 const request=message("twice","task",{metadata:{[URI]:{repo:"owner/private",branch:"main"}}});
 const [a,b]=await Promise.all([p.rpc("SendMessage",request),p.rpc("SendMessage",request)]);
 assert.equal(a.task.id,b.task.id);assert.equal(cli.calls.length,1);
 const held=(await p.rpc("SendMessage",message("held","original"))).task;
 const reply=message("reply","owner/private@main",{taskId:held.id});
 const [c,d]=await Promise.all([p.rpc("SendMessage",reply),p.rpc("SendMessage",reply)]);
 assert.equal(c.task.status.state,"TASK_STATE_COMPLETED");assert.equal(d.task.id,c.task.id);assert.equal(cli.calls.length,2);
});
test("missing repo asks then uses exact allowlisted environment; unsupported fields refused",async()=>{
 const cli=new Fake(),p=new Provider({cli,environments});
 let a=(await p.rpc("SendMessage",message("m","original work"))).task;
 assert.equal(a.status.state,"TASK_STATE_INPUT_REQUIRED");assert.equal(cli.calls.length,0);
 let b=(await p.rpc("SendMessage",message("m2","owner/repo",{taskId:a.id}))).task;
 assert.equal(b.id,a.id);assert.ok(cli.calls[0].prompt.startsWith("original work\n\n---\n"));
 await assert.rejects(p.rpc("SendMessage",message("m3","task",{metadata:{[URI]:{repo:"owner/repo",branch:"other"}}})),/could not be verified/);
 await assert.rejects(p.rpc("SendMessage",message("m4","task",{metadata:{[URI]:{repo:"owner/repo",connectors:true}}})),/connectors/);
 assert.equal(cli.calls.length,1);
});
test("A2A usage admission failure records no Cloud submission and never auto-replays",async()=>{
 const cli=new Fake(),p=new Provider({cli,environments});
 cli.planUsage=async()=>{throw Error("synthetic secret");};
 const denied=(await p.rpc("SendMessage",start("denied","start"))).task;
 assert.equal(denied.status.state,"TASK_STATE_FAILED");assert.match(denied.status.message.parts[0].text,/Nothing was submitted/);
 assert.equal(cli.calls.length,0);assert.doesNotMatch(JSON.stringify(denied),/synthetic secret/);
 cli.planUsage=async()=>planFixture();
 assert.equal((await p.rpc("SendMessage",start("denied","start"))).task.id,denied.id);assert.equal(cli.calls.length,0);
 const a=(await p.rpc("SendMessage",start("allowed","start"))).task;
 assert.equal(a.status.state,"TASK_STATE_COMPLETED");assert.equal(cli.calls.length,1);
 cli.planUsage=async()=>{const p=planFixture();p.five_hour.used_percent=100;return p;};
 const request=message("denied-followup","resume",{contextId:a.contextId});
 const deniedFollowup=(await p.rpc("SendMessage",request)).task;assert.equal(deniedFollowup.status.state,"TASK_STATE_FAILED");assert.equal(cli.calls.length,1);
 cli.planUsage=async()=>planFixture();
 assert.equal((await p.rpc("SendMessage",request)).task.id,deniedFollowup.id);assert.equal(cli.calls.length,1);
 const resumed=(await p.rpc("SendMessage",message("new-followup","resume",{contextId:a.contextId}))).task;
 assert.equal(resumed.status.state,"TASK_STATE_COMPLETED");assert.equal(cli.calls.length,2);assert.equal(cli.calls[1].threadId,thread);assert.notEqual(resumed.id,deniedFollowup.id);
});
test("auth-required safely retries same request only after sign-in",async()=>{
 const cli=new Fake();cli.signedIn=false;const p=new Provider({cli,environments});
 let a=(await p.rpc("SendMessage",start())).task;assert.equal(a.status.state,"TASK_STATE_AUTH_REQUIRED");assert.equal(cli.calls.length,0);
 cli.signedIn=true;let b=(await p.rpc("SendMessage",start())).task;assert.equal(a.id,b.id);assert.equal(b.status.state,"TASK_STATE_COMPLETED");assert.equal(cli.calls.length,1);
});
test("uncertain launch, native approval, completion without reply are never retried",async()=>{
 for(const failure of ["before-id","input","missing"]){
  const cli=new Fake();cli.fail=failure;const p=new Provider({cli,environments});
  const a=(await p.rpc("SendMessage",start())).task;
  assert.equal(a.status.state,"TASK_STATE_INPUT_REQUIRED");assert.equal(cli.calls.length,1);
  const duplicate=(await p.rpc("SendMessage",start())).task;assert.equal(duplicate.id,a.id);assert.equal(cli.calls.length,1);
  await assert.rejects(p.rpc("SendMessage",message("m2","retry",{taskId:a.id})),/cannot accept/);
  await assert.rejects(p.rpc("SendMessage",message("m3","retry",{contextId:a.contextId})),/not confirmed/);
 }
});
test("restart reconciles active task conservatively, preserves persisted messages",async()=>{
 const store=new Store();const cli=new Fake();
 let release;cli.run=async()=>new Promise(r=>release=r);
 const p=new Provider({cli,environments,store});let params=start();params.configuration.returnImmediately=true;
 const {task}=await p.rpc("SendMessage",params);
 await new Promise(r=>setImmediate(r));
 const persisted=structuredClone(store.data), newStore=new Store();newStore.data=persisted;
 const newCli=new Fake(),p2=new Provider({cli:newCli,environments,store:newStore});
 const v=await p2.rpc("GetTask",{id:task.id});assert.equal(v.status.state,"TASK_STATE_INPUT_REQUIRED");
 await p2.rpc("SendMessage",params);assert.equal(newCli.calls.length,0);
 release();
});
/** The store as the next start of the service reads it. */
const reopened=store=>{const next=new Store();next.data=structuredClone(store.data);return next;};
const at=async(p,id)=>{const r=await p.rpc("sessions/status",{sessionId:id});return [r.state,r.pendingNote];};
/** A turn that runs on Cloud when the service stops. */
async function interrupted(run){
 const store=new Store(),cli=new Fake();cli.run=run;
 const p=new Provider({cli,environments,store}),params=start();params.configuration.returnImmediately=true;
 const {task}=await p.rpc("SendMessage",params);await new Promise(r=>setTimeout(r,5));
 return {store,task,id:task.contextId};
}
const running=async(_spec,emit)=>{emit({type:"thread.started",thread_id:thread});emit({type:"item.completed",item:{type:"agent_message",id:"first",text:"Working on it"}});return new Promise(()=>{});};
test("a turn lost to a restart is stalled, and its session goes on in the same thread",async()=>{
 const {store,task,id}=await interrupted(running);
 const cli=new Fake(),p=new Provider({cli,environments,store:reopened(store)});
 let [state,note]=await at(p,id);assert.equal(state,"stalled");assert.match(note,/restarted while the turn ran.*send a message/);
 assert.equal((await p.rpc("sessions/get",{sessionId:id})).session.connectionStatus,"disconnected");
 assert.equal(cli.calls.length,0);
 const next=(await p.rpc("SendMessage",message("m2","how did it end?",{contextId:id}))).task;
 assert.equal(next.status.state,"TASK_STATE_COMPLETED");assert.equal(cli.calls.length,1);assert.equal(cli.calls[0].threadId,thread);
 assert.equal((await at(p,id))[0],"waiting");
 // The lost turn keeps its own task and what was heard of it.
 assert.notEqual(next.id,task.id);assert.match(JSON.stringify(await p.rpc("GetTask",{id:task.id})),/Working on it/);
});
test("a message Cloud does not take after a lost turn can be tried again",async()=>{
 const {store,id}=await interrupted(running);
 const cli=new Fake(),p=new Provider({cli,environments,store:reopened(store)});
 cli.fail="before-id";await p.rpc("SendMessage",message("m2","go on",{contextId:id}));
 let [state,note]=await at(p,id);assert.equal(state,"stalled");assert.match(note,/may still be busy/);
 // Also with a refusal in between, which submits nothing.
 cli.planUsage=async()=>{throw Error("no");};await p.rpc("SendMessage",message("m3","go on",{contextId:id}));delete cli.planUsage;
 await p.rpc("SendMessage",message("m4","go on",{contextId:id}));assert.equal((await at(p,id))[0],"stalled");
 cli.fail=null;await p.rpc("SendMessage",message("m5","go on",{contextId:id}));assert.equal((await at(p,id))[0],"waiting");
});
test("a restart before the submission, or before Cloud named the thread, says so",async()=>{
 const unnamed=await interrupted(()=>new Promise(()=>{}));
 let p=new Provider({cli:new Fake(),environments,store:reopened(unnamed.store)});
 let [state,note]=await at(p,unnamed.id);assert.equal(state,"stalled");assert.match(note,/cannot go on/);
 await assert.rejects(p.rpc("SendMessage",message("m2","go on",{contextId:unnamed.id})),/cannot go on/);
 // Stopped during the checks: a first turn, and a later one.
 const store=new Store(),cli=new Fake(),before=new Provider({cli,environments,store});
 const {task}=await before.rpc("SendMessage",start());cli.auth=()=>new Promise(()=>{});
 for(const params of [message("m2","go on",{contextId:task.contextId}),start("other")])await before.rpc("SendMessage",{...params,configuration:{returnImmediately:true}});
 const first=Object.keys(store.data.sessions).find(x=>x!==task.contextId);
 p=new Provider({cli:new Fake(),environments,store:reopened(store)});
 [state,note]=await at(p,first);assert.equal(state,"stalled");assert.match(note,/nothing was\. Start a new session/);
 [state,note]=await at(p,task.contextId);assert.equal(state,"stalled");assert.match(note,/nothing was\. Send it again/);
 assert.equal((await p.rpc("SendMessage",message("m3","go on",{contextId:task.contextId}))).task.status.state,"TASK_STATE_COMPLETED");
});
test("a session an earlier version locked at a restart takes a message again; other uncertain ones do not",async()=>{
 const {store,id}=await interrupted(running);
 const [t]=Object.values(store.data.tasks);t.wait="uncertain";
 const text=words=>{t.status={state:"TASK_STATE_INPUT_REQUIRED",message:{parts:[{text:words}]}};return new Provider({cli:new Fake(),environments,store:reopened(store)});};
 assert.equal((await at(text("Cloud work may be submitted or incomplete."),id))[0],"unknown");
 const p=text("Provider restarted while Cloud work may have been submitted. Inspect the native Cloud thread; no retry will be attempted.");
 assert.equal((await at(p,id))[0],"stalled");
 assert.equal((await p.rpc("SendMessage",message("m2","go on",{contextId:id}))).task.status.state,"TASK_STATE_COMPLETED");
});
test("a later message that fails leaves its session stalled, and nothing is sent again by itself",async()=>{
 const cli=new Fake(),p=new Provider({cli,environments});const {task}=await p.rpc("SendMessage",start()),id=task.contextId;
 for(const [i,fail] of ["before-id","missing"].entries()){
  cli.fail=fail;const failed=message("f"+i,"go on",{contextId:id});await p.rpc("SendMessage",failed);
  const [state,note]=await at(p,id);assert.equal(state,"stalled");assert.match(note,/may have been submitted.*send a message/);
  const calls=cli.calls.length;await p.rpc("SendMessage",failed);assert.equal(cli.calls.length,calls);
  cli.fail=null;assert.equal((await p.rpc("SendMessage",message("g"+i,"go on",{contextId:id}))).task.status.state,"TASK_STATE_COMPLETED");
 }
 // A login that could not be checked: nothing was submitted.
 const auth=cli.auth;cli.auth=async()=>{throw new CliFailure("unavailable","timed out");};
 const calls=cli.calls.length,unsent=(await p.rpc("SendMessage",message("l","go on",{contextId:id}))).task;assert.equal(unsent.status.state,"TASK_STATE_FAILED");
 const [state,note]=await at(p,id);assert.equal(state,"stalled");assert.match(note,/login could not be checked.*Send it again/);assert.equal(cli.calls.length,calls);
 cli.auth=auth;const next=(await p.rpc("SendMessage",message("l2","go on",{contextId:id}))).task;assert.equal(next.status.state,"TASK_STATE_COMPLETED");assert.notEqual(next.id,unsent.id);
 // A prompt only Codex Cloud can answer still holds the session.
 cli.fail="input";await p.rpc("SendMessage",message("n","go on",{contextId:id}));assert.equal((await at(p,id))[0],"needs_permission");
});
test("a session an earlier version locked at a failed later message is released at the start",async()=>{
 for(const [was,says] of [["TASK_STATE_INPUT_REQUIRED",/may have been submitted/],["TASK_STATE_FAILED",/was not submitted/]]){
  const store=new Store(),p=new Provider({cli:new Fake(),environments,store}),id=(await p.rpc("SendMessage",start())).task.contextId;
  const later=(await p.rpc("SendMessage",message("m2","go on",{contextId:id}))).task,t=store.data.tasks[later.id],s=store.data.sessions[id];
  // As that version left it.
  Object.assign(t,{wait:"uncertain",diagnostic:"Unclassified CLI failure",status:{state:was}});s.lastEnd=3;
  const cli=new Fake(),next=new Provider({cli,environments,store:reopened(store)});
  const [state,note]=await at(next,id);assert.equal(state,"stalled");assert.match(note,says);assert.equal(cli.calls.length,0);
  const after=(await next.rpc("SendMessage",message("m3","go on",{contextId:id}))).task;assert.equal(after.status.state,"TASK_STATE_COMPLETED");assert.notEqual(after.id,later.id);
 }
});
test("HTTP agent card, authenticated A2A RPC endpoints, honest capabilities",async()=>{
 const p=new Provider({cli:new Fake(),environments});
 const server=createServer({provider:p,token:"test-token",publicUrl:"http://example.test/a2a"});
 await new Promise(r=>server.listen(0,"127.0.0.1",r));const url="http://127.0.0.1:"+server.address().port;
 try{
  const c=await (await fetch(url+"/.well-known/agent-card.json")).json();assert.deepEqual(c.capabilities.extensions[0].params.methods,["sessions/list","sessions/get","sessions/status","sessions/interrupt","sessions/rename","environments/list","usage/plan"]);assert.equal(c.capabilities.streaming,true);
  const body=JSON.stringify({jsonrpc:"2.0",id:1,method:"SendMessage",params:start()});
  assert.equal((await fetch(url+"/a2a",{method:"POST",body})).status,401);
  const response=await (await fetch(url+"/a2a",{method:"POST",headers:{authorization:"Bearer test-token","a2a-version":"1.0"},body})).json();
  assert.equal(response.result.task.status.state,"TASK_STATE_COMPLETED");
  assert.equal((await p.rpc("usage/get")).fiveHour.usedPercent,12);assert.equal((await p.rpc("usage/plan")).weekly[0].key,"seven_day");
  await assert.rejects(p.rpc("environments/create"),/not managed over A2A.*create_environment/);
  await assert.rejects(p.rpc("CancelTask"),/not supported/);
  await assert.rejects(p.rpc("sessions/get",{sessionId:"__proto__"}),/not found/);
 }finally{await new Promise(r=>server.close(r));}
});
test("process-level fake executable verifies JSONL, stdin, native handoff and uncertain failures",async()=>{
 const fs=await import("node:fs/promises"),os=await import("node:os"),path=await import("node:path");
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),"codex-cloud-fixture-"));
 try{
  const binary=path.join(directory,"fake-codex");
  await fs.copyFile(new URL("./fake-codex.mjs.fixture",import.meta.url),binary);await fs.chmod(binary,0o700);
  const cli=new CloudCli({binary,cwd:directory,codexHome:path.join(directory,"home"),env:{...process.env,OPENAI_API_KEY:"fake-key",CODEX_API_KEY:"fake-key"},timeoutMs:10000});
  cli.startCommit=async()=>null; // no real GitHub
  const p=new Provider({cli,environments});
  const a=(await p.rpc("SendMessage",start("real-fixture","hello"))).task;assert.equal(a.status.state,"TASK_STATE_COMPLETED");assert.equal(a.artifacts[0].parts[0].text,"Result: hello");
  const b=(await p.rpc("SendMessage",message("r","resume",{contextId:a.contextId}))).task;assert.equal(b.artifacts[0].parts[0].text,"Result: resume");
  // A turn that runs on ChatGPT's own page, said on stderr or in the event stream; then it has finished.
  for(const busy of ["busy","busy-event"]){
   await p.rpc("SendMessage",message(busy,busy,{contextId:a.contextId}));
   const held=await p.rpc("sessions/status",{sessionId:a.contextId});assert.equal(held.state,"stalled");assert.match(held.pendingNote,/busy with another turn.*send it again once/);
   assert.equal((await p.rpc("SendMessage",message(busy+"-after","resume",{contextId:a.contextId}))).task.artifacts[0].parts[0].text,"Result: resume");
  }
  const log=vi.spyOn(console,"error").mockImplementation(()=>{});
  try{
   const odd=(await p.rpc("SendMessage",message("odd","odd",{contextId:a.contextId}))).task;
   assert.deepEqual(log.mock.calls,[["Codex CLI failed for a reason this service does not know (thread "+thread+", exit 1), redacted: Error: widget stopped for […]"]]);
   assert.doesNotMatch(JSON.stringify(odd),/widget/);
  }finally{log.mockRestore();}
  const long="x".repeat(64000);
  assert.equal((await p.rpc("SendMessage",start("long-fixture",long))).task.artifacts[0].parts[0].text,"Result: "+long);
  await assert.rejects(cli.run({environmentId:"saved_test",prompt:"git-preflight"},()=>assert.fail("preflight returned a Cloud event")),error=>{
   assert.equal(error.diagnostic,"Local Git-directory preflight failed");
   assert.equal(error.uncertain,true);
   assert.doesNotMatch(error.message,/synthetic-secret-marker/);
   return true;
  });
  await cli.run({projectRepo:"owner/other",prompt:"check-default-project"},()=>{});
  // Also where the service itself runs in a checkout, whose origin the CLI would take.
  const checkout=path.join(directory,"checkout");execFileSync("git",["init","--quiet",checkout]);execFileSync("git",["-C",checkout,"remote","add","origin","https://github.com/owner/other"]);
  const own=cli.cwd;cli.cwd=checkout;await cli.run({noRepo:true,prompt:"check-no-project"},()=>{});cli.cwd=own;
  const c=(await p.rpc("SendMessage",start("native-fixture","native"))).task;assert.equal(c.status.state,"TASK_STATE_INPUT_REQUIRED");assert.equal(c.metadata[URI].start.nativeId,thread);
  const d=(await p.rpc("SendMessage",start("uncertain-fixture","uncertain"))).task;assert.equal(d.status.state,"TASK_STATE_INPUT_REQUIRED");assert.equal(d.metadata[URI].start.nativeId,thread);
  const e=(await p.rpc("SendMessage",start("bad-fixture","bad"))).task;assert.equal(e.status.state,"TASK_STATE_INPUT_REQUIRED");
  // A turn past the limit, which by default is longer than a client waits.
  assert.equal(new CloudCli({codexHome:directory}).timeoutMs,TURN_TIMEOUT_MS);assert.equal(TURN_TIMEOUT_MS,12*60*60*1000);
  cli.timeoutMs=1500;
  const f=(await p.rpc("SendMessage",start("long-turn","hang"))).task;
  const late=await p.rpc("sessions/status",{sessionId:f.contextId});assert.equal(late.state,"stalled");assert.match(late.pendingNote,/longer than this service follows one/);
  cli.timeoutMs=10000;
  assert.equal((await p.rpc("SendMessage",message("after-long","and now?",{contextId:f.contextId}))).task.artifacts[0].parts[0].text,"Result: and now?");
 }finally{await fs.rm(directory,{recursive:true,force:true});}
});

test("SSE yields task, assistant message, artifact, terminal status; reconnect does not resubmit",async()=>{
 const cli=new Fake();
 const old=cli.run.bind(cli);cli.run=async(...args)=>{await new Promise(r=>setTimeout(r,50));return old(...args)};
 const p=new Provider({cli,environments});
 const server=createServer({provider:p,token:"test-token",publicUrl:"http://example.test/a2a"});
 await new Promise(r=>server.listen(0,"127.0.0.1",r));const url="http://127.0.0.1:"+server.address().port;
 const call=(method,params)=>fetch(url+"/a2a",{method:"POST",headers:{authorization:"Bearer test-token","a2a-version":"1.0"},body:JSON.stringify({jsonrpc:"2.0",id:9,method,params})});
 try{
  const response=await call("SendStreamingMessage",start("stream"));
  assert.match(response.headers.get("content-type"),/text\/event-stream/);
  const events=(await response.text()).split("\n\n").filter(x=>x.startsWith("data: ")).map(x=>JSON.parse(x.slice(6)).result);
  const id=events[0].task.id;assert.ok(["TASK_STATE_WORKING","TASK_STATE_SUBMITTED"].includes(events[0].task.status.state));
  assert.ok(events.some(e=>e.message?.role==="ROLE_AGENT"));
  assert.ok(events.some(e=>e.artifactUpdate?.lastChunk===true));
  assert.equal(events.at(-1).statusUpdate.status.state,"TASK_STATE_COMPLETED");
  const reconnect=await call("SubscribeToTask",{id});assert.match(await reconnect.text(),/TASK_STATE_COMPLETED/);assert.equal(cli.calls.length,1);
 }finally{await new Promise(r=>server.close(r));}
});
