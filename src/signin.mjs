// The sign-in member: the official `codex login`, driven from PCP's page. The
// CLI waits for ChatGPT's redirect on the container's own loopback; the
// owner's browser cannot reach it, so the owner pastes the address it ended on
// and this service hands it to the waiting CLI. Nothing of it is stored or
// logged here, and the CLI alone exchanges it for tokens.
import {spawn} from "node:child_process";
import {BackendFailure,Refusal} from "@kaperkunde/agent-sessions";

const AUTH_HOST="auth.openai.com";
const LOOPBACK=new Set(["localhost","127.0.0.1"]);
const NEXT="Sign in on the page that opens. Your browser then lands on a localhost page that does not load: copy that whole address and paste it here as the code.";

export class CodexSignIn{
 constructor({cli,port=1455,pendingMs=600000,urlWaitMs=15000,exitWaitMs=30000}){
  Object.assign(this,{cli,port,pendingMs,urlWaitMs,exitWaitMs});this.pending=null;
 }
 async status(){
  let state;
  try{await this.cli.auth();state="signed_in";}
  catch(e){state=e?.kind==="auth"?"signed_out":"unavailable";}
  return {signed_in:state==="signed_in",state,email:null,organization:null,organization_id:null,plan:null,access_expires_at:null,renewable:null,login_pending:!!this.pending,login_pending_until:this.pending?.until??null};
 }
 async start(){
  this.close();
  const child=spawn(this.cli.binary,["login"],{env:this.cli.env,cwd:this.cli.cwd,stdio:["ignore","pipe","pipe"]});
  const pending={child,state:null,until:null,diagnostic:null};
  pending.exited=new Promise(resolve=>{child.once("close",resolve);child.once("error",()=>resolve(null));});
  this.pending=pending;
  pending.exited.then(()=>{if(this.pending===pending)this.close();});
  const url=await new Promise(resolve=>{
   let output="";const timer=setTimeout(()=>resolve(null),this.urlWaitMs);
   const done=value=>{clearTimeout(timer);resolve(value);};
   const read=chunk=>{
    if(output.length>16000)return;output+=chunk.toString();
    // Classify CLI failures; never retain or return raw stderr or callback contents.
    if(/Token exchange error:|token exchange failed/i.test(output))pending.diagnostic="OpenAI token exchange failed. Check container network and TLS trust, then start a fresh sign-in.";
    if(/Persist error:|credentials could not be saved/i.test(output))pending.diagnostic="The CLI could not save the sign-in. Check its private data volume, then start again.";
    for(const [found] of output.matchAll(/https:\/\/[^\s\x1b]+(?=[\s\x1b])/g)){
     const u=URL.parse(found);if(u?.host===AUTH_HOST&&u.searchParams.get("state"))return done(u);
    }
   };
   child.stdout.on("data",read);child.stderr.on("data",read);
   pending.exited.then(()=>done(null));
  });
  if(!url){if(this.pending===pending)this.close();throw new BackendFailure("The Codex CLI did not give a sign-in address. Is another sign-in using its port?");}
  pending.state=url.searchParams.get("state");
  pending.until=new Date(Date.now()+this.pendingMs).toISOString();
  pending.timer=setTimeout(()=>{if(this.pending===pending)this.close();},this.pendingMs);pending.timer.unref();
  return {url:url.href,expires_at:pending.until,next:NEXT};
 }
 async finish(code){
  const pending=this.pending;
  if(!pending?.state)throw new Refusal("No sign-in is waiting: start one first.");
  const pasted=URL.parse(code.trim());
  if(!pasted||pasted.protocol!=="http:"||!LOOPBACK.has(pasted.hostname)||pasted.port!==String(this.port)||pasted.pathname!=="/auth/callback"||pasted.username||pasted.password)
   throw new Refusal("Paste the whole address the browser ended on: it starts with http://localhost:"+this.port+"/auth/callback.");
  if(pasted.searchParams.get("state")!==pending.state)throw new Refusal("That address belongs to another sign-in: start again.");
  try{
   // Only ever the CLI's own loopback port, redirects included.
   let next=pasted.pathname+pasted.search;
   for(let hop=0;next&&hop<4;hop++){
    const answer=await fetch("http://127.0.0.1:"+this.port+next,{redirect:"manual",signal:AbortSignal.timeout(this.exitWaitMs)});
    await answer.body?.cancel();
    if(!answer.ok&&!(answer.status>=300&&answer.status<400))throw Error("refused");
    const to=URL.parse(answer.headers.get("location")??"",`http://127.0.0.1:${this.port}`);
    next=answer.status>=300&&to&&LOOPBACK.has(to.hostname)&&to.port===String(this.port)?to.pathname+to.search:null;
   }
  }catch{
   // Never the cause: it may name the address, which holds the code.
   this.close();throw new BackendFailure("The Codex CLI did not take the sign-in. Start again.");
  }
  let timer;
  const outcome=await Promise.race([pending.exited.then(code=>({code})),new Promise(r=>{timer=setTimeout(()=>r({timedOut:true}),this.exitWaitMs);})]);
  clearTimeout(timer);
  if(this.pending===pending)this.close();
  const now=await this.status();
  if(!now.signed_in)throw new BackendFailure(pending.diagnostic??(outcome.timedOut?"The Codex sign-in timed out. Start a fresh sign-in.":outcome.code!==0?"The Codex CLI exited without completing sign-in. Start again.":"The CLI finished, but ChatGPT login status is not signed in. Check the service settings and start again."));
  return {signed_in:true,email:null,organization:null};
 }
 close(){
  const pending=this.pending;this.pending=null;
  if(!pending)return;
  clearTimeout(pending.timer);if(pending.child.exitCode===null)pending.child.kill("SIGTERM");
 }
}
