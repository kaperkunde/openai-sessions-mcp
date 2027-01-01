import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach,test,vi} from "vitest";
import {callSessionTool,sessionTools} from "@kaperkunde/agent-sessions/mcp";
import {planFixture} from "./usage-fixture.mjs";
import {codexBackend} from "../src/backend.mjs";
import {ChatGptEnvironments} from "../src/chatgpt-environments.mjs";
import {cloudCommand} from "../src/cli.mjs";
import {CloudEnvironments,environmentTools} from "../src/environments.mjs";
import {Provider,Store} from "../src/provider.mjs";

const TOKEN="fixture-access",CONFIGS="/api/codex-cloud/v1/environment-configs",OPERATIONS="/api/codex-cloud/v1/environment-operations/",thread="11111111-2222-4333-8444-555555555555";
const jwt=exp=>["h",Buffer.from(JSON.stringify({exp})).toString("base64url"),"s"].join(".");
const dirs=[];
afterEach(async()=>{vi.restoreAllMocks();for(const d of dirs.splice(0))await rm(d,{recursive:true,force:true});});

/** chatgpt.com as its own web client sees it: configs with drafts, and a GitHub connection. */
function openAi(){
 const approve=config=>{
  Object.assign(config,{network_policy:config.draft.network_policy,draft:null,version_revision:config.version_revision+1});
  config.version_id="v"+config.version_revision;config.latest_ready_version_id=config.version_id;
 };
 const o={calls:[],configs:new Map(),keys:new Map(),operations:new Map(),link:{id:"link_1"},token:TOKEN,fail:null,container:null,
  repos:[{id:"github-7",repository_full_name:"Owner/App",default_branch:"trunk"},{id:"github-8",repository_full_name:"owner/app-two",default_branch:"main"}],
  add(c){const config={version_id:"v1",version_revision:1,status:"ready",latest_ready_version_id:null,environment_id:o.container,repositories:[],draft:null,...c};o.configs.set(config.id,config);return config;},
  async request(address,{method,headers,body}){
   const url=new URL(address),path=url.pathname,sent=body===undefined?undefined:JSON.parse(body);
   assert.equal(url.origin,"https://chatgpt.com");
   o.calls.push({method,path,query:url.searchParams,sent});
   const answer=(json,status=200)=>new Response(JSON.stringify(json),{status});
   const failed=await o.fail?.({method,path,sent});
   if(failed)return failed;
   if(headers.authorization!=="Bearer "+o.token||headers["chatgpt-account-id"]!=="acct")return answer({detail:"private detail"},401);
   if(path==="/backend-api/aip/connectors/connector_76869538009648d5b282a4bb21c3d157/link")return answer({link:o.link});
   if(path.startsWith(OPERATIONS)){
    const op=o.operations.get(path.slice(OPERATIONS.length));
    if(op.state==="RUNNING"){op.state="SUCCEEDED";approve(o.configs.get(op.config));}else if(op.state==="PENDING")op.state="RUNNING";
    return answer(op);
   }
   if(path==="/api/codex-cloud/grpc"){
    const {environment_config_id:id,expected_revision}=sent.request,config=o.configs.get(id);
    assert.ok(config.version_revision>1);assert.strictEqual(expected_revision,String(config.draft.revision));
    approve(config);return answer({config:{id,version_revision:String(config.version_revision)}});
   }
   if(path.endsWith("/search/all-installations"))return answer({repositories:o.repos.filter(r=>r.repository_full_name.toLowerCase().includes(url.searchParams.get("query").toLowerCase()))});
   if(path.startsWith("/backend-api/wham/github/repositories/"))return answer(o.repos.find(r=>r.id===path.split("/").at(-1)));
   if(path===CONFIGS&&method==="GET")return answer({next_cursor:null,data:url.searchParams.get("scope")==="user"?[...o.configs.values()].filter(c=>c.version_revision>1):[]});
   if(path===CONFIGS){
    if(o.keys.has(sent.idempotency_key))return answer(o.configs.get(o.keys.get(sent.idempotency_key)));
    const id="acct~asenvcfg_"+(o.configs.size+1);o.keys.set(sent.idempotency_key,id);
    return answer(o.add({id,...sent}));
   }
   const config=o.configs.get(decodeURIComponent(path.slice(CONFIGS.length+1).split("/")[0]));
   if(!config)return answer({},404);
   if(method==="PATCH"){
    assert.equal(sent.base_version_id,config.version_id);assert.equal(sent.expected_revision,config.draft?.revision);
    config.draft={id:"d1",base_version_id:config.version_id,revision:(config.draft?.revision??0)+1,network_policy:sent.network_policy};
   }else if(method==="POST"){
    // The saved draft has no address by its id: that is for the draft of a setup chat.
    if(!path.endsWith(config.environment_id?"/draft/approve/begin":"/draft/approve"))return answer({},404);
    assert.strictEqual(sent.expected_revision,config.draft.revision);assert.equal(config.version_revision,1);
    if(!config.environment_id){assert.deepEqual(Object.keys(sent),["expected_revision"]);approve(config);return answer(config);}
    const known=[...o.operations.values()].find(op=>op.key===sent.idempotency_key);
    if(known)return answer(known);
    const op={id:"op_"+(o.operations.size+1),kind:"APPROVE_ENVIRONMENT_CONFIG_DRAFT",environment_id:"env",state:"PENDING",key:sent.idempotency_key,config:config.id};
    o.operations.set(op.id,op);return answer(op);
   }
   return answer(config);
  }};
 return o;
}
async function service({openai=openAi(),token=TOKEN,store=new Store(),configured=[]}={}){
 const home=await mkdtemp(join(tmpdir(),"codex-home-"));dirs.push(home);
 const write=t=>writeFile(join(home,"auth.json"),JSON.stringify({auth_mode:"chatgpt",OPENAI_API_KEY:null,tokens:{access_token:t,account_id:"acct"}}));
 if(token)await write(token);
 const cli={env:{CODEX_HOME:home},runs:[],refreshed:0,async auth(){},async planUsage(){return planFixture();},
  async refreshLogin(){cli.refreshed++;if(cli.renewed)await write(cli.renewed);},
  async run(spec,emit){cloudCommand(spec);cli.runs.push(spec);emit({type:"thread.started",thread_id:thread});await new Promise(()=>{});}};
 const cloud=new CloudEnvironments({cli,store,api:new ChatGptEnvironments({cli,request:openai.request,waitMs:1000,pollMs:1}),waitMs:20,pollMs:1});
 const provider=new Provider({cli,environments:configured,store,cloud}),backend=codexBackend(provider);
 const tools=[...sessionTools(backend),...environmentTools(cloud,backend)];
 const call=(name,args)=>callSessionTool(tools,name,args);
 return {openai,cli,cloud,provider,backend,tools,store,call,
  async ok(name,args){const r=await call(name,args);assert.ok(!r.isError,r.content[0].text);return r.structuredContent;},
  async refused(name,args){const r=await call(name,args);assert.ok(r.isError);assert.ok(!r.content[0].text.includes(TOKEN));return r.content[0].text;},
  start:spec=>backend.start({repos:[],task:"x",title:"t",...spec})};
}
const ASKED={name:"Tools",repos:["owner/app"],allowed_hosts:["api.example.com"]};

