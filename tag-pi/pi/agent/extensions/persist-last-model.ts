/**
 * Persist the last-used model and thinking level across sessions.
 *
 * On session end (quit or /new) it records the active model and thinking level
 * to a small state file. When a fresh session starts it restores them, so a new
 * session continues on whatever you last used instead of pi's built-in defaults.
 *
 * Nothing is hardcoded: the state file only holds whatever was active when the
 * previous session ended. State lives outside settings.json so it does not
 * churn the dotfiles-tracked config.
 *
 * An explicit `pi --model ...` or `pi --thinking ...` at launch wins and skips
 * restoring and saving that part, so a one-off run leaves the remembered state alone.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const AGENT_DIR = process.env.PI_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
const STATE_FILE = join(AGENT_DIR, "last-model.json");

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

type LastState = { provider: string; id: string; thinkingLevel?: ThinkingLevel };

function launchedWith(...flags: string[]): boolean {
	return process.argv.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

function readLast(): LastState | undefined {
	try {
		const data = JSON.parse(readFileSync(STATE_FILE, "utf8"));
		if (typeof data?.provider === "string" && typeof data?.id === "string") {
			return {
				provider: data.provider,
				id: data.id,
				thinkingLevel: isThinkingLevel(data.thinkingLevel) ? data.thinkingLevel : undefined,
			};
		}
	} catch {
		// No usable state yet.
	}
	return undefined;
}

function writeLast(state: LastState): void {
	try {
		mkdirSync(AGENT_DIR, { recursive: true });
		writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
	} catch {
		// Best effort: never break shutdown over a persistence failure.
	}
}

export default function (pi: ExtensionAPI) {
	// pi-subagents children take their model from the agent definition and must not touch the shared state.
	if (process.env.PI_SUBAGENT_CHILD === "1") return;

	pi.on("session_start", async (event, ctx) => {
		if (event.reason !== "startup" && event.reason !== "new") return;

		const last = readLast();
		if (!last) return;

		const sameModel = ctx.model?.provider === last.provider && ctx.model?.id === last.id;
		if (!sameModel && !launchedWith("--model", "-m")) {
			const model = ctx.modelRegistry.find(last.provider, last.id);
			if (model && ctx.modelRegistry.hasConfiguredAuth(model)) {
				try {
					await pi.setModel(model);
				} catch {
					// Keep pi's resolved default if the stored model can't be selected.
				}
			}
		}

		// After setModel, which may reset or clamp the level.
		if (last.thinkingLevel && !launchedWith("--thinking")) {
			pi.setThinkingLevel(last.thinkingLevel);
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const modelOverridden = launchedWith("--model", "-m");
		const thinkingOverridden = launchedWith("--thinking");
		if (modelOverridden && thinkingOverridden) return;

		const last = readLast();
		const model = modelOverridden ? last : ctx.model;
		if (!model) return;
		writeLast({
			provider: model.provider,
			id: model.id,
			thinkingLevel: thinkingOverridden ? last?.thinkingLevel : pi.getThinkingLevel(),
		});
	});
}
