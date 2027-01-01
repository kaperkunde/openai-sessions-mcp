import http from "node:http";
import {timingSafeEqual} from "node:crypto";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {Readable} from "node:stream";
import {createMcpHandler} from "@modelcontextprotocol/server";
import {Provider,Store,RpcError,VERSION} from "./provider.mjs";
import {codexBackend} from "./backend.mjs";
import {CodexSignIn} from "./signin.mjs";
import {CloudCli} from "./cli.mjs";
import {setupTool} from "./setup.mjs";
import {Waker} from "./wake.mjs";
import {CloudEnvironments,environmentTools} from "./environments.mjs";
import {createSessionsMcpServer} from "@kaperkunde/agent-sessions/mcp";
function matches(a,b){const x=Buffer.from(a??""),y=Buffer.from(b??"");return x.length===y.length&&timingSafeEqual(x,y);}
// The longest task or message, also when its client writes every character as \uXXXX.
const MAX_BODY_BYTES=400000;
/** A Node request as the fetch Request the MCP handler takes. */
function webRequest(req){
 const headers=new Headers();for(const [name,value] of Object.entries(req.headers))for(const v of [value].flat())headers.append(name,v);
 const body=req.method==="GET"||req.method==="HEAD"?{}:{body:Readable.toWeb(req),duplex:"half"};
 return new Request(new URL(req.url,"http://localhost"),{method:req.method,headers,...body});
}
function sendWeb(res,response){
 res.writeHead(response.status,Object.fromEntries(response.headers));
 if(!response.body)return res.end();
 const stream=Readable.fromWeb(response.body);stream.on("error",()=>res.destroy());res.once("close",()=>stream.destroy());stream.pipe(res);
}
export function createServer({provider,token,publicUrl,backend=codexBackend(provider,{signin:new CodexSignIn({cli:provider.cli})})}){
 if(!token||!publicUrl)throw Error("Private bearer token and publicUrl are required");
 const mcp=createMcpHandler(()=>createSessionsMcpServer(backend,{extraTools:[setupTool(provider),...environmentTools(provider.cloud,backend)]}),{legacy:"stateless",maxRequestBodySize:MAX_BODY_BYTES});
 const reply=(res,code,obj)=>{res.writeHead(code,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(obj));};
 return http.createServer(async(req,res)=>{
  let id=null;
  try{
   const url=new URL(req.url,"http://localhost");
   if(req.method==="GET"&&url.pathname==="/health")return reply(res,200,{status:"ok"});
   if(req.method==="GET"&&url.pathname==="/.well-known/agent-card.json")return reply(res,200,provider.card(publicUrl));
   if(req.method==="GET"&&url.pathname==="/openapi.json")return reply(res,200,openApi());
   if(!matches(req.headers.authorization,"Bearer "+token))return reply(res,401,{error:"Unauthorized"});
   if(req.method==="GET"&&url.pathname==="/auth/status"){
    try{await provider.cli.auth();return reply(res,200,{state:"signed_in",mode:"chatgpt-oauth"});}
    catch(e){return reply(res,200,{state:e?.kind==="auth"?"not_signed_in":"unavailable",mode:"chatgpt-oauth"});}
   }
   if(url.pathname==="/mcp")return sendWeb(res,await mcp.fetch(webRequest(req)));
   if(req.method!=="POST"||url.pathname!=="/a2a")return reply(res,404,{error:"Not found"});
   if(req.headers["a2a-version"]&&req.headers["a2a-version"]!=="1.0")throw new RpcError(-32600,"A2A 1.0 only");
   req.setEncoding("utf8"); // a character can lie across two chunks
   let body="";for await(const chunk of req){body+=chunk;if(body.length>MAX_BODY_BYTES)throw new RpcError(-32600,"Request too large");}
   let r;try{r=JSON.parse(body);}catch{throw new RpcError(-32700,"Invalid JSON");}
   if(!r||r.jsonrpc!=="2.0"||!["string","number"].includes(typeof r.id)||typeof r.method!=="string"||r.params!==undefined&&(!r.params||Array.isArray(r.params)||typeof r.params!=="object"))throw new RpcError(-32600,"Invalid JSON-RPC request");
   id=r.id;
   if(r.method==="SendStreamingMessage"||r.method==="SubscribeToTask"){
    const params=r.params??{};
    const task=r.method==="SendStreamingMessage"?(await provider.rpc("SendMessage",{...params,configuration:{...params.configuration,returnImmediately:true}})).task:await provider.rpc("GetTask",params);
    res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store","Connection":"keep-alive"});
    await streamTask(provider,task,id,res);
    return;
   }
   const result=await provider.rpc(r.method,r.params??{});return reply(res,200,{jsonrpc:"2.0",id,result});
  }catch(e){return reply(res,200,{jsonrpc:"2.0",id,error:{code:e instanceof RpcError?e.code:-32603,message:e instanceof RpcError?e.message:"Provider error"}});}
 });
}
const streamEnd=new Set(["TASK_STATE_COMPLETED","TASK_STATE_FAILED","TASK_STATE_CANCELED","TASK_STATE_REJECTED","TASK_STATE_INPUT_REQUIRED","TASK_STATE_AUTH_REQUIRED"]);
export async function streamTask(provider,initial,id,res){
 const send=result=>{if(!res.destroyed)res.write("data: "+JSON.stringify({jsonrpc:"2.0",id,result})+"\n\n");};
 send({task:initial});
 let previous=initial,ended=false;
 res.once("close",()=>{ended=true;});
 const deadline=Date.now()+30*60*1000;
 try{
  while(!ended&&!streamEnd.has(previous.status.state)&&Date.now()<deadline){
   await new Promise(r=>setTimeout(r,200));
   if(ended)break;
   const next=await provider.rpc("GetTask",{id:initial.id});
   const oldMessages=new Set(previous.history.map(m=>m.messageId));
   for(const m of next.history.filter(m=>m.role==="ROLE_AGENT"&&!oldMessages.has(m.messageId)))send({message:m});
   const oldArtifacts=new Set(previous.artifacts.map(a=>a.artifactId));
   for(const artifact of next.artifacts.filter(a=>!oldArtifacts.has(a.artifactId)))send({artifactUpdate:{taskId:next.id,contextId:next.contextId,artifact,lastChunk:true}});
   if(JSON.stringify(previous.status)!==JSON.stringify(next.status))send({statusUpdate:{taskId:next.id,contextId:next.contextId,status:next.status}});
   previous=next;
  }
 }finally{if(!ended)res.end();}
}
// Separate bearer auth only; no credential, token, or CLI stdout in this API.
export function openApi(){return {
 openapi:"3.0.3",info:{title:"OpenAI Cloud sessions",version:VERSION,description:"Plan-backed Codex Cloud sessions using the common A2A coding sessions v1 JSON-RPC extension. Dedicated ChatGPT OAuth identity only. Prefer the MCP server at /mcp, which keeps reads and writes apart."},
 servers:[{url:"/"}],
 components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}}},
 security:[{bearer:[]}],
 paths:{
  "/health":{get:{operationId:"health",description:"Unauthenticated service process liveness, independent of login state.",security:[],responses:{"200":{description:"Live"}}}},
  "/auth/status":{get:{operationId:"auth_status",description:"Redacted status of the dedicated ChatGPT OAuth login. Does not report allowance, workspace, or account details.",responses:{"200":{description:"Result",content:{"application/json":{schema:{type:"object",properties:{state:{type:"string",enum:["signed_in","not_signed_in","unavailable"]},mode:{type:"string",enum:["chatgpt-oauth"]}}}}}}}}},
  "/a2a":{post:{operationId:"a2a_call",description:"Call A2A 1.0 JSON-RPC. Use SendMessage with a text ROLE_USER message, unique messageId, repository and explicit configured saved environment; returnImmediately=true to poll GetTask. Resume confirmed completion using contextId. See agent card for supported methods. No native approval answering or API-key fallback.",requestBody:{required:true,content:{"application/json":{schema:{type:"object",required:["jsonrpc","id","method"],additionalProperties:false,properties:{jsonrpc:{type:"string",enum:["2.0"]},id:{type:"string"},method:{type:"string",enum:["SendMessage","GetTask","ListTasks","sessions/list","sessions/get","sessions/status","sessions/interrupt","sessions/rename","environments/list","usage/plan","usage/get"]},params:{type:"object",additionalProperties:true}}}}}},responses:{"200":{description:"A2A JSON-RPC result or error",content:{"application/json":{schema:{type:"object",additionalProperties:true}}}}}}}
 }
};}
export function main(){
 const configPath=process.env.SESSIONS_CONFIG,token=process.env.MCP_AUTH_TOKEN||process.env.A2A_TOKEN;
 if(!configPath||!token)throw Error("Set SESSIONS_CONFIG and MCP_AUTH_TOKEN");
 const c=JSON.parse(readFileSync(configPath,"utf8"));
 if(!c.codexHome||!c.stateFile||!Array.isArray(c.environments))throw Error("Config requires codexHome, stateFile, environments");
 return serve(c,token);
}
export function serve(c,token){
 const cli=new CloudCli({binary:c.codexBinary??"codex",codexHome:resolve(c.codexHome),cwd:c.cwd,timeoutMs:c.timeoutMs,githubToken:process.env.SESSIONS_GITHUB_TOKEN});
 const store=new Store(resolve(c.stateFile));
 const provider=new Provider({cli,environments:c.environments,store,cloud:new CloudEnvironments({cli,store}),wakes:c.wakeAfterLimit!==false});
 const port=c.port??8080,host=c.host??"127.0.0.1";
 if(host!=="127.0.0.1"&&host!=="::1"&&!c.allowRemote)throw Error("Remote bind requires explicit allowRemote; configure TLS separately");
 const server=createServer({provider,token,publicUrl:c.publicUrl??"http://127.0.0.1:"+port+"/a2a"});
 server.once("close",new Waker(provider).start());
 return server.listen(port,host,()=>console.log("Codex Cloud sessions provider listening on "+host+":"+port));
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)main();
