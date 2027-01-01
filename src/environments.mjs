// The Cloud environments this service makes and the account has: kept apart
// from the configured ones, and used only by a start that names one. What was
// made is in the store, so a start in it needs no call of chatgpt-environments.
import {createHash,randomUUID} from "node:crypto";
import {BackendFailure,environmentSpec,GITHUB_REPO,Refusal,setupWithChecks,SignedOut} from "@kaperkunde/agent-sessions";
import {sessionTools} from "@kaperkunde/agent-sessions/mcp";
import {defineTool,ok} from "@kaperkunde/mcp";
import {z} from "zod";
import {CallRefused,ChatGptEnvironments,PublicationFailed} from "./chatgpt-environments.mjs";

const MAX_REPOS=10;
/** Answers carry the native id without its account part, which the shared contract's ids cannot hold. */
const localId=native=>native.slice(native.indexOf("~")+1);
const view=e=>({id:e.id,name:e.name,kind:"codex_cloud"});
const policyOf=({defaultHosts,allowedHosts})=>({type:"restricted",presets:defaultHosts?["package_managers"]:[],egress_rules:allowedHosts.map(host=>({host}))});
/** Whether a policy allows what was asked and nothing else. A www twin of an asked host is OpenAI's own rule. */
function exactly(policy,{defaultHosts,allowedHosts}){
 if(policy.type!=="restricted")return false;
 const has=new Set(policy.egress_rules.map(r=>r.host)),presets=policy.presets??[];
 return allowedHosts.every(h=>has.has(h))&&[...has].every(h=>allowedHosts.includes(h)||h.startsWith("www.")&&allowedHosts.includes(h.slice(4)))&&
  presets.every(p=>p==="package_managers")&&(presets.length>0)===defaultHosts;
}
/** What an environment reaches, in words for its owner. */
function reach(policy){
 if(policy.type==="unrestricted")return "the whole internet";
 if(policy.type==="disabled")return "nothing on the internet";
 return [policy.presets?.length?"OpenAI's package manager preset (package registries and GitHub's downloads)":null,...policy.egress_rules.map(r=>r.host)].filter(Boolean).join(", ")||"nothing on the internet";
}
const published=config=>(config.version_revision??1)>1;
const ready=config=>published(config)&&config.latest_ready_version_id===config.version_id;

