// The sessions this service started on Codex Cloud: their turns, their state
// and the views both doors answer with (the MCP tools through backend.mjs, the
// A2A JSON-RPC through rpc() below). Both share this one store and its locks.
import {randomUUID,createHash} from "node:crypto";
import {readFileSync,writeFileSync,mkdirSync,renameSync} from "node:fs";
import {dirname} from "node:path";
import {clean,DEFAULT_LIMITS,isTitle,MAX_ITEM_CHARS,MAX_MESSAGE_CHARS,Refusal,NotFound} from "@kaperkunde/agent-sessions";
import pkg from "../package.json" with {type:"json"};
import {CliFailure,THREAD_ID,CLOUD_ENV_ID,PROJECT_REPO} from "./cli.mjs";
import {fullUntil,requireIncludedUsage,UsageUnavailable} from "./usage.mjs";
import {toWake} from "./wake.mjs";
export const URI="urn:kaperkunde:a2a:coding-sessions:v1";
export const VERSION=pkg.version;
/** Where this provider's own fields go in _meta: not part of the protocol. */
export const CODEX_META="gg.pcp/codex";
/** ChatGPT routes Cloud conversations by native thread UUID, never by the local session ID. */
export function sessionUrl(threadId){
 return THREAD_ID.test(threadId) ? `https://chatgpt.com/local/${threadId}` : "https://chatgpt.com/codex";
}
/** A start on a verified default branch in the default Cloud project. */
export const DEFAULT_NOTE="The named branch matched the repository's default before launch; the native checkout is not branch-pinned. Verify it in Codex Cloud.";
/** A start without a repository. */
export const NO_REPO_NOTE="Started without a repository: none can be attached to this session later. Work on one needs a new session that names it.";
export const S=Object.fromEntries(["SUBMITTED","WORKING","COMPLETED","FAILED","INPUT_REQUIRED","AUTH_REQUIRED","CANCELED"].map(k=>[k,"TASK_STATE_"+k]));
const terminal=new Set([S.COMPLETED,S.FAILED,S.CANCELED]);
const running=new Set([S.SUBMITTED,S.WORKING]);
const now=()=>new Date().toISOString();
const clone=x=>structuredClone(x);
const canonical=x=>Array.isArray(x)?x.map(canonical):x&&typeof x==="object"?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
export class RpcError extends Error{constructor(code,message,data){super(message);this.code=code;this.data=data;}}
const bad=m=>new RpcError(-32602,m);
const no=m=>new RpcError(-32601,m);
const missing=()=>new RpcError(-32001,"Task or session not found");
/** The A2A door takes as long a text as the MCP tools do. */
const MAX_TEXT=DEFAULT_LIMITS.message_chars;
const ID=/^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/;
const DEFAULT_ID="codex_default";
/** Why a default branch is not known, by the reason cli.defaultBranch gave. */
const UNVERIFIED={
 no_token:"it is not public on GitHub (or GitHub did not answer), and this service has no GitHub token to look up private repositories (SESSIONS_GITHUB_TOKEN).",
 denied:"it is not public on GitHub, and this service's GitHub token was refused, or has no access to a repository of that name.",
 unavailable:"GitHub did not answer the lookup. Try again later.",
};
/**
 * The branch a session is told to push to. Named after its id, so that sessions
 * never share one, and one that GitHub shows was pushed by this session.
 * Whether it changes anything is another question: cli.pushState.
 */
export const ownBranch=s=>"codex/"+s.id;
// The CLI has no option for the branch, and Cloud checkouts all start on "work".
const branchNote=s=>"\n\n---\nFrom the service that started this session: `"+ownBranch(s)+"` is this session's own branch, and no other session uses it. Create it before your first commit (git switch -c "+ownBranch(s)+") and push your work there, in this and every later turn, also where the task speaks of the session's own branch or of a new one. Never push to `work`: other sessions start on that name too. Push elsewhere only where the task names the exact branch to push to. If the task needs no change, push nothing.";
/** What get_session says of a push that is not known for certain, by cli.pushState's word. */
const PUSH_NOTE={
 unverified:b=>"GitHub shows that the session pushed `"+b+"`, but whether it changes anything could not be verified: compare it with the start branch before you count on it or repeat the work.",
 pending:b=>"It is not known whether the session pushed `"+b+"`: GitHub has not shown it to this service, whose token may see a push late or not at all. Look for that branch before you repeat the work.",
 unavailable:b=>"It is not known whether the session pushed `"+b+"`: GitHub could not be asked, or does not show this service the repository. Look for that branch before you repeat the work.",
};
/**
 * Why a turn is no longer followed (t.lost), for its session's note. The CLI can
 * attach to a Cloud thread only by sending it a message, so this service cannot
 * look for itself how such a turn ended.
 */
