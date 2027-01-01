import assert from "node:assert/strict";
import {chmod,copyFile,mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {test} from "vitest";
import {codexBackend} from "../src/backend.mjs";
import {CliFailure,CloudCli,cloudFailureCategory} from "../src/cli.mjs";
import {Provider,Store} from "../src/provider.mjs";
import {Waker,GRACE_MS,PAUSE_MS,STALE_MS} from "../src/wake.mjs";

const MINUTE=60000,HOUR=60*MINUTE;
const environments=[{id:"saved_test",repo:"owner/repo",branch:"main"}];
const usage=(five,week,reset=Date.now()+HOUR,weekReset=Date.now()+48*HOUR)=>({five_hour:{key:"five_hour",label:"5-hour",used_percent:five,resets_at:new Date(reset).toISOString()},weekly:[{key:"seven_day",label:"Weekly",used_percent:week,resets_at:new Date(weekReset).toISOString()}],extra_usage:{enabled:false,used_percent:null,used_credits:null,monthly_limit:null}});
/** next: what Cloud does with a turn. plan: what the account's usage is; full: what it is once Cloud stopped a turn at the limit. */
class Fake{
 calls=[];next="reply";plan=usage(10,10);full=usage(100,20);
 async auth(){}
 async planUsage(){if(!this.plan)throw Error("no answer");return this.plan;}
 async run(spec,emit){
  this.calls.push(spec);const next=this.next;
  if(["refused","silent","stopped"].includes(next))this.plan=this.full;
  if(next==="refused")throw new CliFailure("limit","limit");
  emit({type:"thread.started",thread_id:spec.threadId??randomUUID()});
  if(next==="hang")return new Promise(()=>{});
  if(next==="silent")throw new CliFailure("limit","limit");
  if(next==="uncertain")throw new CliFailure("uncertain","transport",true);
  if(next==="input")throw new CliFailure("input","native",true,null,"question");
  emit({type:"item.completed",item:{type:"agent_message",id:"a",text:"Half"}});
  if(next==="stopped")throw new CliFailure("limit","limit");
  emit({type:"turn.completed"});
  if(next==="late")throw new CliFailure("limit","limit");
 }
}
const settled=()=>new Promise(r=>setTimeout(r,5));
function service(store=new Store(),wakes=true){
 const cli=new Fake(),p=new Provider({cli,environments,store,wakes}),b=codexBackend(p),waker=new Waker(p);
 const begin=async(next="reply",task="the task")=>{cli.next=next;const r=await b.start({repos:[{repo:"owner/repo"}],title:task,task});await settled();cli.next="reply";return r.sessionId;};
 const tick=async(now)=>{await waker.tick(now);await settled();};
 const reopen=(on=true)=>{const next=new Store();next.data=structuredClone(store.data);return service(next,on);};
 return {cli,p,b,store,begin,tick,reopen,session:async id=>{const {session,waiting}=await b.get(id);return {limited:session.limited,note:waiting.note,state:(await b.status(id,{})).state};}};
}
const reset=plan=>Date.parse(plan.five_hour.resets_at);

test("the CLI's words for a reached limit are told apart from warnings and other refusals",async()=>{
 const quota="Cloud quota or spend restriction";
 for(const said of ["You've hit your usage limit. Visit https://chatgpt.com/settings/usage","You've reached your usage limit.","Usage limit reached.","usage_limit_exceeded"])assert.equal(cloudFailureCategory(said),quota);
 assert.equal(cloudFailureCategory("You have less than 10% of your usage limit left. TLS error"),"Cloud transport failure");
 const d=await mkdtemp(join(tmpdir(),"codex-limit-")),binary=join(d,"codex");
 try{
  await copyFile(new URL("./fake-codex.mjs.fixture",import.meta.url),binary);await chmod(binary,0o700);
  const cli=new CloudCli({binary,codexHome:d,cwd:d}),run=prompt=>cli.run({environmentId:"saved_test",prompt},()=>{}).then(()=>null,e=>e.kind);
  assert.equal(await run("limit"),"limit");assert.equal(await run("limit-event"),"limit");assert.equal(await run("limit-warning"),"uncertain");
 }finally{await rm(d,{recursive:true,force:true});}
});

test("a turn the limit stopped says until when, and goes on by itself after the reset, once",async()=>{
 const x=service(),at=reset(x.cli.full);
 const id=await x.begin("stopped");
 let s=await x.session(id);assert.equal(s.state,"waiting");assert.equal(s.limited.until,x.cli.plan.five_hour.resets_at);assert.match(s.limited.reason,/^Usage limit reached/);
 assert.ok(s.note.includes("tells it to go on by itself soon after "+s.limited.until));
 x.cli.plan=usage(0,20,at+5*HOUR);
 await x.tick(at);assert.equal(x.cli.calls.length,1);
 await x.tick(at+GRACE_MS);assert.equal(x.cli.calls.length,2);
 const {prompt,threadId}=x.cli.calls[1];assert.equal(threadId,x.p.session(id).threadId);assert.match(prompt,/Go on where you stopped/);assert.doesNotMatch(prompt,/the task/);
 s=await x.session(id);assert.deepEqual([s.state,s.limited,s.note],["waiting",null,null]);
 await x.tick(at+HOUR);assert.equal(x.cli.calls.length,2);
});

test("a first turn stopped before it said anything gets its task again, with its branch",async()=>{
 const x=service(),at=reset(x.cli.full),id=await x.begin("silent");
 x.cli.plan=usage(0,20,at+5*HOUR);await x.tick(at+GRACE_MS);
 assert.match(x.cli.calls[1].prompt,/Go on where you stopped[^]*the task[^]*codex\//);assert.ok(x.cli.calls[1].prompt.includes("codex/"+id));
});

test("a later message: one Cloud stopped, and one refused before, which is sent itself",async()=>{
 const x=service(),id=await x.begin();x.cli.plan=usage(100,20);const at=reset(x.cli.plan);
 await assert.rejects(x.b.send(id,"do more"),e=>/usage limit reached/i.test(e.message)&&/Nothing was submitted/.test(e.message)&&/do not send the same again/.test(e.message));
 assert.equal(x.cli.calls.length,1);assert.equal((await x.session(id)).limited.until,x.cli.plan.five_hour.resets_at);
 x.cli.plan=usage(0,20,at+5*HOUR);await x.tick(at+GRACE_MS);
 assert.equal(x.cli.calls.length,2);assert.equal(x.cli.calls[1].prompt,"do more");
 // Cloud itself stops the next one: not lost, and a message goes in after the reset.
 x.cli.plan=usage(10,20);x.cli.next="refused";await assert.rejects(x.b.send(id,"and more"),/Usage limit reached: Codex cloud stopped/);
 x.cli.plan=usage(0,20);x.cli.next="reply";await x.b.send(id,"by hand");assert.equal((await x.session(id)).limited,null);
});

test("a start the limit refused is no session to wake: its caller starts again",async()=>{
 const x=service();x.cli.plan=usage(100,20);const at=reset(x.cli.plan);
 for(const next of ["reply","refused"]){
  if(next==="refused")x.cli.plan=usage(99,20);
  await assert.rejects(x.begin(next),e=>/Usage limit reached.*Start a new session after the reset/.test(e.message)&&!/may have/.test(e.message));
 }
 x.cli.plan=usage(0,20,at+5*HOUR);const calls=x.cli.calls.length;
 await x.tick(at+2*GRACE_MS);assert.equal(x.cli.calls.length,calls);
});

test("a restart neither forgets nor repeats it",async()=>{
 const x=service(),at=reset(x.cli.full),id=await x.begin("stopped");
 const y=x.reopen();y.cli.plan=usage(0,20,at+5*HOUR);
 // Stopped between the decision and the submission: nothing went out, so it is still to do.
 y.cli.auth=()=>new Promise(()=>{});await y.tick(at+GRACE_MS);assert.equal(y.cli.calls.length,0);
 const z=y.reopen();z.cli.plan=y.cli.plan;z.cli.next="hang";
 await z.tick(at+GRACE_MS+PAUSE_MS);assert.equal(z.cli.calls.length,1);assert.match(z.cli.calls[0].prompt,/Go on where you stopped/);
 // Stopped once it was submitted: lost as any turn is, and never sent again.
 const last=z.reopen();last.cli.plan=y.cli.plan;await last.tick(at+2*HOUR);
 assert.equal(last.cli.calls.length,0);assert.equal((await last.session(id)).state,"stalled");
});

test("a session somebody else woke first gets nothing, also during the look at the plan",async()=>{
 const x=service(),at=reset(x.cli.full),a=await x.begin("stopped");x.cli.plan=usage(10,10);const b=await x.begin("stopped");
 x.cli.plan=usage(0,20,at+5*HOUR);x.cli.next="hang";await x.b.send(a,"mine");
 const plan=x.cli.plan;let sent=false;
 x.cli.planUsage=async()=>{if(!sent){sent=true;await x.b.send(b,"mine too");}return plan;};
 await x.tick(at+GRACE_MS);await x.tick(at+HOUR);
 assert.deepEqual(x.cli.calls.slice(2).map(c=>c.prompt),["mine","mine too"]);
});

test("sessions are woken one by one with a pause, and not into a nearly full allowance",async()=>{
 const x=service();let at=reset(x.cli.full);
 const ids=[];for(const t of ["one","two","three"]){x.cli.plan=usage(10,10);ids.push(await x.begin("stopped",t));await settled();}
 x.cli.plan=usage(0,20,at+5*HOUR);at+=GRACE_MS;
 await x.tick(at);await x.tick(at+MINUTE);assert.equal(x.cli.calls.length,4);
 await x.tick(at+PAUSE_MS);assert.equal(x.cli.calls.length,5);
 assert.deepEqual(x.cli.calls.slice(3).map(c=>c.threadId),ids.slice(0,2).map(id=>x.p.session(id).threadId));
 x.cli.plan=usage(92,20,at+5*HOUR);await x.tick(at+2*PAUSE_MS);assert.equal(x.cli.calls.length,5);
 assert.ok((await x.session(ids[2])).note.includes("soon after "+x.cli.plan.five_hour.resets_at));
 x.cli.plan=usage(0,20,at+10*HOUR);await x.tick(at+4*HOUR);assert.equal(x.cli.calls.length,5);
 await x.tick(at+5*HOUR+GRACE_MS);assert.equal(x.cli.calls.length,6);
});

test("with both windows full it waits for the later reset",async()=>{
 const x=service(),{full}=x.cli;full.weekly[0].used_percent=100;
 const week=full.weekly[0].resets_at,at=reset(full),b=await x.begin("stopped");
 assert.equal((await x.session(b)).limited.until,week);
 x.cli.plan=usage(0,100,at+5*HOUR,Date.parse(week));await x.tick(at+HOUR);assert.equal(x.cli.calls.length,1);
 x.cli.plan=usage(0,0);await x.tick(Date.parse(week)+GRACE_MS);assert.equal(x.cli.calls.length,2);
});

test("a reset that is not known at first is looked up; without one nothing is sent",async()=>{
 const x=service();let n=0;x.cli.planUsage=async()=>{if(n++)throw Error("no answer");return usage(10,10);};
 const id=await x.begin("stopped");delete x.cli.planUsage;
 let s=await x.session(id);assert.equal(s.limited.until,null);assert.match(s.note,/not known.*does not go on by itself/);
 x.cli.plan=usage(99,20);await x.tick();assert.equal((await x.session(id)).limited.until,null);assert.equal(x.cli.calls.length,1);
 x.cli.plan=usage(100,20);await x.tick();assert.equal((await x.session(id)).limited.until,x.cli.plan.five_hour.resets_at);
});

test("turned off, asked to stop, long past, or stopped by something else: nothing is sent",async()=>{
 const off=service(new Store(),false);let at=reset(off.cli.full);
 const id=await off.begin("stopped");let s=await off.session(id);assert.ok(s.limited.until);assert.match(s.note,/does not go on by itself/);
 off.cli.plan=usage(0,20,at+5*HOUR);await off.tick(at+GRACE_MS);assert.equal(off.cli.calls.length,1);

 const x=service();at=reset(x.cli.full);
 const stopped=await x.begin("stopped");await x.b.interrupt(stopped);assert.match((await x.session(stopped)).note,/asked to stop/);
 x.cli.plan=usage(0,20,at+5*HOUR);await x.tick(at+GRACE_MS);assert.equal(x.cli.calls.length,1);
 for(const next of ["reply","uncertain","input","late"]){await x.begin(next).catch(()=>{});}
 const calls=x.cli.calls.length;await x.tick(at+HOUR);assert.equal(x.cli.calls.length,calls);

 const late=service();at=reset(late.cli.full);await late.begin("stopped");
 late.cli.plan=usage(0,20,at+50*HOUR);await late.tick(at+STALE_MS);assert.equal(late.cli.calls.length,1);
});
