// The Agent Sessions provider seam over the Codex Cloud provider: only what
// Codex has. No prompts (the CLI cannot answer them), side questions,
// models, token usage, priority, connectors or extra repositories. No archive or
// deletion: the CLI's own commands for those refuse --cloud, and forgetting the
// record kept here would leave the thread in Codex Cloud. A rename sets
// the title kept here: only Codex's interactive UI can rename the Cloud thread.
import {randomUUID} from "node:crypto";
import {BackendFailure,markStarted,Refusal,SignedOut} from "@kaperkunde/agent-sessions";
import {CREATE_NOTE} from "./environments.mjs";
import {UNVERIFIED_ALLOWANCE,sessionUrl,DEFAULT_NOTE,NO_REPO_NOTE,LIST_NOTE,S,VERSION} from "./provider.mjs";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** startWaitMs: how long a start or send waits for Cloud's first word. */
export function codexBackend(provider,{signin,startWaitMs=60000}={}){
 /** Refused before anything is recorded or submitted. */
 async function signedIn(){
  try{await provider.cli.auth();}
  catch(e){
   if(e?.kind==="auth")throw new SignedOut("Codex cloud is signed out: sign in on the service's sign-in page in PCP. Nothing was submitted.");
   throw new BackendFailure("Could not verify the ChatGPT login. Nothing was submitted.");
  }
 }
 /** Waits until Cloud took the turn; throws what went wrong before that. */
 async function submitted(s,t,started){
  let timer;
  const late=await Promise.race([started.then(()=>false),new Promise(r=>{timer=setTimeout(()=>r(true),startWaitMs);})]);
  clearTimeout(timer);
  if(late)return "Codex cloud has not confirmed the submission yet: read session_status, and do not send it again.";
  if(t.wait==="auth")throw new SignedOut("Codex cloud is signed out. Nothing was submitted.");
  // A start that Cloud stopped after it named the thread did make a session: its note says how it goes on.
  if(t.limit&&(t.limit.unsent||!s.threadId||t.id!==s.id+":0"))throw new Refusal(provider.pendingNote(s));
  if(t.limit)return provider.pendingNote(s);
  if(t.admissionDenied)throw new Refusal(UNVERIFIED_ALLOWANCE);
  if(t.wait==="unsent")throw new (t.unsent==="busy"?Refusal:BackendFailure)(provider.pendingNote(s));
  if(t.status.state===S.FAILED)throw new BackendFailure("Could not verify the ChatGPT login. Nothing was submitted.");
  if(t.wait==="lost")throw new BackendFailure("Codex cloud did not confirm the message. "+provider.pendingNote(s));
  if(t.wait==="uncertain")throw new BackendFailure("Cloud submission could not be confirmed"+(t.diagnostic?" ("+t.diagnostic+")":"")+". It may have been submitted: inspect Codex cloud, and do not send it again.");
  return provider.pendingNote(s);
 }
 const backend={
  provider:{kind:"codex_cloud",name:"Codex cloud",version:VERSION},
  limits:{extra_repos:0},
  // Shared protocol >= next release must preserve branch omission.
  providerDefaultBranch:true,
  // start answers an empty repos list: a session in the default Cloud environment without a project.
  optionalRepo:true,
  notes:{
   create_environment:CREATE_NOTE,
   list_sessions:"These sessions cannot be deleted or archived from here: Codex cloud's CLI offers neither for a Cloud thread.",
   start_session:"Use an explicit saved environment for a specified branch. With no branch and no saved binding, Codex provisions the GitHub project in its default Cloud environment; repository access is checked by Codex. A named branch may use the default project only when GitHub confirms, immediately before launch, that it is the repository's default (a private repository needs the service's own read-only GitHub token for that; otherwise leave the branch out to start on the default); this is not a native pinned branch. No local repository is cloned. With repo left out, it runs in the default Cloud environment without a repository, and none can be attached to it later; leave branch and any saved environment out too. Each session on a repository is told to push to a branch of its own; get_session gives it as branch once GitHub shows it with changes, and null while nothing is known to be pushed; its pending_note says when that could not be checked, which does not mean that nothing was pushed.",
   send_message:"Codex cloud takes a message only once the previous turn is confirmed complete. The exception is a session in state stalled: this service lost its turn (it restarted, or the turn ran for more than 12 hours) and cannot look it up again, or a later message failed or found the thread busy with another turn. Its pending_note says which. Check in Codex cloud that no turn is running, then send a message to go on in the same thread. A session that a usage limit stopped takes a message after the reset. Its pending_note says whether this service goes on with it by itself then, also with a message refused for the limit: do not send that one again.",
   interrupt_session:"Codex cloud cannot cancel a turn: it answers acknowledged: false and the turn goes on; stop it in Codex cloud. A session that a usage limit stopped does not go on by itself after this.",
   rename_session:"It is the title this service keeps, also while a turn runs: Codex cloud's CLI cannot rename a thread from here, so Codex cloud's own page keeps its name for it.",
  },
  sessionId(value){
   const v=String(value).trim();
   if(!UUID.test(v))throw new Refusal("That is not a session id: pass an id list_sessions or start_session gave.");
   return provider.find(v)?.id??v;
  },
  async list(limit){return {sessions:provider.newest(limit).map(s=>provider.listed(s)),note:LIST_NOTE};},
  async get(id){const s=provider.session(id);await provider.checkPushed(s);return {session:provider.detail(s),waiting:{note:provider.detailNote(s)}};},
  async status(id,query){
   const s=provider.session(id),r=provider.read(s,query);
   return {session:provider.basics(s),state:provider.state(s),recent:r.recent,nextCursor:r.nextCursor,messages:r.messages,messagesNote:null,lastEventAt:r.lastEventAt,waiting:{note:provider.pendingNote(s)}};
  },
  async send(id,message){
   const s=provider.session(id);
   let why=provider.blocked(s);if(why)throw new Refusal(why);
   await signedIn();
   // Checked again: another message may have gone in while the login was checked.
   why=provider.blocked(s);if(why)throw new Refusal(why);
   const t=provider.newTask(s,message,randomUUID());
   await submitted(s,t,provider.launch(s,t));
  },
  async interrupt(id){return provider.interrupt(provider.session(id));},
  async start(spec){
   const [target]=spec.repos;
   const env=target?await provider.resolveEnv({...target,environmentId:spec.environmentId}):await provider.noRepoEnv(spec.environmentId);
   await signedIn();
   const s=provider.create(env,spec.title),t=provider.newTask(s,spec.task,randomUUID());
   let note;
   try{note=await submitted(s,t,provider.launch(s,t));}
   catch(e){
    // Signed out, or a login that could not be checked: nothing was submitted.
    if(t.wait==="auth"||t.status.state===S.FAILED)throw e;
    throw markStarted(e,s.id);
   }
   return {sessionId:s.id,url:sessionUrl(s.threadId),title:s.title,environmentId:env.id,launchId:null,repos:target?[env.repo]:[],connectors:[],listed:true,note:[note,target?null:NO_REPO_NOTE,env.projectDefaultVerified?DEFAULT_NOTE:null].filter(Boolean).join(" ")||null};
  },
  titles:{async set(id,title){provider.rename(provider.session(id),title);}},
  environments:{async list(limit){return provider.environmentList(limit);},...(provider.cloud?{repos:true,create:spec=>provider.cloud.create(spec)}:{})},
  usage:{async plan(){try{return await provider.cli.planUsage();}catch{throw new BackendFailure("Cannot verify included ChatGPT plan usage; no usable allowance is reported.");}}},
 };
 if(signin)backend.signin=signin;
 return backend;
}
