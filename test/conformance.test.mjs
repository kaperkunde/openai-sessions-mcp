import {describeBackend} from "@kaperkunde/agent-sessions/conformance";
import {capabilitiesOf,PROVIDERS} from "@kaperkunde/agent-sessions";
import {test,expect} from "vitest";
import {fakeService} from "./fake-service.mjs";
describeBackend("Codex cloud",()=>fakeService().harness);
// The released 0.2.x provider registry predates usage.plan; verify its existing
// capabilities plus the new live-discovered capability until the registry catches up.
test("Codex profile adds only plan usage to the published provider profile",()=>{const profile=PROVIDERS.find(p=>p.kind==="codex_cloud");expect(capabilitiesOf(fakeService().harness.backend)).toEqual([...new Set([...profile.capabilities,"usage.plan"])].sort((a,b)=>["environments","usage.plan","signin"].indexOf(a)-["environments","usage.plan","signin"].indexOf(b)));});
