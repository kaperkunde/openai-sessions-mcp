import {test} from "vitest";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm,chmod} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {CloudCli} from "../src/cli.mjs";
import {normalizePlanUsage,requireIncludedUsage} from "../src/usage.mjs";
import {usageFixture,planFixture} from "./usage-fixture.mjs";
test("reported included plan maps only Codex shared windows and never identity",()=>{
 const now=Date.now(),{account,rate}=usageFixture(now);
 rate.rateLimitsByLimitId.other={...rate.rateLimits,primary:{...rate.rateLimits.primary,usedPercent:95}};
 const plan=normalizePlanUsage(account,rate,now);
 assert.equal(plan.five_hour.used_percent,12);assert.equal(plan.weekly[0].key,"seven_day");assert.equal(plan.weekly[0].used_percent,2);
 assert.equal(plan.extra_usage.enabled,false);assert.doesNotMatch(JSON.stringify(plan),/private-fixture/);
});
test("absence, unknown, paid-only, stale or blocked quota fail closed",()=>{
 const now=Date.now();
 for(const modify of [
  ({account})=>account.account.type="apiKey",
  ({account})=>account.account.planType="unknown",
  ({account})=>account.account.planType="self_serve_business_usage_based",
  ({rate})=>rate.ordinaryUsageAllowed=null,
  ({rate})=>rate.ordinaryUsageAllowed=false,
  ({rate})=>rate.rateLimitsByLimitId={other:rate.rateLimits},
  ({rate})=>rate.rateLimits.credits.hasCredits=true,
  ({rate})=>rate.rateLimits.credits=null,
  ({rate})=>rate.rateLimits.spendControlReached=null,
  ({rate})=>rate.rateLimits.spendControlReached=true,
  ({rate})=>rate.rateLimits.primary.resetsAt=Math.floor(now/1000)-1,
  ({rate})=>rate.rateLimits.secondary.usedPercent=NaN,
  ({rate})=>rate.rateLimits.rateLimitReachedType="workspace_member_usage_limit_reached",
 ]){
  const payload=usageFixture(now);modify(payload);
  assert.throws(()=>normalizePlanUsage(payload.account,payload.rate,now),/Cannot verify included/);
 }
 const exhausted=usageFixture(now);exhausted.rate.ordinaryUsageAllowed=false;exhausted.rate.rateLimits.primary.usedPercent=100;
 assert.equal(normalizePlanUsage(exhausted.account,exhausted.rate,now).five_hour.used_percent,100);
});
test("admission requires fresh, non-exhausted included windows and no extra usage",async()=>{
 for(const modify of [
  p=>p.five_hour.used_percent=100,p=>p.weekly[0].used_percent=100,p=>p.weekly=[],
  p=>p.extra_usage.enabled=true,p=>p.extra_usage=null,p=>p.five_hour.resets_at=new Date(0).toISOString(),
  p=>p.five_hour.used_percent=NaN,p=>p.weekly[0].key="other"
 ]){
  const p=planFixture();modify(p);await assert.rejects(requireIncludedUsage({planUsage:async()=>p}),/Cannot verify included/);
 }
 await assert.rejects(requireIncludedUsage({planUsage:async()=>{throw Error("raw secret");}}),/Cannot verify included/);
 await requireIncludedUsage({planUsage:async()=>planFixture()});
});
test("official app-server RPC uses ChatGPT-only login and returns just fixed plan fields",async()=>{
 const d=await mkdtemp(join(tmpdir(),"codex-usage-fixture-")),binary=join(d,"fake-codex");
 try{
  const {account,rate}=usageFixture();
  const script="#!/usr/bin/env node\n"+`
const args=process.argv.slice(2);
if(args.join(" ")!=="app-server --forced-login-method chatgpt --stdio")process.exit(7);
if(process.env.OPENAI_API_KEY||process.env.CODEX_API_KEY||process.env.CODEX_ACCESS_TOKEN)process.exit(8);
const input=require("node:readline").createInterface({input:process.stdin});
let initialized=false;
input.on("line",line=>{const x=JSON.parse(line);
 if(x.method==="initialized"){initialized=true;return;}
 if(x.id===1&&x.method==="initialize"){console.log(JSON.stringify({id:1,result:{}}));}
 else if(initialized&&x.id===2&&x.method==="account/read"&&x.params.refreshToken===false){console.log(JSON.stringify({id:2,result:${JSON.stringify(account)}}));}
 else if(x.id===3&&x.method==="account/rateLimits/read"){console.log(JSON.stringify({id:3,result:${JSON.stringify(rate)}}));}
 else process.exit(9);
});`;
  await writeFile(binary,script);await chmod(binary,0o700);
  const cli=new CloudCli({binary,codexHome:d,cwd:d,env:{...process.env,OPENAI_API_KEY:"fixture",CODEX_API_KEY:"fixture",CODEX_ACCESS_TOKEN:"fixture"}});
  const result=await cli.planUsage();assert.equal(result.five_hour.used_percent,12);assert.equal(result.weekly[0].used_percent,2);assert.doesNotMatch(JSON.stringify(result),/private-fixture/);
 }finally{await rm(d,{recursive:true,force:true});}
});