export class CloudEnvironments{
 #last=Promise.resolve();
 constructor({cli,store,api=new ChatGptEnvironments({cli}),waitMs=60000,pollMs=3000}){
  this.cli=cli;this.store=store;this.api=api;this.waitMs=waitMs;this.pollMs=pollMs;
  /** By "name:" and the name without case: {id,nativeId,name,key,asked,published,draftId,approval,repos:[{repo,branch}]}. */
  this.made=store.data.cloudEnvironments??={};
 }
 /** One at a time: two calls for one name make one environment. */
 #serial(run){const next=this.#last.then(run);this.#last=next.catch(()=>{});return next;}
 async #signedIn(){
  try{await this.cli.auth();}
  catch(e){
   if(e?.kind==="auth")throw new SignedOut("Codex cloud is signed out: sign in on the service's sign-in page in PCP. Nothing was made or changed.");
   throw new BackendFailure("Could not verify the ChatGPT login. Nothing was made or changed.");
  }
 }
 /** Those a start can name besides the configured ones: made here, then the account's. Never fails. */
 async list(){
  const own=Object.values(this.made).filter(e=>e.published);
  let account=[];
  try{account=(await this.api.list()).map(e=>({id:localId(e.id),nativeId:e.id,name:e.name}));}
  catch(e){if(!(e instanceof SignedOut))console.error("The account's Codex environments could not be listed: "+(e instanceof CallRefused?"OpenAI answered "+(e.status===null?"something this service does not know":"HTTP "+e.status):"no answer"));}
  return [...own,...account.filter(a=>!own.some(e=>e.nativeId===a.nativeId))];
 }
 /** The one of this id as {id,nativeId,repos}, or null. */
 async find(id){
  const own=Object.values(this.made).find(e=>e.id===id);
  if(own&&!own.published)throw new Refusal("That environment is not published yet: call create_environment again with the same settings. Nothing was submitted.");
  if(own)return own;
  const there=(await this.api.list()).find(e=>localId(e.id)===id);
  if(!there)return null;
  const repos=await Promise.all(there.repositories.map(async r=>({repo:await this.api.repositoryName(r.repository_id),branch:r.ref.replace(/^refs\/heads\//,"")})));
  return {id,nativeId:there.id,name:there.name,repos};
 }
 create(spec,repos=[]){return this.#serial(async()=>{
  await this.#signedIn();
  const lower=spec.name.toLowerCase(),slot="name:"+lower,asked=createHash("sha256").update(JSON.stringify([spec,repos.map(r=>r.toLowerCase())])).digest("hex");
  let entry=this.made[slot],config;
  if(entry?.nativeId){
   try{config=await this.api.get(entry.nativeId);}
   catch(e){
    if(e.status!==404)throw e;
    // Removed in ChatGPT since.
    delete this.made[slot];this.store.save();entry=undefined;
   }
   if(entry?.published)return this.#there(entry,config);
  }
  if(entry&&entry.asked!==asked){
   if(entry.nativeId)throw new Refusal("An environment of that name was begun with other settings and is not published. Ask for those again to finish it, or choose another name.");
   entry=undefined;
  }
  if(!entry){
   const same=(await this.api.list({shared:false})).find(e=>e.name.trim().toLowerCase()===lower);
   if(same)return this.#there({id:localId(same.id),name:same.name},await this.api.get(same.id));
  }
  if(!config){
   const repositories=[],link=repos.length?await this.api.githubLink():null;
   for(const repo of repos)repositories.push(await this.api.repository(repo,link));
   // Kept before the call: after a lost answer, the same key gives the same environment.
   entry??={name:spec.name,key:randomUUID(),asked,published:false};
   entry.repos=repos.map((repo,i)=>({repo,branch:repositories[i].ref}));
   this.made[slot]=entry;this.store.save();
   try{config=await this.api.create({key:entry.key,name:spec.name,repositories,policy:policyOf(spec.network),installScript:setupWithChecks(spec)});}
   catch(e){if(e.status>=400&&e.status<500){delete this.made[slot];this.store.save();}throw e;}
   entry.nativeId=config.id;entry.id=localId(config.id);this.store.save();
  }
  config=await this.#publish(entry,config,spec.network);
  return {environment:view(entry),created:true,note:"Made and published, private to this account. Network access: its sessions reach "+reach(config.network_policy)+", and no other host. "+
   (repos.length?"It checks out "+repos.join(", ")+": start_session names one of them with this environment_id.":"It has no repository: start_session takes this environment_id only without a repo.")+
   (spec.setupScript||spec.toolchain.length?" Its setup was not tried here.":"")+this.#readiness(config)};
 });}
 /** One of that name that was there: left as it is, and said what it reaches. */
 #there(entry,config){
  return {environment:view(entry),created:false,note:"An environment of this name was there already and was left as it is, so it may not be the one asked for. Network access: its sessions reach "+reach(config.network_policy)+". For other settings choose a new name"+(entry.published?", or change its hosts with set_environment_hosts.":".")};
 }
 #readiness(config){return ready(config)?"":" OpenAI is still preparing it: a start in it may be refused for a few minutes.";}
 /** Puts a config's draft in force, once it is sure to allow what was asked and no more. */
 async #publish(entry,config,network){
  // Published already when only the answer was lost.
  if(!published(config)||config.draft){
   if(!config.draft)config=await this.api.saveDraft(config,{network_policy:policyOf(network)});
   if(!config.draft)throw new CallRefused("save the environment's draft",null);
   entry.draftId=config.draft.id;this.store.save();
   if(!exactly(config.draft.network_policy,network))throw new BackendFailure("OpenAI saved other network access than was asked for, so the environment was not published. Look at it in ChatGPT (Settings > Codex Cloud > Environments).");
   const before=config.version_id;
   config=await (published(config)?this.api.publishAgain(config):this.#publishFirst(entry,config));
   if(config.version_id===before)throw new CallRefused("publish the environment",null);
  }
  if(!exactly(config.network_policy,network))throw new BackendFailure("The published environment has other network access than was asked for: its sessions reach "+reach(config.network_policy)+". Correct or delete it in ChatGPT (Settings > Codex Cloud > Environments).");
  entry.published=true;delete entry.draftId;delete entry.approval;this.store.save();
  // It is published whatever comes of this: only the note depends on it.
  const until=Date.now()+this.waitMs;
  while(!ready(config)&&Date.now()<until){
   await new Promise(r=>setTimeout(r,this.pollMs));
   try{config=await this.api.get(config.id);}catch{break;}
  }
  return config;
 }
 /** The key is kept before the call, so that asking again goes on with a publication under way. */
 async #publishFirst(entry,config){
  const {id,revision}=config.draft;
  if(entry.approval?.draftId!==id||entry.approval.revision!==revision){entry.approval={draftId:id,revision,key:randomUUID()};this.store.save();}
  try{return await this.api.publishFirst(config,entry.approval.key);}
  catch(e){if(e instanceof PublicationFailed){delete entry.approval;this.store.save();}throw e;}
 }
 setHosts(id,network){return this.#serial(async()=>{
  await this.#signedIn();
  const entry=Object.values(this.made).find(e=>e.id===id&&e.published);
  if(!entry)throw new Refusal("Only an environment this service made and published can be changed here. Change others in ChatGPT, or make a new one with create_environment.");
  let config;
  try{config=await this.api.get(entry.nativeId);}
  catch(e){if(e.status===404)throw new Refusal("That environment is no longer there: it was deleted in ChatGPT. Make a new one with create_environment.");throw e;}
  const before=reach(config.network_policy);
  if(config.draft&&config.draft.id!==entry.draftId)throw new Refusal("The environment has changes in ChatGPT that are not published, and publishing here would put them in force too. Publish or discard them there first. Nothing was changed.");
  if(config.draft||!exactly(config.network_policy,network)){
   config=await this.api.saveDraft(config,{network_policy:policyOf(network)});
   config=await this.#publish(entry,config,network);
  }
  return {environment:view(entry),note:"Published. Network access: new sessions in it reach "+reach(config.network_policy)+", and no other host. Before, they reached "+before+"."+this.#readiness(config)};
 });}
}

