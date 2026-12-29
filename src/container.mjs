// Named data volume is the only persistent location: no credentials in env,
// service config or the image. Only the operator's dedicated CLI login writes auth.
import {mkdirSync,statSync,readFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {serve} from "./server.mjs";
process.umask(0o077);
export function setup(env=process.env) {
 const data=resolve(env.SESSIONS_DATA_DIR??"/data");
 const home=join(data,"codex"), state=join(data,"state"), configPath=join(data,"config.json");
 for(const dir of [data,home,state]) {
  mkdirSync(dir,{recursive:true,mode:0o700});
  if(!statSync(dir).isDirectory())throw Error("Data directories must be writable and private");
 }
 let config;
 try {config=JSON.parse(readFileSync(configPath,"utf8"));}
 catch(e) {
  if(e.code!=="ENOENT")throw Error("Invalid persistent config");
  config={environments:env.SESSIONS_ENVIRONMENTS_JSON?JSON.parse(env.SESSIONS_ENVIRONMENTS_JSON):[]};
  writeFileSync(configPath,JSON.stringify(config,null,2)+"\n",{flag:"wx",mode:0o600});
 }
 // A list set on the service (PCP's page) is the owner's latest word: it wins.
 if(env.SESSIONS_ENVIRONMENTS_JSON)config.environments=JSON.parse(env.SESSIONS_ENVIRONMENTS_JSON);
 if(!Array.isArray(config.environments))throw Error("Config requires an environments array");
 // The network bind is internal to the container; host publish MUST be loopback.
 const port=Number(env.SESSIONS_PORT??8080);
 if(!Number.isInteger(port)||port<1||port>65535)throw Error("Invalid port");
 // Any host-specific publish URL is explicit. No arbitrary changes to data locations.
 return {codexHome:home,stateFile:join(state,"tasks.json"),cwd:state,
  codexBinary:env.SESSIONS_CODEX_BINARY??"codex",environments:config.environments,
  port,host:env.SESSIONS_BIND??"0.0.0.0",allowRemote:true,
  publicUrl:env.SESSIONS_PUBLIC_URL??"http://127.0.0.1:"+port+"/a2a"};
}
const token=process.env.MCP_AUTH_TOKEN||process.env.A2A_TOKEN;
if(!token||token.length<32){
 console.error("Set an independently generated transport bearer (at least 32 characters).");
 process.exit(1);
}
try{serve(setup(),token);}
catch{console.error("Session service startup failed; check the private data volume, environment mapping and transport settings.");process.exit(1);}
