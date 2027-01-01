// Read the official pinned Codex app-server's account rate limits. No direct
// backend calls, credential extraction, paid API fallback or raw RPC logging.
import {spawn} from "node:child_process";
import {StringDecoder} from "node:string_decoder";
const UNAVAILABLE="Cannot verify included ChatGPT plan usage; no usable allowance is reported.";
export class UsageUnavailable extends Error{
 /** plan: what was read, where it was a plan that does not admit a turn. */
 constructor(plan=null){super(UNAVAILABLE);this.plan=plan;}
}
const unavailable=()=>new UsageUnavailable();
const includedPlans=new Set(["free","go","plus","pro","prolite","promax","team","business","self_serve_business_prolite","enterprise","edu","edu_plus","edu_pro","sci","sci_plus"]);
function windowOf(window,minutes,key,label,now){
 if(window?.windowDurationMins!==minutes||typeof window.usedPercent!=="number"||!Number.isFinite(window.usedPercent)||window.usedPercent<0||window.usedPercent>100||
   typeof window.resetsAt!=="number"||!Number.isSafeInteger(window.resetsAt)||window.resetsAt*1000<=now||window.resetsAt*1000>now+(minutes+60)*60000)throw unavailable();
 return {key,label,used_percent:window.usedPercent,resets_at:new Date(window.resetsAt*1000).toISOString()};
}
// Kaido treats only five_hour and seven_day as shared windows. Do not mix
// model-specific buckets, infer entitlement from percentages, or map credits to tokens.
export function normalizePlanUsage(accountResult,rateResult,now=Date.now()){
 const account=accountResult?.account;
 if(account?.type!=="chatgpt"||!includedPlans.has(account.planType))throw unavailable();
 const limits=rateResult?.rateLimitsByLimitId===null?rateResult.rateLimits:rateResult?.rateLimitsByLimitId?.codex;
 if(!limits||limits.limitId!=="codex"&&limits.limitId!==null||limits.planType!==account.planType||
    limits.spendControlReached!==false||limits.credits?.hasCredits!==false||limits.credits?.unlimited!==false)throw unavailable();
 const five_hour=windowOf(limits.primary,300,"five_hour","5-hour",now);
 const seven_day=windowOf(limits.secondary,10080,"seven_day","Weekly",now);
 // Backend eligibility is authoritative, not a guess from reset time. A known
 // full shared window can still be displayed as exhausted (never as usable).
 if(rateResult.ordinaryUsageAllowed!==true&&!(rateResult.ordinaryUsageAllowed===false&&Math.max(five_hour.used_percent,seven_day.used_percent)===100))throw unavailable();
 if(limits.rateLimitReachedType!==null&&Math.max(five_hour.used_percent,seven_day.used_percent)!==100)throw unavailable();
 return {five_hour,weekly:[seven_day],extra_usage:{enabled:false,used_percent:null,used_credits:null,monthly_limit:null}};
}
// A displayable full window is not permission to start. Every turn reads fresh
// official account usage; never let a missing/ambiguous result admit work.
export function admissible(plan,now=Date.now()){
 const validWindow=(window,key)=>window?.key===key&&typeof window.used_percent==="number"&&Number.isFinite(window.used_percent)&&window.used_percent>=0&&window.used_percent<100&&
  typeof window.resets_at==="string"&&Date.parse(window.resets_at)>now;
 return validWindow(plan?.five_hour,"five_hour")&&Array.isArray(plan?.weekly)&&plan.weekly.length===1&&
    validWindow(plan.weekly[0],"seven_day")&&plan.extra_usage?.enabled===false;
}
export async function requireIncludedUsage(cli,now=()=>Date.now()){
 let plan;
 try{plan=await cli.planUsage();}catch{throw unavailable();}
 if(!admissible(plan,now()))throw new UsageUnavailable(plan);
}
/** When the last of the plan's windows that are used this far resets; null when none is. */
export function fullUntil(plan,percent=100){
 return [plan?.five_hour,...plan?.weekly??[]].filter(w=>w?.used_percent>=percent&&w.resets_at).map(w=>w.resets_at).sort((a,b)=>Date.parse(a)-Date.parse(b)).at(-1)??null;
}
export function readPlanUsage({binary,env,cwd},timeoutMs=15000,{refresh=false}={}){
 return new Promise((resolve,reject)=>{
  const p=spawn(binary,["app-server","--forced-login-method","chatgpt","--stdio"],{env,cwd,stdio:["pipe","pipe","ignore"]});
  let done=false,account,buffer="",bytes=0,stage=1;
  const decoder=new StringDecoder("utf8");
  const timer=setTimeout(()=>finish(),timeoutMs);
  function finish(result){if(done)return;done=true;clearTimeout(timer);p.stdin.destroy();p.kill();result?resolve(result):reject(unavailable());}
  function send(message){if(!done)p.stdin.write(JSON.stringify(message)+"\n");}
  function line(text){
   if(!text.trim())return;
   let response;try{response=JSON.parse(text);}catch{return finish();}
   if(response.id!==stage)return; // notifications never supply quota
   if(response.error||!response.result)return finish();
   if(stage===1){
    stage=2;send({jsonrpc:"2.0",method:"initialized",params:{}});
    send({jsonrpc:"2.0",id:2,method:"account/read",params:{refreshToken:refresh}});
   }else if(stage===2){
    account=response.result;
    if(account.account?.type!=="chatgpt"||!includedPlans.has(account.account.planType))return finish();
    stage=3;send({jsonrpc:"2.0",id:3,method:"account/rateLimits/read",params:{}});
   }else {
    try{finish(normalizePlanUsage(account,response.result));}catch{finish();}
   }
  }
  p.stdout.on("data",chunk=>{
   if(done)return;
   bytes+=chunk.length;if(bytes>1024*1024)return finish();
   buffer+=decoder.write(chunk);
   let pos;while(!done&&(pos=buffer.indexOf("\n"))>=0){const next=buffer.slice(0,pos);buffer=buffer.slice(pos+1);line(next);}
  });
  p.stdin.on("error",()=>finish());p.on("error",()=>finish());p.on("close",()=>finish());
  send({jsonrpc:"2.0",id:1,method:"initialize",params:{clientInfo:{name:"pcp-plan-usage",version:"1"}}});
 });
}