const WIDENS="This gives Codex sessions network access they do not have by default: have the owner approve it each time (suggested level: ask), and name every host. Only the hosts named are added, never all internet access.";
/**
 * create_environment with the repositories an environment checks out, which
 * the shared tool has no argument for yet: a saved Codex environment brings its
 * own, as the CLI sends none beside --env. Else it is the shared tool.
 */
export function environmentTools(cloud,backend){
 if(!cloud)return [];
 const shared=sessionTools({...backend,environments:{...backend.environments,async create(){}},notes:{...backend.notes,create_environment:WIDENS+" It is published at once, private to the account, and start_session takes its id. It uses calls OpenAI does not document, and says so when they stop working."}}).find(t=>t.name==="create_environment");
 const hosts=shared.input.shape;
 return [
  defineTool({
   name:shared.name,title:shared.title,description:shared.description,output:shared.output,annotations:shared.annotations,
   input:shared.input.extend({repos:z.array(z.string().max(140)).max(MAX_REPOS).default([]).describe("The GitHub repositories it checks out, as owner/name, each on its default branch. A start in it names one of them; without any, it takes only starts without a repository.")}),
   async run(a){
    const spec=environmentSpec({name:a.name,setupScript:a.setup_script,toolchain:a.toolchain,defaultHosts:a.default_hosts,allowedHosts:a.allowed_hosts});
    for(const r of a.repos)if(!GITHUB_REPO.test(r))throw new Refusal("repos holds GitHub repositories as owner/name.");
    const repos=[...new Map(a.repos.map(r=>[r.toLowerCase(),r])).values()];
    // Each is checked out under its own name.
    if(new Set(repos.map(r=>r.toLowerCase().split("/")[1])).size!==repos.length)throw new Refusal("Two of the repositories have the same name, so they cannot be checked out beside each other: make an environment for each.");
    return ok(await cloud.create(spec,repos));
   },
  }),
  defineTool({
   name:"set_environment_hosts",title:"Change a Codex cloud environment's hosts",
   description:"Replace the hosts an environment made with create_environment reaches, and publish it again. New sessions in it get the change. "+WIDENS,
   input:z.object({environment_id:z.string().min(3).max(128).describe("The id create_environment gave."),default_hosts:hosts.default_hosts,allowed_hosts:hosts.allowed_hosts.removeDefault().describe("All the hosts it may reach from now on, at most 20 exact names: one left out is taken away.")}),
   output:z.object({environment:shared.output.shape.environment,note:z.string().describe("What it reaches now, and reached before.")}),
   annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:true},
   async run(a){
    const {network}=environmentSpec({name:"hosts",defaultHosts:a.default_hosts,allowedHosts:a.allowed_hosts});
    return ok(await cloud.setHosts(a.environment_id,network));
   },
  }),
 ];
}
