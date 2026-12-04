/**
 * Git Root Protection Extension
 *
 * Keeps writes inside the git root (or cwd when there is no .git), with
 * pi-progress/ as the temp dir. Anything else asks the user first.
 *
 * - write/edit: the target path is checked directly; /tmp writes are
 *   redirected to pi-progress/<session-name>/.
 * - bash: the command is tokenized and walked in order, tracking `cd` and
 *   simple `VAR=value` assignments, so only real writes outside the safe zone
 *   prompt (redirects, cp/mv/rm/mkdir/..., sed -i, git clone, docker bind
 *   mounts, ...). Heredoc bodies and container-side arguments are ignored.
 *   Writes to /tmp are blocked at once with a hint; repeating the same
 *   command asks the user. Unparseable commands fall back to a regex scan.
 * - Symlinks inside the safe zone count as part of it (e.g. ~/.pi/agent ->
 *   ~/.dotfiles).
 * - The safe zone is announced to the model through system prompt guidelines.
 * - Session memory: exact paths or a prefix (refuses / and $HOME).
 * - Prompts time out (and block) after `gitRootProtection.promptTimeoutMs`
 *   from settings.json (default 30000; 0 waits forever).
 *
 * Tests: node --test ~/.pi/agent/extensions/tests/
 */

import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

export interface ProtectionState {
	gitRoot: string | null;
	cwd: string;
	piProgressDir: string;
	zoneRoots: string[]; // real paths of the safe zone and of symlinks inside it
	userOverrides: Map<string, boolean>;
	prefixOverrides: string[];
	bashOverrides: Set<string>;
	tmpBlocked: Set<string>; // /tmp signatures already bounced once without a prompt
	sessionContextName: string | null;
	askedForContextName: boolean;
}

export interface BashConcern {
	kind: "clone" | "write" | "tmp";
	signature: string;
	detail: string;
	targetPath?: string;
}

const HOME = process.env.HOME ? resolve(process.env.HOME) : "";

// ---------------------------------------------------------------------------
// Paths and the safe zone

function findGitRoot(startPath: string): string | null {
	let current = startPath;
	while (true) {
		if (existsSync(`${current}${sep}.git`)) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

function expandHome(p: string): string {
	if (p === "~") return HOME || p;
	if (p.startsWith("~/")) return HOME + p.slice(1);
	return p;
}

function under(p: string, root: string): boolean {
	return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** realpath that tolerates missing tails: resolves the nearest existing ancestor. */
function realpathLoose(p: string): string {
	let cur = p;
	const rest: string[] = [];
	while (true) {
		try {
			const real = realpathSync(cur);
			return rest.length ? resolve(real, ...rest.reverse()) : real;
		} catch {
			const parent = dirname(cur);
			if (parent === cur) return p;
			rest.push(basename(cur));
			cur = parent;
		}
	}
}

const ZONE_SKIP_DIRS = new Set([".git", "node_modules", "pi-progress", "target", "build", ".venv"]);

function collectZoneRoots(root: string): string[] {
	const realRoot = realpathLoose(root);
	const roots = new Set<string>([realRoot]);
	let budget = 5000;
	const walk = (dir: string, level: number) => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (--budget < 0) return;
			if (ZONE_SKIP_DIRS.has(e.name)) continue;
			const full = resolve(dir, e.name);
			if (e.isSymbolicLink()) {
				try {
					const real = realpathSync(full);
					// A link to an ancestor (or / or $HOME) would swallow everything.
					if (!under(realRoot, real) && real !== HOME) roots.add(real);
				} catch {
					// dangling link
				}
			} else if (e.isDirectory() && level < 2) {
				walk(full, level + 1);
			}
		}
	};
	walk(root, 1);
	return [...roots];
}

export function makeState(cwd: string, opts: { gitRoot?: string | null } = {}): ProtectionState {
	const gitRoot = opts.gitRoot !== undefined ? opts.gitRoot : findGitRoot(cwd);
	const root = gitRoot ?? cwd;
	return {
		gitRoot,
		cwd,
		piProgressDir: resolve(root, "pi-progress"),
		zoneRoots: collectZoneRoots(root),
		userOverrides: new Map(),
		prefixOverrides: [],
		bashOverrides: new Set(),
		tmpBlocked: new Set(),
		sessionContextName: null,
		askedForContextName: false,
	};
}

function zoneRoot(state: ProtectionState): string {
	return state.gitRoot ?? state.cwd;
}

function normalizePrefix(p: string): string {
	const abs = resolve(expandHome(p));
	if (abs.length > 1 && abs.endsWith(sep)) return abs.slice(0, -1);
	return abs;
}

function isCoveredByPrefix(absPath: string, state: ProtectionState): boolean {
	return state.prefixOverrides.some((prefix) => under(absPath, prefix));
}

/** Returns null on success or the reason the prefix is rejected. */
export function addPrefixOverride(state: ProtectionState, raw: string): string | null {
	if (!raw || !raw.trim()) return "empty prefix";
	const prefix = normalizePrefix(raw);
	if (prefix === sep) return "refusing to allow filesystem root";
	if (HOME && prefix === HOME) return "refusing to allow $HOME (too broad)";
	if (isCoveredByPrefix(prefix, state)) return null;
	state.prefixOverrides = state.prefixOverrides.filter((p) => !under(p, prefix));
	state.prefixOverrides.push(prefix);
	return null;
}

export function isPathAllowed(targetPath: string, state: ProtectionState): boolean {
	const abs = resolve(state.cwd, expandHome(targetPath));
	const override = state.userOverrides.get(abs);
	if (override !== undefined) return override;
	if (isCoveredByPrefix(abs, state)) return true;
	if (under(abs, resolve(zoneRoot(state)))) return true;
	const real = realpathLoose(abs);
	return state.zoneRoots.some((r) => under(real, r)) || isCoveredByPrefix(real, state);
}

function isTmpPath(abs: string): boolean {
	const roots = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"];
	if (process.env.TMPDIR) roots.push(resolve(process.env.TMPDIR));
	const real = realpathLoose(abs);
	return roots.some((r) => under(abs, r) || under(real, r));
}

function commonAncestorDir(paths: string[]): string | null {
	if (paths.length === 0) return null;
	const split = paths.map((p) => p.split(sep));
	const out: string[] = [];
	for (let i = 0; i < split[0].length; i++) {
		const seg = split[0][i];
		if (split.every((s) => s[i] === seg)) out.push(seg);
		else break;
	}
	if (out.length === 0) return null;
	return out.join(sep) || sep;
}

function sanitizeName(input: string): string {
	return input
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/--+/g, "-")
		.replace(/^-|-$/g, "");
}

