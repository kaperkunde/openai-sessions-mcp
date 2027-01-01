// Every undocumented OpenAI call this service makes, and nothing else. OpenAI
// documents making and publishing a Cloud environment only in its web and
// desktop app, so these are the calls that app itself makes: the addresses,
// methods and fields are read from the client code chatgpt.com serves to
// anybody (1 January 2027), not guessed. They can change without notice: then
// each fails with a message that says so, and sessions go on without them.
//
// Only the ChatGPT sign-in the Codex CLI keeps is used, as the CLI's own file
// has it. No token, account or answer text leaves here, in an error or a log.
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {BackendFailure,Refusal,SignedOut} from "@kaperkunde/agent-sessions";
import {z} from "zod";
import {CLOUD_ENV_ID} from "./cli.mjs";

const ORIGIN="https://chatgpt.com";
const CONFIGS="/api/codex-cloud/v1/environment-configs";
const REPOSITORIES="/backend-api/wham/github/repositories/";
/** ChatGPT's own GitHub connection, as its repository picker names it. */
const GITHUB_CONNECTOR="connector_76869538009648d5b282a4bb21c3d157";
const PAGE=20,MAX_PAGES=10;
/** The account's default environment: in no list of saved ones. */
const BASE=/(?:^|~)(?:asenvcfg|cecfg)_base$/;

const Id=z.string().regex(CLOUD_ENV_ID);
const Policy=z.discriminatedUnion("type",[
 z.object({type:z.literal("disabled")}),z.object({type:z.literal("unrestricted")}),
 z.object({type:z.literal("restricted"),presets:z.array(z.string()).optional(),egress_rules:z.array(z.object({host:z.string()}))}),
]);
const Checkouts=z.array(z.object({repository_id:z.string().min(1),ref:z.string()}));
const Config=z.object({
 id:Id,name:z.string(),version_id:z.string().min(1),version_revision:z.number().int().positive().optional(),
 status:z.string(),latest_ready_version_id:z.string().nullish(),network_policy:Policy,
 draft:z.object({id:z.string().min(1),base_version_id:z.string().min(1),revision:z.number().int().nonnegative(),network_policy:Policy}).nullish(),
});
const Page=z.object({data:z.array(z.object({id:z.string().min(1),name:z.string(),version_revision:z.number().optional(),repositories:Checkouts})),next_cursor:z.string().nullable()});
const Repository=z.object({id:z.union([z.string(),z.number()]).transform(String),repository_full_name:z.string().min(1),default_branch:z.string().nullish()});
const Found=z.object({repositories:z.array(Repository)});

