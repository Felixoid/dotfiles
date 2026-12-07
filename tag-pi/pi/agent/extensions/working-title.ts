/**
 * Working Title Extension
 *
 * Updates the terminal (WezTerm) tab title to show:
 *   π (working)(subagents:N) - <session> - <cwd>
 *
 * - "(working)" appears while the agent is running a turn.
 * - "(subagents:N)" appears while N >= 1 pi-subagents runs are active.
 *   N counts top-level runs (a workflow or a parallel call counts once),
 *   not their children.
 *
 * A run is tracked from its start event until its terminal event:
 *   - detached runs: "subagent:async-started" / "subagent:async-complete"
 *   - foreground runs: "task:subagent:lifecycle" started / terminal status
 *     (children of a workflow are skipped, the workflow root is counted)
 * session_start and session_shutdown reset all tracking.
 *
 * Auto-discovered from ~/.pi/agent/extensions/, reload with /reload.
 */

import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface RunEvent {
	id?: string;
	runId?: string;
	status?: string;
	parentWorkflowRunId?: string;
}

const runKey = (event: RunEvent): string | undefined => event.id ?? event.runId;

export default function (pi: ExtensionAPI) {
	const activeRuns = new Set<string>();
	let isWorking = false;
	let lastCtx: ExtensionContext | undefined;

	function buildTitle(): string {
		const cwd = path.basename(process.cwd());
		const session = pi.getSessionName();
		const tail = session ? `${session} - ${cwd}` : cwd;

		const tags: string[] = [];
		if (isWorking) tags.push("(working)");
		if (activeRuns.size > 0) tags.push(`(subagents:${activeRuns.size})`);

		const head = tags.length ? `π ${tags.join("")}` : "π";
		return `${head} - ${tail}`;
	}

	function refresh(ctx: ExtensionContext | undefined = lastCtx) {
		ctx?.ui.setTitle(buildTitle());
	}

	function track(key: string | undefined, active: boolean) {
		if (!key) return;
		const changed = active ? !activeRuns.has(key) && !!activeRuns.add(key) : activeRuns.delete(key);
		if (changed) refresh();
	}

	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
		isWorking = false;
		activeRuns.clear();
		refresh(ctx);
	});

	pi.on("agent_start", async (_event, ctx) => {
		lastCtx = ctx;
		isWorking = true;
		refresh(ctx);
	});

	pi.on("agent_end", async (_event, ctx) => {
		lastCtx = ctx;
		isWorking = false;
		refresh(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		isWorking = false;
		activeRuns.clear();
		refresh(ctx);
	});

	pi.events.on("subagent:async-started", (data) => track(runKey(data as RunEvent), true));
	pi.events.on("subagent:async-complete", (data) => track(runKey(data as RunEvent), false));
	pi.events.on("task:subagent:lifecycle", (data) => {
		const event = data as RunEvent;
		if (event.parentWorkflowRunId) return;
		track(runKey(event), event.status === "started");
	});
}
