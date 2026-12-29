// Operator-only helper: run interactively as the nonroot service user.
// The relay exists only during official Codex OAuth, forwarding raw TCP so the
// CLI itself validates state and handles OAuth. The container port 1456 must
// be published only to host loopback; the CLI still listens on 127.0.0.1:1455.
import {createServer,connect} from "node:net";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {pathToFileURL} from "node:url";
import {resolve,join} from "node:path";
import {isolatedEnv} from "./cli.mjs";
export function callbackRelay({host="0.0.0.0",port=1456,targetPort=1455}={}){
 const sockets=new Set();
 const server=createServer(client=>{
  sockets.add(client);
  const remote=connect({host:"127.0.0.1",port:targetPort});sockets.add(remote);
  client.on("error",()=>remote.destroy());
  remote.on("error",()=>client.destroy());
  client.on("close",()=>{sockets.delete(client);remote.destroy();});
  remote.on("close",()=>{sockets.delete(remote);client.destroy();});
  client.pipe(remote);remote.pipe(client);
 });
 server.listen(port,host);
 return {server,close(){for(const socket of sockets)socket.destroy();server.close();}};
}
async function login(){
 if(!process.stdin.isTTY||!process.stdout.isTTY||process.getuid?.()===0){
  console.error("Run interactively as the nonroot service user from your trusted SSH terminal.");process.exitCode=1;return;
 }
 process.umask(0o077);
 const codexHome=join(resolve(process.env.SESSIONS_DATA_DIR??"/data"),"codex");
 const relay=callbackRelay();
 try{await once(relay.server,"listening");}
 catch {console.error("Could not start temporary callback relay; another login may already be active.");process.exitCode=1;return;}
 const child=spawn("codex",["login"],{stdio:"inherit",env:isolatedEnv(process.env,codexHome)});
 let stop=false;
 const interrupt=()=>{if(!stop){stop=true;child.kill("SIGTERM");relay.close();}};
 process.once("SIGINT",interrupt);process.once("SIGTERM",interrupt);
 try{const [code]=await once(child,"close");process.exitCode=code??1;}
 catch{console.error("Could not start the installed Codex CLI.");process.exitCode=1;}
 finally{relay.close();process.removeListener("SIGINT",interrupt);process.removeListener("SIGTERM",interrupt);}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await login();
