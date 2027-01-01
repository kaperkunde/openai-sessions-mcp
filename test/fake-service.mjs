// The conformance suite's harness: the real provider and backend over a fake
// Codex CLI, with a session's work staged event by event, as the CLI streams it.
import {randomUUID} from "node:crypto";
import {planFixture} from "./usage-fixture.mjs";
import {codexBackend} from "../src/backend.mjs";
import {Provider,S} from "../src/provider.mjs";
import {CodexSignIn} from "../src/signin.mjs";

export function fakeService(){
 // A turn the backend starts is taken by Cloud and then keeps running.
 const cli={async auth(){},async planUsage(){return planFixture();},async run(spec,emit){emit({type:"thread.started",thread_id:spec.threadId??randomUUID()});await new Promise(()=>{});}};
 const provider=new Provider({cli,environments:[{id:"saved_test",repo:"kaperkunde/pcp",branch:"main"}],cloud:{async list(){return [];},async find(){return null;},async create(){throw Error("Not staged");}}});
 const backend=codexBackend(provider,{signin:new CodexSignIn({cli})});
 const current=id=>{const s=provider.session(id);return [s,provider.task(s.lastTask),s.turn];};
 return {provider,cli,harness:{
  backend,
  // An idle session: one completed turn with nothing in it.
  addSession(){
   const s=provider.create(provider.environments[0],"Session");s.threadId=randomUUID();
   const id=s.id+":idle";
   provider.d.tasks[id]={id,contextId:s.id,status:{state:S.COMPLETED,timestamp:s.createdAt},history:[],artifacts:[],metadata:{},request:{text:""},events:[]};
   s.lastTask=id;return s.id;
  },
  hear(id,text){const s=provider.session(id);const t=provider.newTask(s,text,randomUUID());t.status.state=S.WORKING;s.turn={replies:new Map(),completed:false,failed:false};},
  work(id,did){
   const [s,t,turn]=current(id);
   for(const item of [{type:"reasoning",text:did.thinking},{type:"command_execution",command:did.input,aggregated_output:did.result},{type:"agent_message",id:randomUUID(),text:did.text}])
    provider.absorb(s,t,{type:"item.completed",item},turn);
  },
  endTurn(id,result){const [s,t]=current(id);provider.complete(s,t,result);},
  compacts(){},askPermission(){},askQuestion(){},answers:()=>[],
 }};
}