test("an environment is made, limited to the named hosts, published, and started in without configuration",async()=>{
 const s=await service(),made=await s.ok("create_environment",ASKED);
 assert.deepEqual([made.environment,made.created],[{id:"asenvcfg_1",name:"Tools",kind:"codex_cloud"},true]);
 assert.match(made.note,/reach OpenAI's package manager preset .*, api\.example\.com, and no other host/);
 const policy={type:"restricted",presets:["package_managers"],egress_rules:[{host:"api.example.com"}]};
 const writes=s.openai.calls.filter(c=>c.method!=="GET");
 const {idempotency_key:key,...body}=writes[0].sent;
 assert.ok(key);
 assert.deepEqual(body,{name:"Tools",repositories:[{github_link_id:"link_1",repository_id:"github-7",ref:"trunk",mount_path:"App"}],network_policy:policy,share_settings:"private",start_onboarding:false});
 const one=CONFIGS+"/acct~asenvcfg_1";
 assert.deepEqual(writes.slice(1).map(c=>[c.method,decodeURIComponent(c.path),c.sent]),[
  ["PATCH",one+"/draft",{base_version_id:"v1",update_container:false,network_policy:policy}],["POST",one+"/draft/approve",{expected_revision:1}]]);
 // OpenAI's calls are all gone now: a start in it still works, and so does every other one.
 s.openai.fail=()=>new Response("",{status:500});
 const before=s.openai.calls.length;
 assert.equal((await s.start({repos:[{repo:"owner/app"}],environmentId:"asenvcfg_1"})).environmentId,"asenvcfg_1");
 await s.start({repos:[{repo:"owner/app"}]});await s.start({});
 assert.deepEqual(s.cli.runs.map(r=>[r.environmentId,r.projectRepo,r.noRepo]),[["acct~asenvcfg_1",undefined,undefined],[undefined,"owner/app",undefined],[undefined,undefined,true]]);
 assert.equal(s.openai.calls.length,before);
});

test("one without repositories takes only a start without one",async()=>{
 const s=await service();
 await s.ok("create_environment",{...ASKED,repos:[],default_hosts:false});
 assert.deepEqual(s.openai.configs.get("acct~asenvcfg_1").network_policy,{type:"restricted",presets:[],egress_rules:[{host:"api.example.com"}]});
 await s.start({environmentId:"asenvcfg_1"});
 assert.equal(s.cli.runs[0].environmentId,"acct~asenvcfg_1");
 await assert.rejects(s.start({repos:[{repo:"owner/app"}],environmentId:"asenvcfg_1"}),/No saved Cloud environment of that id/);
});

test("a name that is there is answered as it is",async()=>{
 const s=await service();
 s.openai.add({id:"acct~asenvcfg_9",name:"tools",version_revision:3,network_policy:{type:"unrestricted"}});
 const there=await s.ok("create_environment",ASKED);
 assert.deepEqual([there.environment.id,there.created],["asenvcfg_9",false]);assert.match(there.note,/the whole internet/);
 const own=await s.ok("create_environment",{...ASKED,name:"Other"}),again=await s.ok("create_environment",{...ASKED,name:"OTHER",allowed_hosts:[]});
 assert.deepEqual([again.environment.id,again.created],[own.environment.id,false]);assert.match(again.note,/api\.example\.com/);
 assert.equal(s.openai.calls.filter(c=>c.method==="POST"&&c.path===CONFIGS).length,1);
});

test("a lost answer is taken up again, also by a service started anew",async()=>{
 const s=await service(),openai=s.openai;
 // OpenAI makes it, and the answer is lost; then publishing fails.
 openai.fail=async c=>{if(c.method==="POST"&&c.path===CONFIGS){openai.fail=null;await openai.request("https://chatgpt.com"+CONFIGS,{method:"POST",headers:{authorization:"Bearer "+TOKEN,"chatgpt-account-id":"acct"},body:JSON.stringify(c.sent)});throw new TypeError("socket");}};
 assert.match(await s.refused("create_environment",ASKED),/asking for the same again is safe/);
 openai.fail=c=>c.path.endsWith("/draft/approve")?new Response("private detail",{status:503}):null;
 const said=await s.refused("create_environment",ASKED);
 assert.match(said,/publish the environment \(HTTP 503\).*Other sessions are not affected/);assert.ok(!said.includes("private detail"));
 await assert.rejects(s.start({repos:[{repo:"owner/app"}],environmentId:"asenvcfg_1"}),/not published yet/);
 assert.match(await s.refused("create_environment",{...ASKED,allowed_hosts:["b.example.com"]}),/begun with other settings/);
 openai.fail=null;
 const store=new Store();store.data=JSON.parse(JSON.stringify(s.store.data));
 const later=await service({openai,store});
 assert.equal((await later.ok("create_environment",ASKED)).created,true);
 assert.equal(openai.configs.size,1);
});

test("a first publication OpenAI refuses is named and not sent another way, and one whose answer was lost is not sent twice",async()=>{
 const s=await service(),sent=()=>s.openai.calls.filter(c=>c.path.includes("/approve")||c.path.endsWith("/grpc")||c.path.endsWith("/drafts")).length;
 s.openai.fail=c=>c.path.endsWith("/draft/approve")?new Response("",{status:404}):null;
 assert.match(await s.refused("create_environment",ASKED),/publish the environment \(HTTP 404\)/);assert.equal(sent(),1);
 s.openai.fail=async c=>{if(c.path.endsWith("/draft/approve")){s.openai.fail=null;await s.openai.request("https://chatgpt.com"+c.path,{method:"POST",headers:{authorization:"Bearer "+TOKEN,"chatgpt-account-id":"acct"},body:JSON.stringify(c.sent)});throw new TypeError("socket");}};
 assert.match(await s.refused("create_environment",ASKED),/asking for the same again is safe/);
 const before=sent();
 assert.equal((await s.ok("create_environment",ASKED)).created,true);
 assert.equal(sent(),before);assert.equal(s.openai.configs.size,1);
});

test("with a container from a setup chat, a publication under way is gone on with, and a failed one begun anew",async()=>{
 const s=await service();s.openai.container="env_1";const begun=()=>s.openai.calls.filter(c=>c.path.endsWith("/approve/begin")).map(c=>c.sent.idempotency_key);
 s.openai.fail=c=>c.path.startsWith(OPERATIONS)?new Response("",{status:502}):null;
 assert.match(await s.refused("create_environment",ASKED),/follow the environment's publication \(HTTP 502\)/);
 s.openai.fail=c=>c.path.startsWith(OPERATIONS)?new Response(JSON.stringify({id:"op_1",kind:"APPROVE_ENVIRONMENT_CONFIG_DRAFT",state:"FAILED",failure:{code:"APPROVAL_FAILED_BEFORE_SNAPSHOT",message:"private detail"}})):null;
 const said=await s.refused("create_environment",ASKED);
 assert.match(said,/failed \(APPROVAL_FAILED_BEFORE_SNAPSHOT\)/);assert.ok(!said.includes("private detail"));
 s.openai.fail=null;
 assert.equal((await s.ok("create_environment",ASKED)).created,true);
 const [first,second,third]=begun();
 assert.equal(first,second);assert.notEqual(second,third);assert.equal(s.openai.configs.size,1);
});

test("without a GitHub connection no environment with repositories is made",async()=>{
 const s=await service();s.openai.link=null;
 assert.match(await s.refused("create_environment",ASKED),/not connected to GitHub/);
 assert.ok(!s.openai.calls.some(c=>c.method!=="GET"));
});

test("nothing is published that allows more than was asked",async()=>{
 const s=await service();
 for(const policy of [{type:"unrestricted"},{type:"restricted",presets:["package_managers"],egress_rules:[{host:"api.example.com"},{host:"evil.example.net"}]}]){
  s.openai.fail=c=>c.method==="PATCH"?new Response(JSON.stringify({...s.openai.configs.get("acct~asenvcfg_1"),draft:{id:"d1",base_version_id:"v1",revision:1,network_policy:policy}})):null;
  assert.match(await s.refused("create_environment",ASKED),/other network access than was asked for, so the environment was not published/);
 }
 assert.ok(!s.openai.calls.some(c=>c.path.includes("/approve")||c.path.endsWith("/grpc")));
});

test("bad asks never reach OpenAI's create",async()=>{
 const s=await service();
 for(const [asked,why] of [[{allowed_hosts:["*.example.com"]},/exact public host names/],[{allowed_hosts:["https://example.com"]},/exact public host names/],[{repos:["nope"]},/owner\/name/],[{repos:["a/app","b/app"]},/same name/],[{repos:["owner/gone"]},/does not show owner\/gone/]])
  assert.match(await s.refused("create_environment",{...ASKED,...asked}),why);
 assert.ok(!s.openai.calls.some(c=>c.method!=="GET"));
});

test("hosts of one made here are replaced and published again; others and foreign drafts are left alone",async()=>{
 const s=await service(),{environment}=await s.ok("create_environment",ASKED),config=s.openai.configs.get("acct~asenvcfg_1");
 const changed=await s.ok("set_environment_hosts",{environment_id:environment.id,allowed_hosts:["b.example.com"]});
 assert.match(changed.note,/reach .*b\.example\.com, and no other host\. Before, they reached .*api\.example\.com/);
 assert.deepEqual([config.network_policy.egress_rules,config.version_revision],[[{host:"b.example.com"}],3]);
 assert.deepEqual(s.openai.calls.filter(c=>c.path.endsWith("/grpc")).map(c=>c.sent),[{method:"/oaiproto.codex_app_server_backend.EnvironmentConfigService/ApproveConfigDraft",request:{environment_config_id:config.id,expected_revision:"1",update_container:false}}]);
 config.draft={id:"theirs",base_version_id:"v3",revision:4,network_policy:config.network_policy};
 assert.match(await s.refused("set_environment_hosts",{environment_id:environment.id,allowed_hosts:[]}),/not published.*Nothing was changed/);
 assert.match(await s.refused("set_environment_hosts",{environment_id:"asenvcfg_9",allowed_hosts:[]}),/Only an environment this service made/);
 const widening=s.tools.filter(t=>/_environment(_hosts)?$/.test(t.name));
 assert.deepEqual(widening.map(t=>[t.name,t.annotations.readOnlyHint]),[["create_environment",false],["set_environment_hosts",false]]);
 for(const t of widening)assert.match(t.description,/network access they do not have by default.*suggested level: ask/);
});

test("the account's saved environments are listed and started in; a failing list leaves the others",async()=>{
 const log=vi.spyOn(console,"error").mockImplementation(()=>{});
 const s=await service({configured:[{id:"mine",nativeId:"acct~asenvcfg_5",repo:"owner/repo",branch:"main"}]});
 const policy={type:"restricted",egress_rules:[]};
 s.openai.add({id:"acct~asenvcfg_5",name:"Configured",version_revision:2,network_policy:policy});
 s.openai.add({id:"acct~asenvcfg_6",name:"By hand",version_revision:2,network_policy:policy,repositories:[{repository_id:"github-8",ref:"main"}]});
 s.openai.add({id:"acct~asenvcfg_7",name:"Unpublished",network_policy:policy});
 assert.deepEqual((await s.provider.environmentList(50)).map(e=>e.id),["mine","codex_default","asenvcfg_6"]);
 await s.start({repos:[{repo:"owner/app-two",branch:"main"}],environmentId:"asenvcfg_6"});
 assert.equal(s.cli.runs[0].environmentId,"acct~asenvcfg_6");
 await assert.rejects(s.start({repos:[{repo:"owner/app-two",branch:"dev"}],environmentId:"asenvcfg_6"}),/No saved Cloud environment of that id/);
 // An account without the third scope still has the others.
 s.openai.fail=c=>c.path===CONFIGS&&s.openai.calls.at(-1).query.get("scope")==="shared"?new Response("",{status:400}):null;
 assert.deepEqual((await s.provider.environmentList(50)).map(e=>e.id),["mine","codex_default","asenvcfg_6"]);
 s.openai.fail=()=>new Response("<html>",{status:200});
 assert.deepEqual((await s.provider.environmentList(50)).map(e=>e.id),["mine","codex_default"]);
 assert.equal(log.mock.calls.length,1);assert.ok(!log.mock.calls[0].join().includes(TOKEN));
});

test("only the CLI renews its sign-in, and a refused one asks for a new one",async()=>{
 const old=jwt(1),fresh=jwt(4102444800),s=await service({token:old});
 s.openai.token=fresh;s.cli.renewed=fresh;
 await s.ok("create_environment",ASKED);assert.equal(s.cli.refreshed,1);
 s.openai.token="other";
 assert.match(await s.refused("create_environment",{...ASKED,name:"Two"}),/sign in again/);
 const out=await service({token:null});
 assert.match(await out.refused("create_environment",ASKED),/signed out/);assert.equal(out.openai.calls.length,0);
 assert.ok(!(await readFile(new URL("../src/chatgpt-environments.mjs",import.meta.url),"utf8")).includes("OPENAI_API_KEY"));
});
