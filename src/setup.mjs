// Whether a session could start now, and if not, whose step is missing: the
// owner's sign-in here, or a limit that only OpenAI or the workspace can lift.
// It reads; it submits nothing and names no account, token or address.
import {defineTool,ok} from "@kaperkunde/mcp";
import {z} from "zod";
import {admissible} from "./usage.mjs";

const NEXT={
 ready:"Ready: start_session with a repository, and no branch to start on its default, or without a repository.",
 setup_required:"The owner signs in with ChatGPT on this service's sign-in page in PCP. Nothing else has to be set up.",
 exhausted:"The included ChatGPT allowance is used up: plan_usage says when it resets. Nothing is submitted until then, and never on paid credits.",
 unverified:"Signed in, but OpenAI did not confirm an included allowance, so nothing is submitted. That is a limit of the account or workspace (its plan, credits or a spend limit), or OpenAI did not answer: try again later, and sign in again if it stays.",
 unavailable:"The Codex CLI could not say whether it is signed in. Try again; if it stays, restart the service.",
};

export async function setupStatus({cli,environments}){
 const answer=(state,allowance,next)=>({state,allowance,saved_environments:environments.length,private_branch_lookup:!!cli.hasGithubToken,next:NEXT[next??state]});
 try{await cli.auth();}
 catch(e){return answer(e?.kind==="auth"?"setup_required":"unavailable",null);}
 let plan;
 try{plan=await cli.planUsage();}catch{return answer("limited","unverified","unverified");}
 return admissible(plan)?answer("ready","included"):answer("limited","exhausted","exhausted");
}

export const setupTool=provider=>defineTool({
 name:"setup_status",
 title:"Codex cloud setup",
 description:"Say whether Codex cloud is ready to start sessions, and what is missing if not: the owner's sign-in, or a limit of the ChatGPT account. Read it after an install or upgrade, or when a start is refused. It starts nothing.",
 input:z.object({}),
 output:z.object({
  state:z.enum(["ready","setup_required","limited","unavailable"]).describe("setup_required: the owner has to sign in. limited: signed in, but the account's included allowance does not admit a turn. unavailable: it cannot be told now."),
  allowance:z.enum(["included","exhausted","unverified"]).nullable().describe("The account's included allowance; null while it is not known to be signed in."),
  saved_environments:z.number().describe("How many saved Codex cloud environments are configured. None is needed: the default project is used then."),
  private_branch_lookup:z.boolean().describe("Whether a GitHub token is set for confirming a private repository's default branch when a start names it, and for seeing the branch a session pushed there. Not needed to start with the branch left out."),
  next:z.string().describe("What to do now, in one line for the owner."),
 }),
 annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true},
 async run(){return ok(await setupStatus(provider));},
});
