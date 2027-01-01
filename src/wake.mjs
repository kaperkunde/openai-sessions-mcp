// Goes on with sessions that a usage limit stopped, once it has reset: one at a
// time, each at most once per reset. What is waited for is a task's `limit`,
// kept in the store, so that a restart neither forgets nor repeats it:
//  at: when it stopped. until: the reset, null while not known. wakeAt: when to
//  go on, later than until when the allowance was nearly full again.
//  unsent: its message never left this service. stopped: somebody asked it to stop.
import {fullUntil} from "./usage.mjs";
const MINUTE=60000;
/** How long after a reset, so that OpenAI's clock has passed it too. */
export const GRACE_MS=MINUTE;
/** Between two sessions, so that the plan shows what the first one uses. */
export const PAUSE_MS=5*MINUTE;
/** From this on, what is left of a window is not for sessions woken by themselves. */
export const NEARLY_FULL=90;
/** A session is not woken so long after its time: nobody expects it by then. */
export const STALE_MS=24*60*MINUTE;
/** How long a reset that was not known at the stop is looked for. */
const LEARN_MS=60*MINUTE;

/** Whether a session with this limit is still to be woken. */
export const toWake=(limit,now=Date.now())=>!!limit?.wakeAt&&!limit.stopped&&now<Date.parse(limit.wakeAt)+STALE_MS;

export class Waker{
 constructor(provider){this.provider=provider;this.busy=false;}
 /** Looks every minute; answers what stops it. */
 start(){
  if(!this.provider.wakes)return()=>{};
  const timer=setInterval(()=>this.tick().catch(()=>console.error("Could not go on with the sessions a usage limit stopped; it is tried again in a minute.")),MINUTE);
  timer.unref();return()=>clearInterval(timer);
 }
 /** Wakes one session at most. */
 async tick(now=Date.now()){
  const p=this.provider;if(!p.wakes||this.busy)return;
  this.busy=true;
  try{
   const stopped=p.limited(),learn=stopped.filter(({t:{limit}})=>!limit.until&&now<Date.parse(limit.at)+LEARN_MS);
   const due=now<(p.d.wokeAt??0)+PAUSE_MS?[]:stopped.filter(({t:{limit}})=>toWake(limit,now)&&now>=Date.parse(limit.wakeAt)+GRACE_MS);
   if(!learn.length&&!due.length)return;
   let plan;try{plan=await p.cli.planUsage();}catch{return;} // signed out, or no answer: looked at again
   const full=fullUntil(plan),nearly=fullUntil(plan,NEARLY_FULL);
   if(full)for(const {t} of [...learn,...due])Object.assign(t.limit,{until:full,wakeAt:full});
   if(nearly)for(const {t} of due)t.limit.wakeAt=nearly;
   if(full||nearly)return p.store.save();
   // The look just before sending: nothing is awaited between it and the session's lock.
   const next=due.find(({s,t})=>toWake(t.limit,now)&&!p.locks.has(s.id)&&s.lastTask===t.id);
   if(next){p.d.wokeAt=now;p.wake(next.s,next.t);}
  }finally{this.busy=false;}
 }
}
