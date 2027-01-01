import {describeBackend} from "@kaperkunde/agent-sessions/conformance";
import {capabilitiesOf,PROVIDERS} from "@kaperkunde/agent-sessions";
import {test,expect} from "vitest";
import {fakeService} from "./fake-service.mjs";
describeBackend("Codex cloud",()=>fakeService().harness);
// The published profile does not list usage.plan and rename yet; once it does,
// describeProfile("codex_cloud",…) can take the place of this.
test("Codex adds only plan usage and rename to the published provider profile",()=>{
 const profile=PROVIDERS.find(p=>p.kind==="codex_cloud");
 expect(capabilitiesOf(fakeService().harness.backend).toSorted()).toEqual([...new Set([...profile.capabilities,"usage.plan","rename"])].toSorted());
});