/** A call OpenAI answered with a refusal; status is null when its answer was not understood. */
export class CallRefused extends BackendFailure{
 constructor(step,status){
  super("OpenAI did not accept the call to "+step+" ("+(status===null?"its answer was not understood":"HTTP "+status)+"). "+
   (status===403?"This account or its workspace may not be allowed to do it, or OpenAI closed the call to this service. ":"")+
   "OpenAI documents no such call and may have changed it: until this service is updated, do it in ChatGPT (Settings > Codex Cloud > Environments). Other sessions are not affected.");
  this.status=status;
 }
}
function expired(token){
 try{const {exp}=JSON.parse(Buffer.from(token.split(".")[1],"base64url").toString());return typeof exp==="number"&&exp*1000<Date.now()+60000;}
 catch{return false;}
}
export class ChatGptEnvironments{
 constructor({cli,request=fetch}){this.cli=cli;this.request=request;}
 /** The CLI's ChatGPT sign-in, or null. An API key is never used. */
 async #signIn(){
  try{
   const {auth_mode,tokens}=JSON.parse(await readFile(join(this.cli.env.CODEX_HOME,"auth.json"),"utf8"));
   return (auth_mode??"chatgpt")==="chatgpt"&&tokens?.access_token&&tokens.account_id?{token:tokens.access_token,account:tokens.account_id}:null;
  }catch{return null;}
 }
 async #call(step,method,path,schema,{body,timeoutMs=30000}={}){
  let login=await this.#signIn();
  // Only the CLI renews its sign-in, so that the two never hold different ones.
  if(login&&expired(login.token)){await this.cli.refreshLogin();login=await this.#signIn();}
  for(let renewed=false;;renewed=true){
   if(!login)throw new SignedOut("Codex cloud is signed out: sign in on the service's sign-in page in PCP.");
   let response,answer;
   try{
    response=await this.request(ORIGIN+path,{method,redirect:"manual",signal:AbortSignal.timeout(timeoutMs),
     headers:{authorization:"Bearer "+login.token,"chatgpt-account-id":login.account,"content-type":"application/json","user-agent":"openai-sessions-mcp"},
     ...(body===undefined?{}:{body:JSON.stringify(body)})});
    if(response.ok)answer=await response.text();else await response.body?.cancel();
   }catch{throw new BackendFailure("OpenAI could not be reached to "+step+", or did not answer in time. Whether it was done is not known: asking for the same again is safe.");}
   if(response.status===401&&!renewed){await this.cli.refreshLogin();login=await this.#signIn();continue;}
   if(response.status===401)throw new SignedOut("OpenAI did not accept this service's sign-in to "+step+": sign in again on its sign-in page in PCP.");
   if(!response.ok)throw new CallRefused(step,response.status||null);
   let json;try{json=JSON.parse(answer);}catch{}
   const read=schema.safeParse(json);
   if(!read.success)throw new CallRefused(step,null);
   return read.data;
  }
 }
 /** The saved environments a session can start in: the account's own, and with `workspace` those shared with it. */
 async list({workspace=true}={}){
  const all=new Map();
  for(const scope of workspace?["user","workspace"]:["user"]){
   let cursor=null,pages=0;
   do{
    const page=await this.#call("list the environments","GET",CONFIGS+"?scope="+scope+"&limit=100&omitDraft=true"+(cursor?"&cursor="+encodeURIComponent(cursor):""),Page,{timeoutMs:10000});
    for(const e of page.data)if(e.version_revision>1&&CLOUD_ENV_ID.test(e.id)&&!BASE.test(e.id)&&!all.has(e.id))all.set(e.id,e);
    cursor=page.next_cursor;
   }while(cursor&&++pages<MAX_PAGES);
  }
  return [...all.values()];
 }
 get(id){return this.#call("read the environment","GET",CONFIGS+"/"+encodeURIComponent(id),Config);}
 /** Makes one without OpenAI's setup chat, which would spend the allowance. The same key never makes a second. */
 create({key,name,repositories,policy,installScript}){
  return this.#call("make the environment","POST",CONFIGS,Config,{body:{idempotency_key:key,name,repositories,network_policy:policy,share_settings:"private",start_onboarding:false,...(installScript?{install_script:installScript}:{})}});
 }
 /** Saves changes as the environment's draft; nothing is in force until it is published. */
 saveDraft(config,changes){
  return this.#call("save the environment's draft","PATCH",CONFIGS+"/"+encodeURIComponent(config.id)+"/draft",Config,{body:{base_version_id:config.version_id,...(config.draft?{expected_revision:config.draft.revision}:{}),update_container:false,...changes}});
 }
 publish(config){
  return this.#call("publish the environment","POST",CONFIGS+"/"+encodeURIComponent(config.id)+"/draft/approve",Config,{body:{expected_revision:config.draft.revision},timeoutMs:600000});
 }
 /** A repository as an environment checks it out, on its default branch: what ChatGPT's GitHub connection shows. */
 async repository(name){
  const short=name.split("/")[1];
  for(let page=1;page<=MAX_PAGES;page++){
   const query=new URLSearchParams({query:short,limit:String(PAGE),page:String(page),connector_id:GITHUB_CONNECTOR});
   const {repositories}=await this.#call("look up the repository","GET",REPOSITORIES+"search/all-installations?"+query,Found);
   const found=repositories.find(r=>r.repository_full_name.toLowerCase()===name.toLowerCase());
   if(found?.default_branch)return {repository_id:found.id,ref:found.default_branch,mount_path:found.repository_full_name.split("/")[1]};
   if(found)throw new Refusal(name+" has no default branch yet: push a first commit to it.");
   if(repositories.length<PAGE)break;
  }
  throw new Refusal("ChatGPT's GitHub connection does not show "+name+": the owner gives it access in ChatGPT's GitHub settings, or the name is wrong. No environment was made.");
 }
 /** The owner/name of a repository an environment names by id. */
 async repositoryName(id){return (await this.#call("look up the repository","GET",REPOSITORIES+encodeURIComponent(id),z.object({repository_full_name:z.string().min(1)}))).repository_full_name;}
}