function getExistingContextDirs(piProgressDir: string): string[] {
	try {
		if (!existsSync(piProgressDir)) return [];
		return readdirSync(piProgressDir, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name)
			.sort()
			.slice(0, 10);
	} catch {
		return [];
	}
}

function ensurePiProgressDir(state: ProtectionState): void {
	try {
		if (!existsSync(state.piProgressDir)) mkdirSync(state.piProgressDir, { recursive: true });
	} catch (err) {
		console.error(
			`Warning: Could not create pi-progress directory: ${err instanceof Error ? err.message : err}`,
		);
	}
}

// ---------------------------------------------------------------------------
// Shell lexer: words keep quoting so expansion can tell literals from variables.

type Piece =
	| { t: "s"; text: string } // single-quoted or escaped: literal
	| { t: "d"; text: string } // double-quoted: variables expand
	| { t: "u"; text: string } // unquoted: variables, tilde and globs expand
	| { t: "c"; inner: string | null }; // $(...), `...`, <(...); null for $((...))
type Word = Piece[];
type Token = { type: "word"; word: Word } | { type: "op"; op: string } | { type: "redir"; op: string };

class ParseError extends Error {}

function endOfBacktick(s: string, i: number): number {
	while (i < s.length) {
		if (s[i] === "\\") {
			i += 2;
			continue;
		}
		if (s[i] === "`") return i + 1;
		i++;
	}
	throw new ParseError("unbalanced `");
}

function endOfDouble(s: string, i: number): number {
	while (i < s.length) {
		const ch = s[i];
		if (ch === "\\") i += 2;
		else if (ch === '"') return i + 1;
		else if (ch === "$" && s[i + 1] === "(") i = findClose(s, i + 2) + 1;
		else if (ch === "`") i = endOfBacktick(s, i + 1);
		else i++;
	}
	throw new ParseError('unbalanced "');
}

/** Index of the `)` closing a group whose body starts at `i`. */
function findClose(s: string, i: number): number {
	let depth = 1;
	while (i < s.length) {
		const ch = s[i];
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === "'") {
			const j = s.indexOf("'", i + 1);
			if (j < 0) throw new ParseError("unbalanced '");
			i = j + 1;
			continue;
		}
		if (ch === '"') {
			i = endOfDouble(s, i + 1);
			continue;
		}
		if (ch === "`") {
			i = endOfBacktick(s, i + 1);
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")" && --depth === 0) return i;
		i++;
	}
	throw new ParseError("unbalanced (");
}

function skipHeredocBodies(s: string, i: number, docs: string[]): number {
	for (const delim of docs) {
		while (i < s.length) {
			const nl = s.indexOf("\n", i);
			const line = s.slice(i, nl < 0 ? s.length : nl);
			i = nl < 0 ? s.length : nl + 1;
			if (line.trim() === delim) break;
		}
	}
	return i;
}

function literalText(word: Word): string {
	return word.map((p) => (p.t === "c" ? "" : p.text)).join("");
}

