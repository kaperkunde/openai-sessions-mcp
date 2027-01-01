// Official managed Codex Cloud CLI (0.180.0). Never invoke local exec or a paid API key.
import {spawn,execFileSync,execFile} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {readPlanUsage} from "./usage.mjs";
// Native Cloud configuration IDs may be account-qualified (owner~asenvcfg_...).
export const CLOUD_ENV_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:~[A-Za-z0-9][A-Za-z0-9_-]*)?$/;
export const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export class CliFailure extends Error {
  constructor(kind, message, uncertain = false, threadId = null, need = null, diagnostic = null) { super(message); this.kind=kind; this.uncertain=uncertain; this.threadId=threadId; this.need=need; this.diagnostic=diagnostic; }
}
// What CLI 0.180.0 and its server say when a thread already runs a turn, such as one started on ChatGPT's own page.
const BUSY=/thread already has an active (?:or pending )?turn/i;
// Its words for the plan's limit, which end a turn. Not its warnings before one, nor a 429 or an empty credit balance:
// those do not say that the turn ended, or that a reset helps.
const USAGE_LIMIT=/\b(?:hit|reached|exceeded) your (?:[\w'’-]+ ){0,3}usage limit\b|usage[ _]limit[ _](?:has been )?(?:reached|exceeded)/i;
const UNCLASSIFIED="Unclassified CLI failure";
// Classify only fixed categories, never retain or return raw stderr, URLs, tokens or response bodies.
export function cloudFailureCategory(stderr){
 if(stderr.includes("Not inside a trusted directory and --skip-git-repo-check was not specified."))return "Local Git-directory preflight failed";
 if(/unrecognized subcommand|unexpected argument|invalid value.*--env|Usage: codex/i.test(stderr))return "CLI arguments rejected";
 if(/(?:github|repository).*(?:not found|not authorized|access denied|permission denied|not connected)/i.test(stderr))return "GitHub repository access rejected or unavailable";
 if(/(?:environment|configuration).*(?:not found|not available|invalid|unpublished|does not exist)|(?:invalid|unknown) (?:saved )?environment/i.test(stderr))return "Saved environment rejected or unavailable";
 if(USAGE_LIMIT.test(stderr)||/rate limit|quota|ordinary usage|spend control|credits|HTTP (?:429|402)|status (?:429|402)/i.test(stderr))return "Cloud quota or spend restriction";
 if(/HTTP (?:401|403)|status (?:401|403)|unauthorized|forbidden|not authenticated|sign in|not signed in/i.test(stderr))return "Cloud authentication or access rejected";
 if(/TLS|certificate|DNS|network|connection|transport|timed out|timeout|could not connect/i.test(stderr))return "Cloud transport failure";
 if(/JSON-RPC|invalid params|preflight|not supported/i.test(stderr))return "Cloud request rejected";
 return UNCLASSIFIED;
}
/**
 * What the service's log may keep of a failure no category fits: its last lines,
 * with only plain words and HTTP statuses left in. Quoted text, names, addresses,
 * paths, ids, and what follows a credential's label are masked.
 */
export function failureClue(text){
 const lines=text.replace(/\x1b\[[0-9;]*[A-Za-z]/g,"").split(/[\r\n]+/).map(l=>l.trim()).filter(Boolean).slice(-3);
 const word=(w,i)=>/^[(]?(?:[a-z]{1,16}(?:'[a-z]{1,2})?|[1-5]\d\d|Codex|Cloud|ChatGPT|HTTP|RPC|JSON|Error|Caused)[).,:;!?]*$/.test(w)||i===0&&/^[A-Z][a-z]{1,15}[.,:;]?$/.test(w)?w:"[…]";
 return lines.map(l=>l
  .replace(/(?<![A-Za-z])(["'`]).*?(?:\1(?![A-Za-z])|$)/g," […] ")
  .replace(/\b(password|passwd|secret|token|key|cookie|authorization|credential|code)s?\s*[:=].*$/i,"$1: […]")
  .replace(/\bbearer\b.*$/i,"[…]")
  .split(/\s+/).filter(Boolean).map(word).join(" ").replace(/\[…\](?: \[…\])+/g,"[…]")).join(" | ").slice(0,400)||"no text";
}
// What a native stop waits on. The CLI only says so in words: a line that names
// an approval or permission is a permission prompt, one that names only input,
// an answer or a question is a question. Null when the line is no native stop.
export function nativeNeed(stderr) {
  const line=stderr.split("\n").find(l=>/(?:needs|requires|waiting for|awaiting) (?:your |a |an )?(?:human |user )?(?:approval|input|permission|answer|reply)|(?:approval|input|permission|an answer)(?: is)? required/i.test(l));
  if (!line) return null;
  return /approval|permission/i.test(line) ? "permission" : "question";
}
export const PROJECT_REPO = /^(?!.*\.git$)[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/i;
// GitHub's public HEAD needs no credential. This is the default at preflight,
// not a native pinned branch; private repositories go to tokenDefaultBranch.
export function parsePublicDefaultHead(output){
 const lines=String(output).trim().split(/\r?\n/);
 if(lines.length!==2)return null;
 const match=/^ref: refs\/heads\/([A-Za-z0-9][A-Za-z0-9._/-]{0,199})\tHEAD$/.exec(lines[0]);
 if(!match||match[1].includes("..")||! /^(?:[0-9a-f]{40}|[0-9a-f]{64})\tHEAD$/.test(lines[1]))return null;
 return match[1];
}
/** git ls-remote on a public GitHub repository, without credentials: its output, or null when it could not be read. */
async function publicRefs(repo,source,flags,refs,run){
 if(typeof repo!=="string"||!PROJECT_REPO.test(repo))return null;
 let dir;
 try{
  dir=mkdtempSync(join(tmpdir(),"codex-public-head-"));
  const env={PATH:source.PATH??"/usr/bin:/bin",HOME:dir,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_COUNT:"0",GIT_TERMINAL_PROMPT:"0",GIT_ASKPASS:"/bin/false",SSH_ASKPASS:"/bin/false"};
  for(const key of ["SSL_CERT_FILE","SSL_CERT_DIR"])if(typeof source[key]==="string")env[key]=source[key];
  const args=["-c","credential.helper=","-c","http.followRedirects=false","-c","protocol.allow=never","-c","protocol.https.allow=always","ls-remote",...flags,"--","https://github.com/"+repo.toLowerCase(),...refs];
  return await new Promise(resolve=>run("git",args,{cwd:dir,env,timeout:10000,maxBuffer:16384,encoding:"utf8"},(error,stdout)=>resolve(error?null:stdout)));
 }catch{return null;}finally{if(dir)rmSync(dir,{recursive:true,force:true});}
}
export async function publicDefaultBranch(repo,source,run=execFile){
 const out=await publicRefs(repo,source,["--symref"],["HEAD"],run);
 return out===null?null:parsePublicDefaultHead(out);
}
const SHA=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The commits a public repository's refs are at, by full name; null when it could not be read. */
export async function publicHeads(repo,refs,source,run=execFile){
 const out=await publicRefs(repo,source,[],refs,run);
 return out===null?null:new Map(out.split(/\r?\n/).map(line=>line.split("\t")).filter(([sha,name])=>SHA.test(sha)&&refs.includes(name)).map(([sha,name])=>[name,sha]));
}
/** GitHub's REST API for a repository; without a token as anybody. */
const githubGet=(path,token,run)=>run("https://api.github.com/repos/"+path,{headers:{accept:"application/vnd.github+json",...(token?{authorization:"Bearer "+token}:{}),"user-agent":"openai-sessions-mcp","x-github-api-version":"2022-11-28"},redirect:"manual",signal:AbortSignal.timeout(10000)});
/** What `to` has that `from` has not: {commits, files}, both counts; null when it could not be read. */
export async function compareCommits(repo,from,to,token,run=fetch){
 try{
  const r=await githubGet(repo+"/compare/"+from+"..."+to+"?per_page=1",token,run);
  if(r.status!==200){await r.body?.cancel();return null;}
  const {ahead_by,files}=await r.json();
  return Number.isInteger(ahead_by)&&Array.isArray(files)?{commits:ahead_by,files:files.length}:null;
 }catch{return null;}
}
/**
 * Whether the branch at `head` changes anything: "changed", "unchanged" or
 * "unverified". start is the commit the start branch was at before the session,
 * base the one it is at now; either may be unknown.
 */
export async function judgeChange({start,base,head},compare){
 if(head===start)return "unchanged";
 const differs=d=>d.commits>0&&d.files>0;
 const now=base?await compare(base,head):null;
 if(now&&differs(now))return "changed";
 const since=!start?null:start===base?now:await compare(start,head);
 // All of it is in the start branch by now, but was not at the start: merged
 // work, or a checkout of a newer start branch. That cannot be told apart.
 return since&&!differs(since)?"unchanged":"unverified";
}
/** {sha}, {missing:true} for a 404 (which GitHub also answers for what it hides), or {} when it could not be read. */
async function tokenHead(repo,branch,token,run){
 const r=await githubGet(repo+"/branches/"+encodeURIComponent(branch),token,run);
 if(r.status!==200){await r.body?.cancel();return r.status===404?{missing:true}:{};}
 const sha=(await r.json())?.commit?.sha;
 return typeof sha==="string"&&SHA.test(sha)?{sha}:{};
}
/** The commit a branch (or else the default one) is at, for the service's own token; null when it could not be read. */
export async function tokenCommit(repo,branch,token,run=fetch){
 if(typeof repo!=="string"||!PROJECT_REPO.test(repo))return null;
 try{
  const name=branch??(await tokenDefaultBranch(repo,token,run)).branch;
  return name?(await tokenHead(repo,name,token,run)).sha??null:null;
 }catch{return null;}
}
/**
 * CloudCli.pushState with the service's own token. Commits take Contents: read.
 * With Metadata: read alone only the repository's events are left: they can show
 * that the branch was pushed, not what is on it, and GitHub publishes them late
 * or not at all, so their silence says nothing.
 */
export async function tokenPushState(repo,branch,{base,start},token,run=fetch){
 if(typeof repo!=="string"||!PROJECT_REPO.test(repo))return "unavailable";
 try{
  const own=await tokenHead(repo,branch,token,run);
  if(own.sha||own.missing){
   const from=await tokenCommit(repo,base,token,run);
   if(own.sha)return await judgeChange({start,base:from,head:own.sha},(a,b)=>compareCommits(repo,a,b,token,run));
   // Only a token that can read the start branch shows that this one is not there.
   if(from)return "none";
  }
  const r=await githubGet(repo+"/events?per_page=100",token,run);
  if(r.status!==200){await r.body?.cancel();return "unavailable";}
  // The last thing that happened to the branch counts; GitHub does not keep them in order.
  const [last]=(await r.json()).filter(({type,payload:p})=>type==="PushEvent"?p?.ref==="refs/heads/"+branch:["CreateEvent","DeleteEvent"].includes(type)&&p?.ref_type==="branch"&&p.ref===branch).sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
  return last!==undefined&&last.type!=="DeleteEvent"?"unverified":"pending";
 }catch{return "unavailable";}
}
/**
 * The default branch by GitHub's repository metadata, read with the service's
 * own read-only token: {branch}, or {reason} "denied" or "unavailable". Nothing
 * of the token, the answer or an error leaves here but that.
 */
export async function tokenDefaultBranch(repo,token,run=fetch){
 if(typeof repo!=="string"||!PROJECT_REPO.test(repo))return {reason:"denied"};
 try{
  const r=await githubGet(repo,token,run);
  if(r.status!==200){
   await r.body?.cancel();
   const limited=r.headers.get("x-ratelimit-remaining")==="0"||r.headers.has("retry-after");
   // A redirect is a renamed repository: not the one that was asked for.
   return {reason:[301,401,403,404].includes(r.status)&&!limited?"denied":"unavailable"};
  }
  const {full_name,default_branch}=await r.json();
  if(typeof full_name!=="string"||full_name.toLowerCase()!==repo.toLowerCase()||typeof default_branch!=="string"||!default_branch)return {reason:"unavailable"};
  return {branch:default_branch};
 }catch{return {reason:"unavailable"};}
}
export function cloudCommand({environmentId, threadId, projectRepo, noRepo}) {
  // The controller runs from private state, not the remote repository checkout.
  // The saved Cloud environment and native thread still select the remote target.
  if (threadId) {
    if (!THREAD_ID.test(threadId)) throw new CliFailure("invalid", "Cloud resume requires a thread UUID");
    return ["exec","resume","--cloud","--skip-git-repo-check","--json",threadId,"-"];
  }
  if(projectRepo!==undefined){
    if(environmentId!==undefined||typeof projectRepo!=="string"||!PROJECT_REPO.test(projectRepo))throw new CliFailure("invalid","Default Cloud project requires a valid GitHub owner/name and no saved environment");
    return ["exec","--cloud","--skip-git-repo-check","--json","-"];
  }
  // Asked for by name: a start that lost its target is still refused below.
  if(noRepo===true&&environmentId===undefined)return ["exec","--cloud","--skip-git-repo-check","--json","-"];
  if (typeof environmentId!=="string" || environmentId.length>200 || !CLOUD_ENV_ID.test(environmentId)) {
    throw new CliFailure("invalid","An explicitly configured saved Cloud environment is required");
  }
  return ["exec","--cloud","--env",environmentId,"--skip-git-repo-check","--json","-"];
}
export function isolatedEnv(source, codexHome) {
  // Do not forward API keys, access/workload tokens, or arbitrary connector credentials.
  const allowed=["PATH","HOME","USER","LANG","LC_ALL","LC_CTYPE","TZ","TMPDIR","SSL_CERT_FILE","SSL_CERT_DIR","SYSTEMROOT"];
  const env=Object.fromEntries(allowed.filter(k=>typeof source[k]==="string").map(k=>[k,source[k]]));
  if (!codexHome) throw new CliFailure("invalid","Dedicated CODEX_HOME is required");
  env.CODEX_HOME=codexHome;
  return env;
}
/**
 * How long a turn is followed: well beyond what a client waits for one, as
 * nothing can attach to it again. It only ends a CLI that hangs.
 */
export const TURN_TIMEOUT_MS=12*60*60*1000;
export class CloudCli {
  #githubToken;
  constructor({binary="codex",codexHome,cwd,timeoutMs=TURN_TIMEOUT_MS,env=process.env,githubToken}) {
    // Private, and never in this.env: Codex and git do not get it.
    this.#githubToken=githubToken?.trim()||null;
    this.binary=binary; this.env=isolatedEnv(env,codexHome); this.cwd=cwd; this.timeoutMs=timeoutMs;
  }
  /** Whether private default branches can be looked up. */
  get hasGithubToken(){return this.#githubToken!==null;}
  /** {branch}, or {reason}: "no_token", "denied" or "unavailable". The token is used only where the public lookup fails. */
  async defaultBranch(repo){
    const branch=await publicDefaultBranch(repo,this.env);
    if(branch)return {branch};
    return this.#githubToken?tokenDefaultBranch(repo,this.#githubToken):{reason:"no_token"};
  }
  /** The commit a branch (or else the default one) is at now; null when it could not be read. */
  async startCommit(repo,branch){
    const ref=branch===undefined?"HEAD":"refs/heads/"+branch,heads=await publicHeads(repo,[ref],this.env);
    if(heads)return heads.get(ref)??null;
    return this.#githubToken?tokenCommit(repo,branch,this.#githubToken):null;
  }
  /**
   * What GitHub shows of a branch a session was to push, against the branch it
   * started from (base, or else the default) and that one's commit then (start):
   * - changed: it is there, with changes of its own
   * - unchanged: it is there, without any
   * - none: it is not there
   * - unverified: it is there, but what is on it could not be compared
   * - pending: not seen yet, by a token that sees it late or not at all
   * - unavailable: it could not be checked
   * The token is used only where the public lookup fails.
   */
  async pushState(repo,branch,{base,start}={}){
    const ref="refs/heads/"+branch,from=base===undefined?"HEAD":"refs/heads/"+base,token=this.#githubToken;
    const heads=await publicHeads(repo,[ref,from],this.env);
    if(!heads)return token?tokenPushState(repo,branch,{base,start},token):"unavailable";
    if(!heads.has(ref))return "none";
    return judgeChange({start,base:heads.get(from),head:heads.get(ref)},async(a,b)=>await compareCommits(repo,a,b)??(token?compareCommits(repo,a,b,token):null));
  }
  async planUsage(){return readPlanUsage(this);}
  /** Has Codex renew its own sign-in, where it can; whether it did shows in its file. */
  async refreshLogin(){await readPlanUsage(this,15000,{refresh:true}).catch(()=>{});}
  async auth(env=this.env) {
    return await new Promise((resolve,reject)=>{
      const p=spawn(this.binary,["login","status"],{env,cwd:this.cwd,stdio:["ignore","pipe","pipe"]});
      let output="",done=false;
      const timer=setTimeout(()=>{p.kill(); finish(new CliFailure("unavailable","Codex login status timed out"));},15000);
      function finish(error,value){if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(value);}
      p.on("error",()=>finish(new CliFailure("unavailable","Codex executable could not be started")));
      for(const s of [p.stdout,p.stderr])s.on("data",b=>{if(output.length<8000)output+=b.toString();});
      p.on("close",code=>{
        // Explicit ChatGPT login only; never treat an API key or unknown output as plan-backed.
        const chatgpt=code===0&&/^Logged in using ChatGPT\b/im.test(output);
        if(!chatgpt)finish(new CliFailure("auth","Sign in to the authorized ChatGPT workspace using the dedicated Codex home. No work was submitted."));
        else finish(null,true);
      });
    });
  }
  async run(spec,onEvent) {
    const args=cloudCommand(spec);
    let projectDir;
    try{
      // The CLI takes the project from the origin of the directory it runs in; an
      // empty one of its own gives it none, whatever this.cwd is.
      if(!spec.threadId&&(spec.projectRepo||spec.noRepo))projectDir=mkdtempSync(join(tmpdir(),"codex-project-"));
      if(!spec.threadId&&spec.projectRepo){
        const gitEnv={PATH:this.env.PATH??"/usr/bin:/bin",HOME:projectDir,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null"};
        try{
          execFileSync("git",["init","--quiet","--template="],{cwd:projectDir,env:gitEnv,stdio:"ignore",timeout:10000});
          execFileSync("git",["remote","add","origin","https://github.com/"+spec.projectRepo],{cwd:projectDir,env:gitEnv,stdio:"ignore",timeout:10000});
        }catch{throw new CliFailure("invalid","Could not prepare credential-free local project metadata. Nothing was submitted.");}
      }
    return await new Promise((resolve,reject)=>{
      const childEnv=projectDir?{...this.env,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_COUNT:"0"}:this.env;
      const p=spawn(this.binary,args,{env:childEnv,cwd:projectDir??this.cwd,stdio:["pipe","pipe","pipe"]});
      let done=false,stderr="",reported="",turnFailed=false,malformed=false,callbackFailed=false;
      p.stderr.on("data",b=>{stderr=(stderr+b.toString()).slice(-8192);});
      const lines=createInterface({input:p.stdout,crlfDelay:Infinity});
      lines.on("line",line=>{
        if(!line.trim()) return;
        try{
          if(line.length>2000000){malformed=true;return;}
          const event=JSON.parse(line);
          if(!event||typeof event.type!=="string"){malformed=true;return;}
          // With --json the CLI may say why it failed here instead; kept only to classify it.
          const why=event.type==="error"?event.message:event.type==="turn.failed"?event.error?.message:null;
          if(typeof why==="string")reported=(reported+why+"\n").slice(-8192);
          if(event.type==="turn.failed")turnFailed=true;
          onEvent(event);
        }catch(e){if(e instanceof SyntaxError)malformed=true;else callbackFailed=true;}
      });
      const timer=setTimeout(()=>{p.kill();finish(new CliFailure("timeout","Local wait timed out. The Cloud turn may still be running; inspect it in Codex Cloud before retrying.",true));},this.timeoutMs);
      function finish(error,result){if(done)return;done=true;clearTimeout(timer);lines.close();error?reject(error):resolve(result);}
      p.once("error",()=>finish(new CliFailure("unavailable","Codex executable could not be started")));
      p.stdin.on("error",()=>{}); // EPIPE after a failed spawn/early remote rejection
      p.stdin.end(spec.prompt);
      p.once("close",code=>{
        if(done)return;
        // CLI PR #65586 exits on native approval/input and uncertain submission. Never forward raw stderr.
        const nativeId=stderr.match(/Cloud thread ([0-9a-f-]{36})/i)?.[1];
        const threadId=THREAD_ID.test(nativeId)?nativeId:null;
        if(/check cloud thread .*before retrying submission/i.test(stderr))return finish(new CliFailure("uncertain","Cloud submission outcome is uncertain; inspect the native thread before retrying.",true,threadId));
        const need=nativeNeed(stderr);
        if(need)return finish(new CliFailure("input","Codex Cloud requires your input or approval. Continue in the native Codex Cloud UI; this provider cannot answer it.",true,threadId,need));
        const said=reported+stderr;
        if(code!==0&&BUSY.test(said))return finish(new CliFailure("busy","Codex Cloud is running another turn in this thread and did not take the message. Try again once it has finished.",false,threadId));
        if(callbackFailed||malformed)return finish(new CliFailure("uncertain","Cloud event stream could not be processed completely; inspect the native thread.",true,threadId,null,"Cloud event stream not understood"));
        if((code!==0||turnFailed)&&USAGE_LIMIT.test(said))return finish(new CliFailure("limit","Codex Cloud stopped at the account's usage limit.",false,threadId));
        if(code!==0){
          const category=cloudFailureCategory(said);
          if(category===UNCLASSIFIED)console.error("Codex CLI failed for a reason this service does not know (thread "+(spec.threadId??threadId??"not named")+", exit "+code+"), redacted: "+failureClue(said));
          return finish(new CliFailure("uncertain","Codex Cloud command failed after launch; work may have been submitted. Inspect the native thread before retrying.",true,threadId,null,category));
        }
        finish(null,{exitCode:code});
      });
    });
    }finally{if(projectDir)rmSync(projectDir,{recursive:true,force:true});}
  }
}
