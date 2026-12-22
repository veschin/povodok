/**
 * eval-tools entry: the command tool, the session policy and every eval-* tool.
 * Tools register first so the session policy sees them as proxy-owned.
 */
import { ownTools, stopXvfb, type Api, type Schema, type ToolDefinition } from "./runtime";
import { registerSessionPolicy, variantOf } from "./hooks/session";
import { register as registerAct } from "./tools/act";
import { register as registerBudget } from "./tools/budget";
import { register as registerCode } from "./tools/code";
import { register as registerDocker } from "./tools/docker";
import { register as registerGui } from "./tools/gui";
import { register as registerHeadless } from "./tools/headless";
import { register as registerNet } from "./tools/net";
import { register as registerOut } from "./tools/out";
import { register as registerRg } from "./tools/rg";
import { register as registerRun } from "./tools/run";
import { register as registerSandbox } from "./tools/sandbox";
import { register as registerScout } from "./tools/scout";

/** Parameter names as the host schema declares them; empty when the schema keeps them to itself. */
const parameterNames = (parameters: ToolDefinition["parameters"]): string[] =>
	parameters && typeof parameters === "object" && "shape" in parameters && parameters.shape !== null && typeof parameters.shape === "object"
		? Object.keys(parameters.shape)
		: [];

export default function evalTools(host: Api): void {
	// The host mounts extension tools as commands inside bash unless they are essential. One place tells
	// the model the exact form and the parameter names, so that no first call goes to --help.
	const functions = variantOf() === "functions";
	const pi: Api = Object.create(host);
	pi.registerTool = (tool) => {
		if (!tool.name.startsWith("eval-")) return host.registerTool(tool);
		ownTools.set(tool.name, tool);
		const names = parameterNames(tool.parameters);
		const listed = names.length > 0 ? ` Parameters: ${names.join(", ")}.` : "";
		// No argument is required at the schema: a missing one must reach the tool, whose refusal
		// names the ready call, instead of the bare validation error of the host. The host object
		// schema has partial(); the frozen runtime type does not name it.
		const schema = tool.parameters as Schema & { partial(): Schema };
		// In the commands variant the call form opens the description: the list of the host cuts a long one.
		const description = functions ? tool.description : `Invoke inside bash as: ${tool.name} -j '{"<parameter>":<value>}', one single-quoted JSON object.${listed} ${tool.description}`;
		return host.registerTool({
			...tool,
			parameters: schema.partial(),
			description,
			// Essential tools stay top-level functions next to the command tool.
			loadMode: functions ? "essential" : tool.loadMode,
		});
	};
	registerRun(pi);
	registerSessionPolicy(pi);
	registerScout(pi);
	registerOut(pi);
	registerSandbox(pi);
	registerBudget(pi);
	registerCode(pi); // eval-code: symbol-level map, outline, def and callers
	registerNet(pi);
	registerRg(pi);
	registerDocker(pi);
	registerHeadless(pi);
	registerGui(pi);
	registerAct(pi);
	pi.on("session_shutdown", () => stopXvfb());
}
