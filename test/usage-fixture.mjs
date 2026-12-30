export function usageFixture(now=Date.now()){
 const account={account:{type:"chatgpt",planType:"team",email:"private-fixture@example.invalid"}};
 const snapshot={limitId:"codex",planType:"team",spendControlReached:false,rateLimitReachedType:null,credits:{hasCredits:false,unlimited:false},
   primary:{usedPercent:12,windowDurationMins:300,resetsAt:Math.floor(now/1000)+3600},secondary:{usedPercent:2,windowDurationMins:10080,resetsAt:Math.floor(now/1000)+86400}};
 return {account,rate:{ordinaryUsageAllowed:true,rateLimits:snapshot,rateLimitsByLimitId:{codex:snapshot},accountId:"private-fixture-account"}};
}
export function planFixture(){
 const t=new Date(Date.now()+3600000).toISOString();return {five_hour:{key:"five_hour",label:"5-hour",used_percent:12,resets_at:t},weekly:[{key:"seven_day",label:"Weekly",used_percent:2,resets_at:t}],extra_usage:{enabled:false,used_percent:null,used_credits:null,monthly_limit:null}};
}