const LOST={
 restart:"This service restarted while the turn ran.",
 timeout:"The turn ran longer than this service follows one.",
 followup:"Codex cloud's CLI failed before the last message's turn was confirmed complete. That message may have been submitted, and Codex cloud may still be busy with it or with another turn.",
};
/** Why a message was not submitted (t.unsent; absent means a restart), for its session's note. */
const UNSENT={
 restart:"This service restarted before the last message was submitted: nothing was.",
 login:"The ChatGPT login could not be checked, so the last message was not submitted.",
 busy:"Codex cloud was busy with another turn in this thread, such as one started on ChatGPT's own page, and did not take the last message.",
};
/** A turn refused because no included allowance was confirmed: no reset is known to help. */
export const UNVERIFIED_ALLOWANCE="Included ChatGPT allowance could not be verified. Nothing was submitted.";
/** What a session stopped by the usage limit is told after the reset. */
const GO_ON="The usage limit that stopped your last turn has reset. Go on where you stopped. If that work is done already, say so and change nothing.";
/** What the restart note of an earlier version began with: those turns were locked for good. */
const OLD_RESTART="Provider restarted while Cloud work may have been submitted.";
/** A turn that stopped here without an end: its session takes a message again. */
const stalled=t=>t.wait==="lost"||t.wait==="unsent";
const nativeEnv=e=>e.project?undefined:e.nativeId??e.id;
const REPO=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const keys=(obj,allowed,label)=>{if(obj===undefined)return; if(!obj||typeof obj!=="object"||Array.isArray(obj))throw bad(label+" must be an object"); for(const k of Object.keys(obj))if(!allowed.includes(k))throw bad("Unknown "+label+" field: "+k);};
function positive(v,d,max=100){if(v===undefined)return d;if(!Number.isInteger(v)||v<0||v>max)throw bad("Invalid count");return v;}
/** A view's snake_case fields as the A2A extension names them; _meta as it is. */
export function camel(x){
  if(Array.isArray(x))return x.map(camel);
  if(!x||typeof x!=="object")return x;
  return Object.fromEntries(Object.entries(x).map(([k,v])=>k==="_meta"?[k,v]:[k.replace(/_([a-z])/g,(_m,c)=>c.toUpperCase()),camel(v)]));
}
function messageOf(task,key,text){return {messageId:task.id+":"+key,role:"ROLE_AGENT",contextId:task.contextId,taskId:task.id,parts:[{text}]};}
function status(task,state,text){task.status={state,timestamp:now(),...(text?{message:messageOf(task,"status",text)}:{})};}
const EXTENSION_FIELDS=["repo","branch","environmentId","title","extraRepos","connectors","priority","interruptFirst"];
function validated(p){
  const m=p?.message;if(!m||m.role!=="ROLE_USER"||typeof m.messageId!=="string"||!m.messageId||m.messageId.length>512||!Array.isArray(m.parts)||m.parts.length<1||m.parts.length>20) throw bad("Expected a text ROLE_USER message with messageId");
  const parts=m.parts;if(parts.some(x=>typeof x?.text!=="string"||x.data!==undefined||x.raw!==undefined||x.url!==undefined))throw bad("Only text message parts are supported; native Cloud approvals cannot be answered through this provider");
  const text=parts.map(x=>x.text).join("\n");if(text.length>MAX_TEXT||!text.trim())throw bad("Message must contain 1–"+MAX_TEXT+" text characters");
  const a=p.metadata?.[URI], b=m.metadata?.[URI];keys(a,EXTENSION_FIELDS,"extension");keys(b,EXTENSION_FIELDS,"extension");
  const meta={...a,...b};
  for(const k of ["repo","branch","environmentId","title"])if(meta[k]!==undefined&&typeof meta[k]!=="string")throw bad("Invalid "+k);
  if(m.contextId!==undefined&&(typeof m.contextId!=="string"||!m.contextId||m.contextId.length>512)||m.taskId!==undefined&&(typeof m.taskId!=="string"||!m.taskId||m.taskId.length>512))throw bad("Invalid task/context ID");
  if(meta.repo!==undefined&&!REPO.test(meta.repo))throw bad("Repository must be owner/name");
  // What asks for nothing is accepted and dropped; what cannot be honoured is refused.
  if(meta.extraRepos!==undefined&&(!Array.isArray(meta.extraRepos)||meta.extraRepos.length))throw bad("Codex Cloud starts a session on one repository (extraRepos limit 0): leave extraRepos empty");
  if(meta.connectors!==undefined&&meta.connectors!==false)throw bad("This provider has no connectors capability: the saved environment's policy applies");
  if(meta.priority!==undefined)throw bad("This provider has no priority capability: Codex Cloud cannot queue or steer a turn");
  if(meta.interruptFirst!==undefined&&meta.interruptFirst!==false)throw bad("Codex Cloud cannot cancel a turn: leave interruptFirst out");
  delete meta.extraRepos;delete meta.connectors;delete meta.priority;delete meta.interruptFirst;
  if(p.configuration?.taskPushNotificationConfig!==undefined)throw bad("Push notifications are not supported");
  return {m,text,meta};
}
function newData(){return {sessions:{},tasks:{},messages:{}};}
export class Store{
  constructor(path){this.path=path;this.data=newData();if(path){try{this.data=JSON.parse(readFileSync(path,"utf8"));}catch(e){if(e.code!=="ENOENT")throw e;}}}
  save(){if(!this.path)return;mkdirSync(dirname(this.path),{recursive:true,mode:0o700});const tmp=this.path+".tmp";writeFileSync(tmp,JSON.stringify(this.data),{mode:0o600});renameSync(tmp,this.path);}
}
/** Whether a list of saved environments can be used: each with an id, a repository and a branch. */
export const validEnvironments=list=>Array.isArray(list)&&list.every(e=>typeof e?.id==="string"&&e.id!==DEFAULT_ID&&ID.test(e.id)&&typeof nativeEnv(e)==="string"&&nativeEnv(e).length<=200&&CLOUD_ENV_ID.test(nativeEnv(e))&&REPO.test(e.repo)&&typeof e.branch==="string");
export class Provider{
 /** wakes: whether sessions a usage limit stopped go on after its reset (wake.mjs). cloud: the environments made here and the account's (environments.mjs), or null for none. */
 constructor({cli,environments,store=new Store(),name="Codex cloud",cloud=null,wakes=true}){
  this.wakes=wakes;
  this.cloud=cloud;this.cli=cli;this.store=store;this.d=store.data;this.environments=environments;this.name=name;this.jobs=new Map();this.locks=new Set();
  if(!validEnvironments(environments))throw Error("Invalid saved-environment allowlist");
  // A turn that ran across a restart is never sent again by itself.
  for(const t of Object.values(this.d.tasks)){
   const s=this.d.sessions[t.contextId];
   const old=t.wait==="uncertain"&&t.status.message?.parts?.[0]?.text?.startsWith(OLD_RESTART);
   // An earlier version also locked a session when a later message failed. Its first turn's id ends in :0.
   const followup=t.wait==="uncertain"&&!old&&s.threadId&&t.id!==s.id+":0";
   if(!old&&!followup&&!running.has(t.status.state))continue;
   // SUBMITTED is saved before the checks ahead of a submission, WORKING right before the submission itself.
   if(t.status.state===S.SUBMITTED)t.woke?this.limit(s,t,{...t.woke,unsent:true}):this.unsent(s,t,"restart");
   else if(followup)t.status.state===S.FAILED?this.unsent(s,t,"login"):this.lose(s,t,"followup");
   else this.lose(s,t,"restart");
   s.updatedAt=now();delete s.interruptAsked;
  }
  // An earlier version kept a branch once it was there, whatever was on it.
  for(const s of Object.values(this.d.sessions))if(s.pushedBranch){s.push="unverified";delete s.pushedBranch;}
  this.store.save();
 }
 card(url,bearer=true){return {name:this.name,description:"Plan-backed managed Codex Cloud; provider-tracked sessions only",version:VERSION,supportedInterfaces:[{url,protocolBinding:"JSONRPC",protocolVersion:"1.0"}],capabilities:{streaming:true,pushNotifications:false,extendedAgentCard:false,extensions:[{uri:URI,description:"Coding sessions (saved environments or default GitHub project; no native approval answering)",required:false,params:{methods:["sessions/list","sessions/get","sessions/status","sessions/interrupt","sessions/rename","environments/list","usage/plan"],capabilities:["environments","usage.plan","rename","signin"]}}]},...(bearer?{securitySchemes:{bearer:{httpAuthSecurityScheme:{scheme:"Bearer"}}},securityRequirements:[{schemes:{bearer:{list:[]}}}]}:{}),defaultInputModes:["text/plain"],defaultOutputModes:["text/plain"],skills:[{id:"coding-session",name:"Coding session",description:"Start and resume an authorized managed Codex Cloud session",tags:["coding","github","codex-cloud"]}]};}

