import {describeBackend,describeProfile} from "@kaperkunde/agent-sessions/conformance";
import {fakeService} from "./fake-service.mjs";
describeBackend("Codex cloud",()=>fakeService().harness);
describeProfile("codex_cloud",()=>fakeService().harness.backend);