export function lex(s: string): Token[] {
	const tokens: Token[] = [];
	let word: Word = [];
	let started = false;
	let expectDelim = false;
	const heredocs: string[] = [];

	const addText = (t: "s" | "d" | "u", text: string) => {
		started = true;
		const last = word[word.length - 1];
		if (last && last.t === t) (last as { text: string }).text += text;
		else word.push({ t, text });
	};
	const addSub = (inner: string | null) => {
		started = true;
		word.push({ t: "c", inner });
	};
	const endWord = () => {
		if (!started) return;
		if (expectDelim) {
			heredocs.push(literalText(word));
			expectDelim = false;
		} else {
			tokens.push({ type: "word", word });
		}
		word = [];
		started = false;
	};

	let i = 0;
	while (i < s.length) {
		const ch = s[i];
		const next = s[i + 1];

		if (ch === "\n") {
			endWord();
			tokens.push({ type: "op", op: ";" });
			i = skipHeredocBodies(s, i + 1, heredocs.splice(0));
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			endWord();
			i++;
			continue;
		}
		if (ch === "#" && !started) {
			const nl = s.indexOf("\n", i);
			i = nl < 0 ? s.length : nl;
			continue;
		}
		if (ch === "\\") {
			if (next !== "\n") addText("s", next ?? "");
			i += 2;
			continue;
		}
		if (ch === "'") {
			const j = s.indexOf("'", i + 1);
			if (j < 0) throw new ParseError("unbalanced '");
			addText("s", s.slice(i + 1, j));
			i = j + 1;
			continue;
		}
		if (ch === "$" && next === "'") {
			let j = i + 2;
			while (j < s.length && s[j] !== "'") j += s[j] === "\\" ? 2 : 1;
			if (j >= s.length) throw new ParseError("unbalanced $'");
			addText("s", s.slice(i + 2, j));
			i = j + 1;
			continue;
		}
		if (ch === '"') {
			addText("d", "");
			i++;
			while (true) {
				if (i >= s.length) throw new ParseError('unbalanced "');
				const c = s[i];
				if (c === '"') {
					i++;
					break;
				}
				if (c === "\\") {
					const n = s[i + 1];
					if (n === "\n") {
						// line continuation
					} else if (n === "$" || n === "`" || n === '"' || n === "\\") addText("s", n);
					else addText("d", c + (n ?? ""));
					i += 2;
				} else if (c === "$" && s[i + 1] === "(") {
					const j = findClose(s, i + 2);
					addSub(s[i + 2] === "(" ? null : s.slice(i + 2, j));
					i = j + 1;
				} else if (c === "`") {
					const j = endOfBacktick(s, i + 1);
					addSub(s.slice(i + 1, j - 1));
					i = j;
				} else {
					addText("d", c);
					i++;
				}
			}
			continue;
		}
		if (ch === "$" && next === "(") {
			const j = findClose(s, i + 2);
			addSub(s[i + 2] === "(" ? null : s.slice(i + 2, j));
			i = j + 1;
			continue;
		}
		if (ch === "`") {
			const j = endOfBacktick(s, i + 1);
			addSub(s.slice(i + 1, j - 1));
			i = j;
			continue;
		}
		if (ch === "$" && next === "{") {
			const j = s.indexOf("}", i + 2);
			if (j < 0) throw new ParseError("unbalanced ${");
			addText("u", s.slice(i, j + 1));
			i = j + 1;
			continue;
		}
		if ((ch === "<" || ch === ">") && next === "(") {
			endWord();
			const j = findClose(s, i + 2);
			addSub(s.slice(i + 2, j));
			i = j + 1;
			continue;
		}
		const redir = /^(?:&>>|&>|>>|>\||>&|<<<|<<-|<<|<>|<&|>|<)/.exec(s.slice(i, i + 3));
		if (redir) {
			const only = word[0];
			if (started && word.length === 1 && only.t === "u" && /^\d+$/.test(only.text)) {
				word = []; // fd number, e.g. the 2 in 2>&1
				started = false;
			} else {
				endWord();
			}
			const op = redir[0];
			i += op.length;
			if (op === "<<" || op === "<<-") expectDelim = true;
			else tokens.push({ type: "redir", op });
			continue;
		}
		const op = /^(?:&&|\|\||;;&?|;&|\|&|[;&|()])/.exec(s.slice(i, i + 3));
		if (op) {
			endWord();
			tokens.push({ type: "op", op: op[0] });
			i += op[0].length;
			continue;
		}
		addText("u", ch);
		i++;
	}
	endWord();
	return tokens;
}

// ---------------------------------------------------------------------------
// Walking the command

interface WalkCtx {
	state: ProtectionState;
	cwd: string | null; // null once a cd target could not be resolved
	vars: Map<string, string | null>;
	stack: (string | null)[];
	concerns: BashConcern[];
	seen: Set<string>;
	depth: number;
}