 /* Sessions and their views, in the protocol's words (snake_case, null for unknown). */
 /** By its own id or the Cloud thread's. */
 find(id){return typeof id!=="string"?undefined:Object.hasOwn(this.d.sessions,id)?this.d.sessions[id]:Object.values(this.d.sessions).find(x=>x.threadId===id);}
 session(id){const s=this.find(id);if(!s)throw new NotFound("No session of that id was started through this service.");return s;}
 task(id){const t=typeof id==="string"&&Object.hasOwn(this.d.tasks,id)?this.d.tasks[id]:null;if(!t)throw missing();return t;}
 view(t,h){const {wait,need,lost,unsent,limit,woke,recovers,request,events,...x}=clone(t);if(h!==undefined)x.history=h>0?x.history.slice(-h):[];return x;}
 state(s){const t=this.d.tasks[s.lastTask];if(!t)return "unknown";if(running.has(t.status.state))return "working";if(t.wait==="native")return t.need==="question"?"needs_answer":"needs_permission";if(stalled(t))return "stalled";if(t.limit)return s.threadId?"waiting":"unknown";if(t.wait)return "unknown";return t.status.state===S.COMPLETED?"waiting":"unknown";}
 pendingNote(s){
  const t=this.d.tasks[s.lastTask];if(!t)return null;
  if(running.has(t.status.state))return s.interruptAsked?"Codex cloud cannot cancel a turn, so it goes on: stop it in Codex cloud.":null;
  if(t.wait==="native")return (t.need==="question"?"Codex cloud asked a question":"Codex cloud asked for an approval or input")+", which its CLI neither shows nor answers: open the thread in Codex cloud.";
  if(t.wait==="lost")return LOST[t.lost]+(t.diagnostic?" ("+t.diagnostic+")":"")+" Its end is not known, Codex cloud's CLI cannot look a turn up again, and nothing was sent again. "+(s.threadId?"Look in Codex cloud (get_session has the link), or at the branch get_session names. Once Codex cloud has finished, send a message to go on in this session: its answer is read as usual.":"Codex cloud had not named its thread yet, so this session cannot go on: look for it in Codex cloud before you start another.");
  if(t.wait==="unsent")return UNSENT[t.unsent??"restart"]+" "+(!s.threadId?"Start a new session.":t.unsent==="busy"?"Nothing is sent again by itself: send it again once Codex cloud has finished that turn.":"Send it again.");
  if(t.wait==="uncertain")return "The turn's end could not be confirmed"+(t.diagnostic?" ("+t.diagnostic+")":"")+": inspect Codex cloud before sending more. Nothing is retried.";
  if(t.wait==="auth")return "Codex cloud was signed out, so the last message was not submitted.";
  if(t.limit)return this.limitNote(s,t);
  if(t.admissionDenied)return UNVERIFIED_ALLOWANCE;
  if(t.wait==="repo")return "No repository was named yet (an A2A start): nothing was submitted.";
  return null;
 }
 /** Why a usage limit stopped it. Kaido knows a limit by the first three words. */
 limitReason({until,unsent}){return "Usage limit reached: "+(unsent?"the included ChatGPT allowance is used up":"Codex cloud stopped the last turn")+(until?", until "+until:"; when it resets is not known")+".";}
 limitNote(s,t){
  const {limit}=t,sends=limit.unsent?"sends the last message":"tells it to go on";
  return this.limitReason(limit)+(limit.unsent?" Nothing was submitted.":"")+" "+(
   !s.threadId?"Start a new session after the reset.":
   limit.stopped?"It was asked to stop, so it does not go on by itself: send a message after the reset.":
   this.wakes&&toWake(limit)?"This service "+sends+" by itself soon after "+limit.wakeAt+", unless another message is sent first: do not send the same again.":
   "It does not go on by itself: send a message after the reset.");
 }
 /** pendingNote, and what is not known of the push: a null branch without this was checked. */
 detailNote(s){return [this.pendingNote(s),this.locks.has(s.id)?null:PUSH_NOTE[s.push]?.(ownBranch(s))].filter(Boolean).join(" ")||null;}
 basics(s){return {id:s.id,title:clean(s.title,200),status:"active",updated_at:s.updatedAt??null,repo:s.repo??null,repos:s.repo?[s.repo]:[]};}
 listed(s){return {...this.basics(s),launch_id:null};}
 detail(s){
  const state=this.state(s);
  return {...this.basics(s),worker_status:state==="working"?"running":state==="waiting"?"idle":state.startsWith("needs_")?"requires_action":null,connection_status:state==="stalled"?"disconnected":null,environment_id:s.environmentId??null,environment_kind:"codex_cloud",created_at:s.createdAt??null,branch:["changed","unverified"].includes(s.push)?ownBranch(s):null,model:null,summary:null,summary_as_of:null,url:sessionUrl(s.threadId),native_id:s.threadId??null,limited:this.limitOf(s),usage:null};
 }
 limitOf(s){const limit=this.d.tasks[s.lastTask]?.limit;return limit?{until:limit.until,reason:this.limitReason(limit)}:null;}
 /** The sessions a usage limit stopped that have a thread to go on in, the longest waiting first. */
 limited(){return Object.values(this.d.sessions).map(s=>({s,t:this.d.tasks[s.lastTask]})).filter(({s,t})=>t?.limit&&s.threadId&&!this.locks.has(s.id)).sort((a,b)=>a.t.limit.at.localeCompare(b.t.limit.at));}
 /**
  * Looks once what the session pushed to its branch, unless a change is known, a
  * turn still runs or none was submitted. Codex's event stream does not tell:
  * Cloud's commands are left out of it.
  */
 async checkPushed(s){
  if(s.push==="changed"||!s.repo||this.locks.has(s.id)||!s.threadId&&!["uncertain","lost"].includes(this.d.tasks[s.lastTask]?.wait))return;
  let push=await this.cli.pushState?.(s.repo,ownBranch(s),{base:s.branch,start:s.startCommit});
  // A failed look does not undo what an earlier one saw.
  if(s.push==="unverified"&&["pending","unavailable"].includes(push))push=s.push;
  if(!push||push===s.push||s.push==="changed")return;
  s.push=push;this.store.save();
 }
 /** Newest first, up to limit. */
 newest(limit){return Object.values(this.d.sessions).reverse().sort((a,b)=>String(b.updatedAt??"").localeCompare(String(a.updatedAt??""))).slice(0,limit);}
 events(s){return Object.values(this.d.tasks).filter(t=>t.contextId===s.id).flatMap(t=>t.events??[]).sort((a,b)=>b.seq-a.seq);}
 /** The newest `events` items (older than cursor), and the latest `messages` texts. */
 read(s,{events=30,cursor,messages=3}={}){
  const before=cursor===undefined?Infinity:Number(cursor);
  if(cursor!==undefined&&!/^\d{1,15}$/.test(cursor))throw new Refusal("cursor is the next_cursor of an earlier answer, as it was.");
  const all=this.events(s),older=all.filter(e=>e.seq<before),page=older.slice(0,events);
  const cut=(e,max)=>({...e,...(e.text===undefined?{}:{text:clean(e.text,max)})});
  return {recent:page.map(e=>cut(e,MAX_ITEM_CHARS)),nextCursor:older.length>page.length&&page.length?String(page.at(-1).seq):null,messages:all.filter(e=>e.kind==="assistant").slice(0,messages).map(({seq,at,text})=>cut({seq,at,text},MAX_MESSAGE_CHARS)),lastEventAt:all[0]?.at??null};
 }
 async environmentList(limit){
  const known=new Set(this.environments.flatMap(e=>[e.id,nativeEnv(e)]));
  const more=(await this.cloud?.list()??[]).filter(e=>!known.has(e.id)&&!known.has(e.nativeId));
  return [...this.environments.map(e=>({id:e.id,name:e.name??e.repo+"@"+e.branch})),{id:DEFAULT_ID,name:"Default Cloud project (repository default branch)"},...more].slice(0,limit).map(({id,name})=>({id,name,kind:"codex_cloud"}));
 }

