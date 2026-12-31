import {describeBackend} from "@kaperkunde/agent-sessions/conformance";
import {capabilitiesOf,PROVIDERS} from "@kaperkunde/agent-sessions";
import {test,expect} from "vitest";
import {fakeService} from "./fake-service.mjs";
describeBackend("Codex cloud",()=>fakeService().harness);
// The released 0.2.x provider registry predates usage.plan and rename; verify its existing
// capabilities plus those two until the registry catches up.
test("Codex profile adds only plan usage and rename to the published provider profile",()=>{const profile=PROVIDERS.find(p=>p.kind==="codex_cloud");expect(capabilitiesOf(fakeService().harness.backend)).toEqual([...new Set([...profile.capabilities,"usage.plan","rename"])].sort((a,b)=>["environments","usage.plan","rename","signin"].indexOf(a)-["environments","usage.plan","rename","signin"].indexOf(b)));});