const VAR_RE = /\$(?:\{([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*)|([0-9#?@*$!-]))/g;

function lookupVar(name: string, ctx: WalkCtx): string | null {
	if (ctx.vars.has(name)) return ctx.vars.get(name) ?? null;
	if (name === "PWD") return ctx.cwd;
	if (name === "HOME") return HOME || null;
	return process.env[name] ?? null;
}

function expandVars(text: string, ctx: WalkCtx): string | null {
	let unknown = false;
	const out = text.replace(VAR_RE, (_m, braced?: string, plain?: string, special?: string) => {
		const name = braced ?? plain;
		if (special !== undefined || !name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
			unknown = true;
			return "";
		}
		const v = lookupVar(name, ctx);
		if (v === null) unknown = true;
		return v ?? "";
	});
	return unknown ? null : out;
}

/** Expanded word, or null when it depends on something we cannot know statically. */
function expandWord(word: Word, ctx: WalkCtx): string | null {
	let out = "";
	for (let k = 0; k < word.length; k++) {
		const p = word[k];
		if (p.t === "s") {
			out += p.text;
		} else if (p.t === "c") {
			if (p.inner?.trim() === "pwd" && ctx.cwd) out += ctx.cwd;
			else return null;
		} else {
			let text = p.text;
			if (p.t === "u") {
				if (k === 0 && (text === "~" || text.startsWith("~/"))) text = HOME + text.slice(1);
				if (/[*?]/.test(text)) return null;
			}
			const v = expandVars(text, ctx);
			if (v === null) return null;
			out += v;
		}
	}
	return out;
}

function pushConcern(ctx: WalkCtx, c: BashConcern): void {
	if (ctx.seen.has(c.signature)) return;
	ctx.seen.add(c.signature);
	ctx.concerns.push(c);
}

const DEV_SAFE = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/;

function checkWrite(
	ctx: WalkCtx,
	value: string | null | undefined,
	label: string,
	base: string | null = ctx.cwd,
	kind: "write" | "clone" = "write",
): void {
	if (value === null || value === undefined || value === "" || DEV_SAFE.test(value)) return;
	const abs = isAbsolute(value) ? resolve(value) : base ? resolve(base, value) : null;
	if (abs === null) {
		pushConcern(ctx, {
			kind,
			signature: `${kind}?:${value}`,
			detail: `${label} ${value} (relative to a directory the guard could not resolve)`,
		});
		return;
	}
	if (isPathAllowed(abs, ctx.state)) return;
	const k = isTmpPath(abs) ? "tmp" : kind;
	pushConcern(ctx, { kind: k, signature: `${k}:${abs}`, detail: `${label} ${abs}`, targetPath: abs });
}

type Arg = string | null;

function splitArgs(args: Arg[], valueFlags: Set<string> = new Set()) {
	const pos: Arg[] = [];
	const flags = new Map<string, Arg>();
	let endOpts = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (!endOpts && a === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && a !== null && a.startsWith("-") && a !== "-") {
			const eq = a.indexOf("=");
			if (a.startsWith("--") && eq > 0) flags.set(a.slice(0, eq), a.slice(eq + 1));
			else if (valueFlags.has(a)) flags.set(a, args[++k] ?? null);
			else flags.set(a, "");
			continue;
		}
		pos.push(a);
	}
	return { pos, flags };
}

function resolveFrom(base: string | null, v: Arg | undefined): string | null {
	if (v === null || v === undefined) return null;
	if (isAbsolute(v)) return resolve(v);
	return base ? resolve(base, v) : null;
}

const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time", "esac", "coproc"]);
const WRITE_REDIRS = new Set([">", ">>", ">|", "&>", "&>>", "<>", ">&"]);
const CLONE_VALUE_FLAGS = new Set([
	"-b", "--branch", "-o", "--origin", "--depth", "--reference", "--reference-if-able",
	"--separate-git-dir", "-c", "--config", "--template", "-j", "--jobs", "--filter",
	"--shallow-since", "--shallow-exclude", "--server-option", "-u", "--upload-pack", "--bundle-uri",
]);
const GIT_MUTATING = new Set([
	"add", "am", "apply", "checkout", "cherry-pick", "clean", "commit", "fetch", "gc", "merge",
	"mv", "pull", "rebase", "reset", "restore", "revert", "rm", "stash", "switch", "submodule",
]);
const RSYNC_VALUE_FLAGS = new Set([
	"-e", "--rsh", "--exclude", "--include", "--filter", "-f", "--exclude-from", "--include-from",
	"--files-from", "--rsync-path", "--chmod", "--log-file", "--backup-dir", "--suffix",
]);

function analyzeNested(script: string, ctx: WalkCtx): void {
	if (ctx.depth >= 5) return;
	const child: WalkCtx = { ...ctx, vars: new Map(ctx.vars), stack: [], depth: ctx.depth + 1 };
	walkScript(script, child);
}

function walkScript(script: string, ctx: WalkCtx): void {
	let tokens: Token[];
	try {
		tokens = lex(script);
	} catch {
		legacyScan(script, ctx);
		return;
	}
	let words: Word[] = [];
	let redirs: { op: string; target: Word }[] = [];
	const flush = () => {
		if (words.length || redirs.length) runSegment(words, redirs, ctx);
		words = [];
		redirs = [];
	};
	for (let k = 0; k < tokens.length; k++) {
		const t = tokens[k];
		if (t.type === "word") {
			words.push(t.word);
		} else if (t.type === "redir") {
			const target = tokens[k + 1];
			if (target?.type === "word") {
				redirs.push({ op: t.op, target: target.word });
				k++;
			}
		} else {
			flush();
			if (t.op === "(") ctx.stack.push(ctx.cwd);
			else if (t.op === ")" && ctx.stack.length) ctx.cwd = ctx.stack.pop() ?? null;
		}
	}
	flush();
}

function runSegment(words: Word[], redirs: { op: string; target: Word }[], ctx: WalkCtx): void {
	for (const w of [...words, ...redirs.map((r) => r.target)]) {
		for (const p of w) if (p.t === "c" && p.inner) analyzeNested(p.inner, ctx);
	}
	for (const r of redirs) {
		if (!WRITE_REDIRS.has(r.op)) continue;
		const v = expandWord(r.target, ctx);
		if (r.op === ">&" && (v === null || /^(?:\d+|-)$/.test(v))) continue;
		checkWrite(ctx, v, "redirect →");
	}
	runCommand(words, ctx);
}

function parseAssignment(word: Word, ctx: WalkCtx): [string, string | null] | null {
	const first = word[0];
	if (!first || first.t !== "u") return null;
	const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(first.text);
	if (!m) return null;
	const rest: Word = [{ t: "u", text: first.text.slice(m[0].length) }, ...word.slice(1)];
	return [m[1], expandWord(rest, ctx)];
}

function runCommand(input: Word[], ctx: WalkCtx): void {
	const w = input.slice();
	while (w.length) {
		const v = expandWord(w[0], ctx);
		if (v === "for" || v === "case" || v === "select") return;
		if (v === null || !KEYWORDS.has(v)) break;
		w.shift();
	}

	const assigns: [string, string | null][] = [];
	while (w.length) {
		const a = parseAssignment(w[0], ctx);
		if (!a) break;
		assigns.push(a);
		w.shift();
	}
	if (!w.length) {
		for (const [name, value] of assigns) ctx.vars.set(name, value);
		return;
	}

	// Strip wrappers: sudo, env, nohup, timeout, ...
	let args: Arg[] = w.map((x) => expandWord(x, ctx));
	while (args.length) {
		const name = args[0] === null ? null : basename(args[0]);
		if (name === null) return;
		if (!["sudo", "env", "command", "builtin", "exec", "nohup", "nice", "time", "timeout", "stdbuf"].includes(name)) break;
		args = args.slice(1);
		while (args.length) {
			const a = args[0];
			if (a !== null && a.startsWith("-")) {
				const takesValue = (name === "sudo" && /^-[ugCDhpT]$/.test(a)) || (name === "nice" && a === "-n") ||
					(name === "timeout" && /^-[sk]$/.test(a)) || (name === "env" && /^-[uCS]$/.test(a));
				args = args.slice(takesValue ? 2 : 1);
			} else if (name === "env" && a !== null && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
				args = args.slice(1);
			} else {
				break;
			}
		}
		if (name === "timeout") args = args.slice(1);
	}
	if (!args.length || args[0] === null) return;

	const cmd = basename(args[0]);
	const rest = args.slice(1);
	const W = (v: Arg | undefined, label: string, base: string | null = ctx.cwd) => checkWrite(ctx, v, label, base);

	switch (cmd) {
		case "cd":
		case "pushd": {
			const { pos } = splitArgs(rest);
			if (!pos.length) ctx.cwd = HOME || null;
			else ctx.cwd = pos[0] === "-" ? null : resolveFrom(ctx.cwd, pos[0]);
			return;
		}
		case "popd":
			ctx.cwd = null;
			return;
		case "mkdir":
		case "touch":
		case "rm":
		case "rmdir":
		case "unlink":
		case "shred":
		case "truncate": {
			const { pos } = splitArgs(rest, new Set(["-m", "--mode", "-r", "-t", "-d", "-s", "--size", "--reference"]));
			for (const p of pos) W(p, cmd);
			return;
		}
		case "chmod":
		case "chown":
		case "chgrp": {
			const { pos } = splitArgs(rest);
			for (const p of pos.slice(1)) W(p, cmd);
			return;
		}
		case "ln": {
			const { pos, flags } = splitArgs(rest, new Set(["-t", "--target-directory"]));
			const target = flags.get("-t") ?? flags.get("--target-directory") ?? (pos.length >= 2 ? pos[pos.length - 1] : undefined);
			W(target, "ln");
			return;
		}
		case "cp":
		case "mv":
		case "install":
		case "rsync":
		case "scp": {
			const valueFlags = cmd === "rsync" ? RSYNC_VALUE_FLAGS : new Set(["-t", "--target-directory", "-m", "-o", "-g", "-S", "-P", "-i", "-F"]);
			const { pos, flags } = splitArgs(rest, valueFlags);
			const target = flags.get("-t") ?? flags.get("--target-directory") ?? (pos.length >= 2 ? pos[pos.length - 1] : undefined);
			if (typeof target === "string" && (cmd === "rsync" || cmd === "scp") && /^[^/]*:/.test(target)) return;
			W(target, `${cmd} →`);
			return;
		}
		case "tee": {
			const { pos } = splitArgs(rest);
			for (const p of pos) W(p, "tee →");
			return;
		}
		case "sed":
		case "gsed": {
			const { pos, flags } = splitArgs(rest, new Set(["-e", "--expression", "-f", "--file", "-l"]));
			const inPlace = [...flags.keys()].some((f) => /^-[a-zA-Z]*i/.test(f) || f === "--in-place");
			if (!inPlace) return;
			const files = pos.filter((p) => p !== "");
			const hasScript = ["-e", "--expression", "-f", "--file"].some((f) => flags.has(f));
			for (const f of hasScript ? files : files.slice(1)) W(f, "sed -i");
			return;
		}
		case "perl": {
			const { pos, flags } = splitArgs(rest, new Set(["-e", "-E", "-I", "-M"]));
			if (![...flags.keys()].some((f) => /^-\w*i/.test(f))) return;
			const files = flags.has("-e") || flags.has("-E") ? pos : pos.slice(1);
			for (const f of files) W(f, "perl -i");
			return;
		}
		case "curl":
		case "wget": {
			const outFlags = cmd === "curl"
				? ["-o", "--output", "-c", "--cookie-jar", "--output-dir"]
				: ["-O", "--output-document", "-P", "--directory-prefix", "-o", "--output-file"];
			for (let k = 0; k < rest.length; k++) {
				const a = rest[k];
				if (a === null) continue;
				if (outFlags.includes(a)) {
					const v = rest[++k];
					if (v !== "-") W(v, `${cmd} ${a}`);
				} else {
					const long = outFlags.find((f) => f.startsWith("--") && a.startsWith(`${f}=`));
					if (long) W(a.slice(long.length + 1), `${cmd} ${long}`);
				}
			}
			return;
		}
		case "dd":
			for (const a of rest) if (a?.startsWith("of=")) W(a.slice(3), "dd of=");
			return;
		case "tar":
		case "bsdtar":
		case "gtar": {
			let mode = "";
			let archive: Arg | undefined;
			let dir: Arg | undefined;
			for (let k = 0; k < rest.length; k++) {
				const a = rest[k];
				if (a === null) continue;
				if (a === "-C" || a === "--directory") dir = rest[++k];
				else if (a.startsWith("--directory=")) dir = a.slice(12);
				else if (a === "-f" || a === "--file") archive = rest[++k];
				else if (a.startsWith("--file=")) archive = a.slice(7);
				else if (a === "--extract" || a === "--get") mode += "x";
				else if (a === "--create" || a === "--append" || a === "--update") mode += "c";
				else if (/^-?[A-Za-z]+$/.test(a) && (k === 0 || a.startsWith("-"))) {
					mode += a;
					if (a.includes("f")) archive = rest[++k];
				}
			}
			if (mode.includes("x")) W(dir ?? ".", "tar extract into");
			if (/[cru]/.test(mode) && archive !== "-") W(archive, "tar create");
			return;
		}
		case "unzip": {
			const k = rest.indexOf("-d");
			if (k >= 0) W(rest[k + 1], "unzip -d");
			else if (!rest.some((a) => a !== null && /^-[a-zA-Z]*[lptvZ]/.test(a))) W(".", "unzip into");
			return;
		}
		case "git":
			runGit(rest, ctx);
			return;
		case "docker":
		case "podman":
			runDocker(rest, ctx);
			return;
		case "sh":
		case "bash":
		case "zsh":
		case "dash":
		case "ksh": {
			const k = rest.findIndex((a) => a !== null && /^-[a-zA-Z]*c$/.test(a));
			const script = k >= 0 ? rest[k + 1] : undefined;
			if (typeof script === "string") analyzeNested(script, ctx);
			return;
		}
		case "eval":
			if (rest.every((a) => a !== null)) analyzeNested(rest.join(" "), ctx);
			return;
		case "make":
		case "gmake":
		case "ninja": {
			const k = rest.indexOf("-C");
			W(k >= 0 ? rest[k + 1] : ".", `${cmd} in`);
			return;
		}
		case "cargo":
			if (["build", "test", "run", "check", "fix", "fmt", "clean", "update", "add", "remove"].includes(rest[0] ?? "")) W(".", `cargo ${rest[0]} in`);
			return;
		case "npm":
		case "pnpm":
		case "yarn":
		case "bun":
			if (["install", "i", "ci", "add", "remove", "update", "uninstall"].includes(rest[0] ?? "")) W(".", `${cmd} ${rest[0]} in`);
			return;
		case "go":
			if (["build", "generate", "get", "fmt", "mod"].includes(rest[0] ?? "") && !(rest[0] === "mod" && rest[1] === "download")) W(".", `go ${rest[0]} in`);
			return;
		default:
			return;
	}
}

function runGit(args: Arg[], ctx: WalkCtx): void {
	let base = ctx.cwd;
	let k = 0;
	while (k < args.length) {
		const a = args[k];
		if (a === "-C") {
			base = resolveFrom(base, args[k + 1]);
			k += 2;
		} else if (a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
			k += 2;
		} else if (a !== null && a.startsWith("-")) {
			k++;
		} else {
			break;
		}
	}
	const sub = args[k];
	const rest = args.slice(k + 1);
	if (sub === "clone") {
		const { pos } = splitArgs(rest, CLONE_VALUE_FLAGS);
		const url = pos[0];
		if (url === undefined) return;
		let dest: Arg | undefined = pos[1];
		if (dest === undefined && url !== null) {
			const local = !url.includes("://") && !/^[^/]*:/.test(url);
			dest = local
				? basename(resolveFrom(base, url) ?? url)
				: basename(url.replace(/\/+$/, "").replace(/\.git$/, "").replace(/:/g, "/"));
		}
		if (dest === null || dest === undefined) {
			pushConcern(ctx, { kind: "clone", signature: "git-clone?", detail: "git clone (destination unknown)" });
			return;
		}
		checkWrite(ctx, dest, "git clone →", base, "clone");
	} else if (sub === "worktree" && rest[0] === "add") {
		const { pos } = splitArgs(rest.slice(1), new Set(["-b", "-B", "--reason"]));
		checkWrite(ctx, pos[0], "git worktree add →", base);
	} else if (sub === "init") {
		const { pos } = splitArgs(rest, new Set(["--template", "--separate-git-dir", "-b", "--initial-branch"]));
		checkWrite(ctx, pos[0] ?? ".", "git init", base);
	} else if (sub && GIT_MUTATING.has(sub)) {
		checkWrite(ctx, ".", `git ${sub} in`, base);
	}
}

/** Only host-side paths matter: bind mounts and `docker cp` destinations. */
function runDocker(args: Arg[], ctx: WalkCtx): void {
	const sub = args[0];
	if (sub === "cp") {
		const { pos } = splitArgs(args.slice(1));
		const dst = pos[pos.length - 1];
		if (typeof dst === "string" && !/^[\w.-]+:/.test(dst)) checkWrite(ctx, dst, "docker cp →");
		return;
	}
	if (sub !== "run" && sub !== "create") return;
	for (let k = 1; k < args.length; k++) {
		const a = args[k];
		if (a === null) continue;
		let spec: Arg | undefined;
		let mount = false;
		if (a === "-v" || a === "--volume" || a === "--mount") {
			spec = args[++k];
			mount = a === "--mount";
		} else if (a.startsWith("--volume=")) {
			spec = a.slice(9);
		} else if (a.startsWith("--mount=")) {
			spec = a.slice(8);
			mount = true;
		}
		if (typeof spec !== "string") continue;
		if (mount) {
			const kv = new Map(spec.split(",").map((p) => {
				const eq = p.indexOf("=");
				return eq < 0 ? [p, "true"] : [p.slice(0, eq), p.slice(eq + 1)];
			}));
			const src = kv.get("source") ?? kv.get("src");
			const ro = kv.has("readonly") || kv.has("ro");
			if (kv.get("type") === "bind" && src && !ro) checkWrite(ctx, src, "docker bind mount");
		} else {
			const [host, , mode = ""] = spec.split(":");
			if (!/^[/.~]/.test(host) || mode.split(",").includes("ro")) continue;
			checkWrite(ctx, host, "docker bind mount");
		}
	}
}

const LEGACY_PATTERNS: Array<{ re: RegExp; label: string }> = [
	{ re: /(?:>>?|\|\s*tee(?:\s+-a)?)\s*(['"]?)(\/[^\s'";&|]+)\1/g, label: "redirect →" },
	{ re: /(?<![\w-])(?:cp|mv|rsync)\s+[^|;&\n]*?(?<=\s)(\/[^\s'";&|]+)(?=\s|$)/g, label: "cp/mv/rsync to" },
	{ re: /(?<![\w-])(?:mkdir|touch|rm)\s+(?:-\S+\s+)*(\/[^\s'";&|]+)/g, label: "create/remove" },
	{ re: /(?<![\w-])curl\s+[^|;&\n]*?-o\s+(['"]?)(\/[^\s'";&|]+)\1/g, label: "curl -o" },
	{ re: /(?<![\w-])wget\s+[^|;&\n]*?-O\s+(['"]?)(\/[^\s'";&|]+)\1/g, label: "wget -O" },
	{ re: /(?<![\w-])tar\s+[^|;&\n]*?-C\s+(['"]?)(\/[^\s'";&|]+)\1/g, label: "tar -C" },
	{ re: /(?<![\w-])unzip\s+[^|;&\n]*?-d\s+(['"]?)(\/[^\s'";&|]+)\1/g, label: "unzip -d" },
	{ re: /(?<![\w-])dd\s+[^|;&\n]*?of=(['"]?)(\/[^\s'";&|]+)\1/g, label: "dd of=" },
];

/** Fallback for commands the lexer rejects (unbalanced quotes and the like). */
function legacyScan(cmd: string, ctx: WalkCtx): void {
	if (/(?<![\w-])git\s+clone\b/.test(cmd)) {
		pushConcern(ctx, { kind: "clone", signature: "git-clone?", detail: "git clone (command could not be parsed)" });
	}
	for (const { re, label } of LEGACY_PATTERNS) {
		for (const m of cmd.matchAll(re)) checkWrite(ctx, m[m.length - 1], label);
	}
}

export function analyzeBashCommand(cmd: string, state: ProtectionState): BashConcern[] {
	const ctx: WalkCtx = {
		state,
		cwd: state.cwd,
		vars: new Map(),
		stack: [],
		concerns: [],
		seen: new Set(),
		depth: 0,
	};
	walkScript(cmd, ctx);
	return ctx.concerns;
}

// ---------------------------------------------------------------------------
// Prompting

export function safeZoneGuidelines(state: ProtectionState): string[] {
	const root = zoneRoot(state);
	return [
		`Writes outside ${root} (bash, edit, write) stop for user approval. Keep writes inside it and put temp files under ${state.piProgressDir}/<task>/, never /tmp.`,
		`To work with files outside ${root}, pass the path to the command (rg PAT <dir>, git -C <dir> log, ls <dir>) instead of cd <dir>; after a cd the guard cannot resolve (variables, globs, $(...)), every relative write asks the user.`,
	];
}

function blockedHint(state: ProtectionState): string {
	return `Do not retry the same command. Keep writes inside ${zoneRoot(state)} (temp files: ${state.piProgressDir}/), or ask the user in chat to allow the path.`;
}

const DEFAULT_PROMPT_TIMEOUT_MS = 30_000;

function promptTimeoutMs(pi: ExtensionAPI): number {
	const raw = (pi.getSettings() as { gitRootProtection?: { promptTimeoutMs?: unknown } })
		.gitRootProtection?.promptTimeoutMs;
	return typeof raw === "number" && raw >= 0 ? raw : DEFAULT_PROMPT_TIMEOUT_MS;
}

interface DialogOpts {
	timeout?: number;
	signal?: AbortSignal;
}

/** Run a dialog with the configured timeout; `timedOut` separates silence from an explicit cancel. */
async function ask<T>(
	pi: ExtensionAPI,
	signal: AbortSignal | undefined,
	show: (opts: DialogOpts) => Promise<T | undefined>,
): Promise<{ value: T | undefined; timedOut: boolean }> {
	const timeout = promptTimeoutMs(pi);
	const started = Date.now();
	const value = await show({ timeout: timeout > 0 ? timeout : undefined, signal });
	const timedOut = value === undefined && timeout > 0 && Date.now() - started >= timeout;
	return { value, timedOut };
}

/** pi ignores `input()` placeholders and cannot prefill, so an empty Enter accepts `fallback`. */
async function inputWithDefault(
	ui: { input(title: string, placeholder?: string, opts?: DialogOpts): Promise<string | undefined> },
	title: string,
	fallback: string,
	opts: DialogOpts,
): Promise<string | undefined> {
	const value = await ui.input(`${title}\n[Enter = ${fallback}]`, fallback, opts);
	return value === "" ? fallback : value;
}

function timeoutNote(pi: ExtensionAPI): string {
	return `no user response within ${Math.round(promptTimeoutMs(pi) / 1000)}s`;
}

export default function (pi: ExtensionAPI) {
	let state: ProtectionState | null = null;

	pi.on("session_start", async (_event, ctx) => {
		if (!existsSync(ctx.cwd)) {
			ctx.ui.notify(`Error: CWD does not exist: ${ctx.cwd}`, "error");
			return;
		}
		state = makeState(ctx.cwd);
		ensurePiProgressDir(state);
		const rootDisplay = state.gitRoot ? `git root: ${state.gitRoot}` : `cwd: ${ctx.cwd} (no .git found)`;
		ctx.ui.notify(`✅ Write protection active\n${rootDisplay}\n📁 Temp dir: ${state.piProgressDir}`, "success");
	});

	pi.on("before_agent_start", async (event) => {
		if (!state) return;
		const options = event.systemPromptOptions;
		if (!options) return;
		options.promptGuidelines ??= [];
		for (const line of safeZoneGuidelines(state)) {
			if (!options.promptGuidelines.includes(line)) options.promptGuidelines.push(line);
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!state) return;
		const safeZoneDesc = `within ${zoneRoot(state)}${state.gitRoot ? "" : " (no git root)"} or ${state.piProgressDir}`;

		if (event.toolName === "bash") {
			const cmd = (event.input.command as string) ?? "";
			if (!cmd) return;

			const concerns = analyzeBashCommand(cmd, state).filter((c) => !state!.bashOverrides.has(c.signature));
			if (concerns.length === 0) return;
			const summary = concerns.map((c) => `  • ${c.detail}`).join("\n");

			const freshTmp = concerns.filter((c) => c.kind === "tmp" && !state!.tmpBlocked.has(c.signature));
			if (freshTmp.length) {
				for (const c of freshTmp) state.tmpBlocked.add(c.signature);
				return {
					block: true,
					reason:
						`Bash blocked without asking the user, it writes to a temp dir:\n${summary}\n` +
						`Use ${state.piProgressDir}/<task>/ instead of /tmp. ` +
						"If /tmp is truly required, run the identical command again and the user will be asked.",
				};
			}

			if (!ctx.hasUI) {
				return {
					block: true,
					reason: `Bash blocked, it writes outside the safe zone:\n${summary}\n${blockedHint(state)}`,
				};
			}

			const { value: choice, timedOut } = await ask(pi, ctx.signal, (opts) =>
				ctx.ui.select(
					`⚠️ Bash command writes outside safe zone\n\n${summary}\n\nCommand:\n  ${cmd}\n\nAllowed: ${safeZoneDesc}\n\nAllow this command?`,
					[
						"✓ Yes, allow (once)",
						"✗ No, block",
						"⊕ Allow & remember exact paths for session",
						"⊕ Allow a prefix & remember for session",
					],
					opts,
				),
			);

			if (timedOut) {
				return {
					block: true,
					reason: `Bash blocked (${timeoutNote(pi)}), it writes outside the safe zone:\n${summary}\n${blockedHint(state)}`,
				};
			}

			if (choice === "⊕ Allow & remember exact paths for session") {
				for (const c of concerns) state.bashOverrides.add(c.signature);
				return;
			}

			if (choice === "⊕ Allow a prefix & remember for session") {
				const pathConcerns = concerns.filter((c) => c.targetPath);
				if (pathConcerns.length === 0) {
					for (const c of concerns) state.bashOverrides.add(c.signature);
					ctx.ui.notify("No path-shaped concerns to prefix; remembered signatures instead.", "info");
					return;
				}
				const dirs = pathConcerns.map((c) => dirname(c.targetPath!));
				const suggested = commonAncestorDir(dirs) ?? dirs[0];
				// No timeout: the user is already engaged with the dialog.
				const input = await inputWithDefault(
					ctx.ui,
					"Allow which prefix for the session? (everything under it passes silently; refuses / and $HOME)",
					suggested,
					{ signal: ctx.signal },
				);
				if (!input) return { block: true, reason: `Bash blocked by user:\n${summary}\n${blockedHint(state)}` };
				const err = addPrefixOverride(state, input);
				if (err) return { block: true, reason: `Bash blocked (bad prefix: ${err}):\n${summary}` };
				ctx.ui.notify(`🔓 Session prefix added: ${normalizePrefix(input)}`, "success");
				return;
			}

			if (choice !== "✓ Yes, allow (once)") {
				return { block: true, reason: `Bash blocked by user:\n${summary}\n${blockedHint(state)}` };
			}
			return;
		}

		if (event.toolName !== "write" && event.toolName !== "edit") return;

		const absPath = resolve(state.cwd, expandHome(event.input.path as string));
		if (isPathAllowed(absPath, state)) return;

		// Lazily name the session dir the first time something targets /tmp.
		if (absPath.startsWith("/tmp") && !state.askedForContextName && ctx.hasUI) {
			state.askedForContextName = true;
			let contextName = pi.getSessionName();
			if (!contextName) {
				const existingDirs = getExistingContextDirs(state.piProgressDir);
				const suggestions = existingDirs.length > 0 ? existingDirs : ["temp-work", "investigation", "debugging"];
				const { value: choice } = await ask(pi, ctx.signal, (opts) =>
					inputWithDefault(
						ctx.ui,
						`Name this job for pi-progress tracking (suggestions: ${suggestions.join(", ")})`,
						suggestions[0] ?? "work",
						opts,
					),
				);
				if (choice) {
					contextName = sanitizeName(choice);
					pi.setSessionName(contextName);
				}
			}
			if (contextName) {
				state.sessionContextName = sanitizeName(contextName);
				try {
					mkdirSync(resolve(state.piProgressDir, state.sessionContextName), { recursive: true });
					ctx.ui.notify(`📁 Using pi-progress/${state.sessionContextName}/ for temp work`, "info");
				} catch (err) {
					console.error(`Failed to create session context dir: ${err}`);
				}
			}
		}

		if (absPath.startsWith("/tmp") && state.sessionContextName) {
			const relPath = absPath.slice("/tmp".length).replace(/^\//, "");
			event.input.path = resolve(state.piProgressDir, state.sessionContextName, relPath);
			ctx.ui.notify(`📝 Redirected /tmp → pi-progress/${state.sessionContextName}/${relPath}`, "info");
			return;
		}

		if (!ctx.hasUI) {
			return { block: true, reason: `Write blocked (outside safe zone): ${absPath}\n${blockedHint(state)}` };
		}

		const { value: choice, timedOut } = await ask(pi, ctx.signal, (opts) =>
			ctx.ui.select(
				`⚠️ Write outside safe zone\n\nTarget: ${absPath}\n\nAllowed: ${safeZoneDesc}\n\nAllow this write?`,
				[
					"✓ Yes, allow (once)",
					"✗ No, block",
					"⊕ Allow this exact path & remember for session",
					"⊕ Allow a prefix & remember for session",
				],
				opts,
			),
		);

		if (timedOut) {
			return {
				block: true,
				reason: `Write blocked (${timeoutNote(pi)}, outside safe zone): ${absPath}\n${blockedHint(state)}`,
			};
		}

		if (choice === "⊕ Allow this exact path & remember for session") {
			state.userOverrides.set(absPath, true);
			return;
		}

		if (choice === "⊕ Allow a prefix & remember for session") {
			// No timeout: the user is already engaged with the dialog.
			const input = await inputWithDefault(
				ctx.ui,
				"Allow which prefix for the session? (everything under it passes silently; refuses / and $HOME)",
				dirname(absPath),
				{ signal: ctx.signal },
			);
			if (!input) return { block: true, reason: `Write blocked by user: ${absPath}\n${blockedHint(state)}` };
			const err = addPrefixOverride(state, input);
			if (err) return { block: true, reason: `Write blocked (bad prefix: ${err}): ${absPath}` };
			ctx.ui.notify(`🔓 Session prefix added: ${normalizePrefix(input)}`, "success");
			return;
		}

		if (choice !== "✓ Yes, allow (once)") {
			return { block: true, reason: `Write blocked by user: ${absPath}\n${blockedHint(state)}` };
		}
	});
}