 /* Turns. */
 /**
  * Where a start runs: the one saved environment that matches, else the default
  * Cloud project. That one cannot be told a branch, so a named branch must be
  * exactly the default GitHub gives now: verified here, never taken from the
  * caller, and not a pin of the native checkout.
  */
 async resolveEnv(meta){
   if(!meta.repo)return null;
   const {repo,branch,environmentId}=meta;
   const matches=this.environments.filter(e=>e.repo.toLowerCase()===repo.toLowerCase()&&(branch===undefined||e.branch===branch)&&(!environmentId||e.id===environmentId));
   if(matches.length===1)return matches[0];
   if(matches.length>1)throw new Refusal("Multiple saved Cloud environments match; choose an environment id (list_environments).");
   const named=await this.namedEnv(environmentId);
   const there=named?.repos.find(r=>r.repo.toLowerCase()===repo.toLowerCase()&&(branch===undefined||r.branch===branch));
   if(there)return {id:named.id,nativeId:named.nativeId,repo,branch:there.branch};
   if(environmentId&&environmentId!==DEFAULT_ID)throw new Refusal("No saved Cloud environment of that id is configured for this exact repository and branch: choose one from list_environments, or leave the environment out.");
   if(!PROJECT_REPO.test(repo))throw new Refusal("Default Cloud project requires a valid GitHub owner/name.");
   if(branch===undefined)return {id:DEFAULT_ID,repo,project:true};
   const found=await this.cli.defaultBranch?.(repo);
   if(!found?.branch)throw new Refusal("The repository's default branch could not be verified: "+(UNVERIFIED[found?.reason]??UNVERIFIED.unavailable)+" Nothing was submitted. Leave the branch out to start on the repository's default branch, or use a saved Cloud environment for this exact repository and branch.");
   if(found.branch!==branch)throw new Refusal("The branch asked for is not the repository's default branch, and no saved Cloud environment is configured for this exact repository and branch (list_environments). Codex cloud's default project starts only on the default branch. Nothing was submitted.");
   return {id:DEFAULT_ID,repo,branch,project:true,projectDefaultVerified:true};
 }
 /** An environment that is not configured, only for a start that names it: nothing else ever runs in one. */
 async namedEnv(id){return id&&id!==DEFAULT_ID&&!this.environments.some(e=>e.id===id)?await this.cloud?.find(id)??null:null;}
 /** Where a start without a repository runs: the default Cloud environment, with no project in it, or a named one that has none. */
 async noRepoEnv(environmentId){
  const named=await this.namedEnv(environmentId);
  if(named?.repos.length===0)return {id:named.id,nativeId:named.nativeId};
  if(environmentId&&environmentId!==DEFAULT_ID)throw new Refusal("A saved Cloud environment belongs to its repository: name that repository too, or leave the environment out. Nothing was submitted.");
  return {id:DEFAULT_ID,project:true};
 }
 create(env,title){
  const s={id:randomUUID(),seq:0,lastEnd:0,createdAt:now(),title,updatedAt:now(),...(env?{repo:env.repo,branch:env.branch,environmentId:env.id,nativeEnvironmentId:nativeEnv(env),projectRepo:env.project?env.repo:undefined,projectDefaultVerified:env.projectDefaultVerified===true}:{})};this.d.sessions[s.id]=s;return s;
 }
 /** Why a new turn cannot go in now, or null. */
 blocked(s){
  const previous=this.d.tasks[s.lastTask];
  if(this.locks.has(s.id))return "Session is busy: Codex cloud takes no message while a turn runs. Wait until session_status says waiting.";
  if(previous&&(stalled(previous)||previous.limit))return s.threadId?null:this.pendingNote(s);
  if(!previous||!terminal.has(previous.status.state)||previous.wait||!s.threadId)return "Previous turn is not confirmed complete; inspect native Cloud before more work";
  return null;
 }
 event(s,t,kind,text,outcome){const event={seq:++s.seq,at:now(),kind,...(text!==undefined?{text}:{}),...(outcome!==undefined?{outcome}:{})};t.events.push(event);return event;}
 noteStart(s,t){if(!s.threadId)return;(t.metadata[URI]??={}).start={sessionId:s.id,nativeId:s.threadId,url:sessionUrl(s.threadId),title:s.title,environmentId:s.environmentId,launchId:null,repos:s.repo?[s.repo]:[],branch:s.branch,connectors:[],listed:true,note:s.projectDefaultVerified?DEFAULT_NOTE:"Provider-tracked session. nativeId is the native Cloud thread UUID."};}
 newTask(s,text,messageId){
  const id=s.id+":"+(s.lastEnd??0);const t={id,contextId:s.id,status:{state:S.SUBMITTED,timestamp:now()},history:[{messageId,role:"ROLE_USER",contextId:s.id,taskId:id,parts:[{text}]}],artifacts:[],metadata:{},request:{text},events:[]};
  this.event(s,t,"user",text);this.d.tasks[id]=t;s.lastTask=id;s.updatedAt=now();delete s.interruptAsked;return t;
 }
 /** One event of the CLI's stream; thinking and tool events are dropped here. */
 absorb(s,t,event,turn){
  if(event.type==="thread.started"){
   const id=event.thread_id;if(!THREAD_ID.test(id)||s.threadId&&s.threadId!==id)throw Error("Invalid or changed Cloud thread ID");
   s.threadId=id;this.noteStart(s,t);
  }
  if(event.type==="item.completed"&&event.item?.type==="agent_message"&&typeof event.item.text==="string"){
   const id=String(event.item.id??turn.replies.size);if(!turn.replies.has(id)){turn.replies.set(id,event.item.text);this.event(s,t,"assistant",event.item.text);t.history.push(messageOf(t,"item:"+id,event.item.text));}
  }
  if(event.type==="turn.completed")turn.completed=true;
  if(event.type==="turn.failed"||event.type==="error")turn.failed=true;
  s.updatedAt=now();this.store.save();
 }
 /** Stops following a turn that Cloud may still run. */
 lose(s,t,why){
  t.wait="lost";t.lost=why;s.lastEnd=s.seq;
  status(t,S.INPUT_REQUIRED,LOST[why]+" Its end is not known, and nothing is sent again."+(s.threadId?" Once Codex Cloud has finished, a new message on this contextId goes on in the same thread.":" Inspect native Codex Cloud before starting another."));
 }
 /** A message that was not submitted: its session takes it again. */
 unsent(s,t,why){t.wait="unsent";t.unsent=why;s.lastEnd=s.seq;status(t,S.FAILED,UNSENT[why]);}
 /** A turn the usage limit stopped, or kept from being submitted: its session takes a message again. */
 limit(s,t,limit){
  t.wait=undefined;t.limit={at:now(),wakeAt:limit.until,...limit,stopped:limit.stopped||s.interruptAsked===true};s.lastEnd=s.seq;
  status(t,S.FAILED,this.limitNote(s,t));
 }
 /** Goes on with a session after the reset: with the message that was not submitted, or where its turn stopped. */
 wake(s,t){
  const {unsent,silent,branchNote}=t.limit;
  const next=this.newTask(s,unsent?t.request.text:GO_ON+(silent?" If you had not begun, this was the message:\n\n"+t.request.text:""),randomUUID());
  next.woke=t.limit;next.request.branchNote=branchNote;
  return this.launch(s,next);
 }
 complete(s,t,answer){
  t.artifacts=[{artifactId:t.id+":result",name:"result",parts:[{text:answer}]}];s.lastEnd=this.event(s,t,"result",answer,"success").seq;status(t,S.COMPLETED);
 }
 /** Runs the turn in the background. started settles at the first Cloud event, or the end. */
 launch(s,t){
  if(this.locks.has(s.id))return null;
  this.locks.add(s.id);t.wait=undefined;status(t,S.SUBMITTED);this.store.save();
  let first;const started=new Promise(r=>{first=r;});
  const job=this.run(s,t,first).finally(()=>{this.locks.delete(s.id);this.jobs.delete(t.id);first();});
  this.jobs.set(t.id,job);
  return started;
 }
 async run(s,t,first){
  // A session with a thread stays open whatever fails: its next message goes on there.
  let accepted=false;const followup=!!s.threadId,turn={replies:new Map(),completed:false,failed:false};
  // A first message, also when it is sent again because the limit met it.
  const noted=!!s.repo&&(!s.threadId||t.request.branchNote===true);
  try{
   // Explicit auth gate before starting/resuming. Failure here is safe to retry.
   await this.cli.auth();
   // What a push is compared with later. Unknown is no reason not to start.
   if(!s.threadId&&s.repo)s.startCommit=await this.cli.startCommit?.(s.repo,s.branch)??undefined;
   await requireIncludedUsage(this.cli);
   accepted=true;status(t,S.WORKING);this.store.save();
   await this.cli.run({...(s.repo?{environmentId:s.projectRepo?undefined:s.nativeEnvironmentId??s.environmentId,projectRepo:s.projectRepo}:s.environmentId&&s.environmentId!==DEFAULT_ID?{environmentId:s.nativeEnvironmentId}:{noRepo:true}),threadId:s.threadId,prompt:t.request.text+(noted?branchNote(s):"")},event=>{this.absorb(s,t,event,turn);first();});
   if(!turn.completed||turn.failed||!s.threadId||!turn.replies.size)throw new CliFailure("uncertain","Cloud completion could not be confirmed with a final reply. Inspect native Cloud before retrying.",true);
   this.complete(s,t,[...turn.replies.values()].at(-1));
  }catch(e){
   if(!accepted&&e.kind==="auth"&&!t.woke){t.wait="auth";status(t,S.AUTH_REQUIRED,"Sign in to the authorized ChatGPT workspace (the sign-in page in PCP, or the dedicated Codex CLI home). Then resend the held message; nothing was submitted.");}
   else if(!accepted&&e instanceof UsageUnavailable&&fullUntil(e.plan))this.limit(s,t,{until:fullUntil(e.plan),unsent:true,branchNote:noted});
   else if(!accepted&&e instanceof UsageUnavailable){t.admissionDenied=true;t.wait=undefined;s.lastEnd=s.seq;status(t,S.FAILED,UNVERIFIED_ALLOWANCE);}
   else if(!accepted&&followup)this.unsent(s,t,"login");
   else if(!accepted){status(t,S.FAILED,"Could not verify an authorized ChatGPT login. Nothing was submitted.");t.wait="uncertain";}
   else {if(e instanceof CliFailure&&e.diagnostic)t.diagnostic=e.diagnostic;if(THREAD_ID.test(e.threadId)&&(!s.threadId||s.threadId===e.threadId)){s.threadId=e.threadId;this.noteStart(s,t);}
    if(e.kind==="limit"&&!turn.completed){
     const silent=!turn.replies.size;
     this.limit(s,t,{until:fullUntil(await this.cli.planUsage().catch(()=>null)),silent,branchNote:noted&&silent});
    }else if(followup&&e.kind==="busy")this.unsent(s,t,"busy");
    else if(e.kind==="timeout"||followup&&e.kind!=="input")this.lose(s,t,e.kind==="timeout"?"timeout":"followup");
    else{t.wait=e.kind==="input"?"native":"uncertain";if(t.wait==="native")t.need=e.need??"permission";status(t,S.INPUT_REQUIRED,e.kind==="input"?"Codex Cloud requires native input or approval. Open Codex Cloud; this provider cannot answer it.":"Cloud work may be submitted or incomplete. Inspect native Codex Cloud before any retry; the provider will not retry automatically.");}}
  }finally{s.updatedAt=now();delete s.interruptAsked;(t.metadata[CODEX_META]??={}).sessionState=t.status.state;this.store.save();}
 }

