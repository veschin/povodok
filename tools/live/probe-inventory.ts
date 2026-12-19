// Logs the inventory section of every provider request of a session: the proof of what the model received.
// tools/live-matrix.sh loads it next to the proxy; silent without PROBE_LOG in the environment.
import { appendFileSync } from "node:fs";

interface ProviderRequestEvent {
	payload: unknown;
}
interface ProbeApi {
	on(event: "before_provider_request", handler: (event: ProviderRequestEvent) => void): void;
}

export default function probeInventory(pi: ProbeApi): void {
	pi.on("before_provider_request", (event) => {
		const log = process.env["PROBE_LOG"];
		if (log === undefined) return;
		const text = JSON.stringify(event.payload);
		const at = text.indexOf("# Tool Inventory");
		appendFileSync(log, `${at < 0 ? "NO INVENTORY SECTION" : text.slice(at, at + 430)}\n`);
	});
}
