// Named data volume is the only persistent location: no credentials in env,
// service config or the image. Only the operator's dedicated CLI login writes auth.
import {accessSync,constants,mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {serve} from "./server.mjs";
import {validEnvironments} from "./provider.mjs";
process.umask(0o077);
/** What the owner can put right, said in the service's log; never a value. */
class SetupError extends Error{}
/** SESSIONS_ENVIRONMENTS_JSON's list, or null when it is not set. */
function configured(text){
 if(!text?.trim())return null;
 let list;try{list=JSON.parse(text);}catch{}
 if(!validEnvironments(list))throw new SetupError('SESSIONS_ENVIRONMENTS_JSON is not a list of saved environments, like [{"id":"ENVIRONMENT_ID","repo":"owner/name","branch":"main"}]. Correct it, or leave it empty: none is needed.');
 return list;
}
/** SESSIONS_WAKE_AFTER_LIMIT: on, unless it is turned off. */
function wakeAfterLimit(text){
 const value=text?.trim().toLowerCase()||"on";
 if(!["on","off"].includes(value))throw new SetupError("SESSIONS_WAKE_AFTER_LIMIT is on or off. Leave it empty for on.");
 return value==="on";
}
export function setup(env=process.env) {
 const data=resolve(env.SESSIONS_DATA_DIR??"/data");
 const home=join(data,"codex"), state=join(data,"state"), configPath=join(data,"config.json");
 for(const dir of [data,home,state]) {
  try{mkdirSync(dir,{recursive:true,mode:0o700});accessSync(dir,constants.R_OK|constants.W_OK|constants.X_OK);}
  catch{throw new SetupError("The data volume cannot be written by the service's user. Mount a named volume at /data, owned by that user.");}
 }
 // Read before anything is written: a list that cannot be used never gets onto the volume.
 const list=configured(env.SESSIONS_ENVIRONMENTS_JSON),wakes=wakeAfterLimit(env.SESSIONS_WAKE_AFTER_LIMIT);
 let config;
 try {config=JSON.parse(readFileSync(configPath,"utf8"));}
 catch(e) {
  if(e.code!=="ENOENT")throw new SetupError("config.json on the data volume cannot be read as JSON.");
  config={environments:list??[]};
  writeFileSync(configPath,JSON.stringify(config,null,2)+"\n",{flag:"wx",mode:0o600});
 }
 // A list set on the service (PCP's page) is the owner's latest word: it wins.
 if(list)config={...config,environments:list};
 if(!validEnvironments(config?.environments))throw new SetupError("config.json on the data volume has no usable list of saved environments. Set SESSIONS_ENVIRONMENTS_JSON ([] for none) to replace it.");
 // The network bind is internal to the container; host publish MUST be loopback.
 const port=Number(env.SESSIONS_PORT??8080);
 if(!Number.isInteger(port)||port<1||port>65535)throw Error("Invalid port");
 // Any host-specific publish URL is explicit. No arbitrary changes to data locations.
 return {codexHome:home,stateFile:join(state,"tasks.json"),cwd:state,
  codexBinary:env.SESSIONS_CODEX_BINARY??"codex",environments:config.environments,wakeAfterLimit:wakes,
  port,host:env.SESSIONS_BIND??"0.0.0.0",allowRemote:true,
  publicUrl:env.SESSIONS_PUBLIC_URL??"http://127.0.0.1:"+port+"/a2a"};
}
const token=process.env.MCP_AUTH_TOKEN||process.env.A2A_TOKEN;
if(!token||token.length<32){
 console.error("Set MCP_AUTH_TOKEN to a random value of at least 32 characters (PCP makes it when it launches the service).");
 process.exit(1);
}
try{serve(setup(),token);}
catch(e){console.error(e instanceof SetupError?"Setup: "+e.message:"Session service startup failed; check the private data volume, environment mapping and transport settings.");process.exit(1);}