 /* The A2A door. */
 async send(p){
  const {m,text,meta}=validated(p);const key=createHash("sha256").update(JSON.stringify(canonical([m.messageId,m.taskId??null,m.contextId??null,m.parts,meta]))).digest("hex");
  let t,s;
  const known=this.d.messages[key];if(known){t=this.task(known);s=this.session(t.contextId);if(t.wait==="auth"&&!this.locks.has(s.id))this.launch(s,t);return this.result(t,p);}
  if(m.taskId){
   t=this.task(m.taskId);s=this.session(t.contextId);if(m.contextId&&m.contextId!==s.id&&m.contextId!==s.threadId)throw bad("Context does not match task");
   if(this.locks.has(s.id))throw bad("Session is already working");
   if(t.wait==="repo"){
    let repo=meta.repo,branch=meta.branch;if(!repo){const match=/^([\w.-]+\/[\w.-]+)(?:@(.+))?$/.exec(text.trim());if(!match)throw bad("Reply with owner/name or owner/name@branch");repo=match[1];branch=match[2];}
    const selected={...t.request.meta,...meta,repo,...(branch?{branch}:{})};const env=await this.resolveEnv(selected);
    // The lookup takes time: the same reply, or another, may have started it meanwhile.
    if(t.wait!=="repo")return this.send(p);
    Object.assign(s,{repo,branch:env.branch,environmentId:env.id,nativeEnvironmentId:nativeEnv(env),projectRepo:env.project?env.repo:undefined,projectDefaultVerified:env.projectDefaultVerified===true});t.wait=undefined;
   } else if(t.wait==="auth") {
    if(Object.keys(meta).length)throw bad("Retry the held request without changing its environment");
    t.request.text=text;this.event(s,t,"user",text);t.history.push({messageId:m.messageId,role:"ROLE_USER",contextId:s.id,taskId:t.id,parts:[{text}]});
   } else throw bad("This task cannot accept another message; use its contextId for a completed session, or resolve native input in Codex Cloud. Never resubmit an uncertain turn.");
  }else if(m.contextId){
    s=this.session(m.contextId);const why=this.blocked(s);if(why)throw bad(why);
    if(Object.keys(meta).length)throw bad("Cloud resume cannot change environment or model; use only contextId and text");
    t=this.newTask(s,text,m.messageId);
  }else{
    const env=await this.resolveEnv(meta);
    // A repeat of this message may have started it during the lookup.
    if(this.d.messages[key])return this.send(p);
    s=this.create(env,meta.title??text.slice(0,100));t=this.newTask(s,text,m.messageId);
    if(!env){t.wait="repo";t.request.meta=meta;status(t,S.INPUT_REQUIRED,"Which GitHub repository should this work in? Reply with owner/name or owner/name@branch.");}
  }
  this.d.messages[key]=t.id;this.store.save();
  if(t.wait!=="repo")this.launch(s,t);
  return this.result(t,p);
 }
 async result(t,p){if(!p.configuration?.returnImmediately)await this.jobs.get(t.id);return {task:this.view(t,p.configuration?.historyLength)};}
 async rpc(method,p={}){
  try{return await this.dispatch(method,p);}
  catch(e){
   if(e instanceof NotFound)throw missing();
   if(e instanceof Refusal)throw bad(e.message);
   throw e;
  }
 }
 async dispatch(method,p){
  const pending=(s,note=this.pendingNote(s))=>({pending_permission:null,pending_question:null,pending_note:note});
  switch(method){
   case "SendMessage":return this.send(p);
   case "GetTask":return this.view(this.task(p.id),p.historyLength===undefined?undefined:positive(p.historyLength,100,10000));
   case "ListTasks":{let ts=Object.values(this.d.tasks).filter(t=>(!p.contextId||t.contextId===p.contextId)&&(!p.status||t.status.state===p.status)&&(!p.statusTimestampAfter||t.status.timestamp>p.statusTimestampAfter));ts.sort((a,b)=>a.id.localeCompare(b.id));const start=Number(p.pageToken??0);if(!Number.isSafeInteger(start)||start<0)throw bad("Invalid page token");const count=positive(p.pageSize,50);return {tasks:ts.slice(start,start+count).map(t=>{const x=this.view(t,p.historyLength);if(p.includeArtifacts===false)delete x.artifacts;return x;}),nextPageToken:start+count<ts.length?String(start+count):"",totalSize:ts.length};}
   case "sessions/list":return camel({sessions:this.newest(positive(p.limit,20)).map(s=>this.listed(s)),note:LIST_NOTE});
   case "sessions/get":{const s=this.session(p.sessionId);await this.checkPushed(s);return camel({session:{...this.detail(s),...pending(s,this.detailNote(s))}});}
   case "sessions/status":{
    const s=this.session(p.sessionId),t=this.d.tasks[s.lastTask];
    const r=this.read(s,{events:positive(p.events,30),messages:positive(p.messages,3,10),...(p.cursor===undefined?{}:{cursor:String(p.cursor)})});
    return {...camel({session:this.basics(s),state:this.state(s),recent:r.recent,next_cursor:r.nextCursor,messages:r.messages,messages_note:null,last_text_at:r.messages[0]?.at??null,last_event_at:r.lastEventAt,...pending(s)}),_meta:{[CODEX_META]:{freshness:"last_observed",taskState:t?.status.state??null,status:t?.status??null}}};
   }
   case "sessions/interrupt":return {sent:true,acknowledged:this.interrupt(this.session(p.sessionId))};
   case "sessions/rename":{
    const s=this.session(p.sessionId);
    if(typeof p.title!=="string"||p.title.length>200||!isTitle(p.title))throw bad("title must be one line of 1-200 visible characters");
    const title=p.title.trim();this.rename(s,title);return {title};
   }
   case "environments/list":{const limit=positive(p.limit,50);return {environments:await this.environmentList(limit),_meta:{[CODEX_META]:{bindings:this.environments.slice(0,limit).map(e=>({id:e.id,repo:e.repo,branch:e.branch}))}}};}
   case "environments/get":case "environments/create":case "environments/update":case "environments/requirements":throw no("Environments are not managed over A2A, where no owner is asked: use the MCP tools create_environment and set_environment_hosts, then name the id at a start");
   case "usage/get":case "usage/plan":{try{return camel(await this.cli.planUsage());}catch{throw new RpcError(-32000,"Cannot verify included ChatGPT plan usage; no usable allowance is reported.");}}
   case "CancelTask":throw no("Native Cloud cancellation is not supported by this CLI adapter; use Codex Cloud");
   default:throw no("Method not supported");
  }
 }
 /** The title kept here, as a start's is: the CLI cannot name a Cloud thread. */
 rename(s,title){s.title=title;this.store.save();}
 /** The CLI cannot cancel a Cloud turn: never acknowledged; the session's note says so. One that a limit stopped is not woken. */
 interrupt(s){
  const limit=this.d.tasks[s.lastTask]?.limit;if(limit&&!this.locks.has(s.id)){limit.stopped=true;this.store.save();}
  if(this.locks.has(s.id)){s.interruptAsked=true;this.store.save();}return false;}
}
export const LIST_NOTE="Only sessions started through this service; other Codex cloud threads are not listed.";
