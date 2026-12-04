// Run: node --test ~/.pi/agent/extensions/tests/
// Most cases come from commands that blocked real sessions.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addPrefixOverride,
	analyzeBashCommand,
	isPathAllowed,
	makeState,
	safeZoneGuidelines,
} from "../git-root-protection.ts";

const ROOT = "/work/repo";
const HOME = process.env.HOME ?? "/home/user";
const UNSET = "$GRP_TEST_SURELY_UNSET_VAR";

const concernsOf = (cmd: string) => analyzeBashCommand(cmd, makeState(ROOT, { gitRoot: ROOT }));
const details = (cmd: string) => concernsOf(cmd).map((c) => `${c.kind} ${c.detail}`);

describe("passes silently", () => {
	const cases: Array<[string, string]> = [
		["relative cd back into the repo", "cd pi-progress/partprobe && go mod tidy && cd ../.. && go vet ./..."],
		["read-only cd into a sibling repo", "cd ../ClickHouse; grep -rn -i gpg ci/jobs/release_job.py 2>/dev/null | head -40"],
		["read-only cd into pi docs", "cd /opt/homebrew/Cellar/pi/docs; grep -n -i timeout extensions.md | head -40"],
		["read-only cd home", "cd ~; ls -la .gnupg 2>/dev/null | head; cat .gnupg/gpg.conf"],
		["cd /tmp then read only", "cd /tmp; clickhouse client -q \"SELECT 1\""],
		["unzip -p is a read", "cd /Applications/Firefox.app/Contents/Resources; unzip -p browser/omni.ja 'x.xhtml' | grep -n key"],
		[
			"heredoc body is not executed by the shell",
			"cd pi-progress && python3 - <<'EOF'\nimport os\nos.system(\"git clone x\")\nopen('/etc/x', 'w')\ncd /tmp\nEOF\necho done",
		],
		["cat into file with heredoc", "cd pi-progress/backfill\ncat > sql/state.sql <<'EOF'\nSELECT 1 > /opt/x\nEOF\nls"],
		[
			"user's docker command",
			`SHA=07b1330; ROOT=$(pwd); BIN="$ROOT/tmp/ch-bin/clickhouse-$SHA"
 docker run --rm --entrypoint /usr/bin/clickhouse -v "$BIN:/usr/bin/clickhouse:ro" clickhouse/clickhouse-server:latest local -q "SELECT
 value FROM system.build_options WHERE name='GIT_HASH'"
 docker run -d --name "ch-test-$SHA" -e TZ=Europe/Amsterdam -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 \\
   -p 127.0.0.1:19001:9000 -p 127.0.0.1:18124:8123 \\
   -v "$BIN:/usr/bin/clickhouse:ro" clickhouse/clickhouse-server:latest >/dev/null
 for i in $(seq 1 50); do clickhouse client --port 19001 -q "SELECT 1" >/dev/null 2>&1 && echo ready && break; sleep 0.2; done
 clickhouse client --port 19001 -q "SELECT version(), timezone()"
 clickhouse client --port 19001 -q "SELECT count() FROM remote('127.0.0.{2,3}', system.one)"; docker logs ch-test-$SHA 2>&1 | tail -3`,
		],
		[
			"container-side paths in docker sh -c",
			"cd pi-progress/padprobe && docker run --rm -v \"$PWD:/work\" img sh -c 'mkdir -p /r/configs; printf x > /r/configs/d; cd /x'",
		],
		["docker cp into a container", "docker cp ./x.txt ctr:/etc/x.txt"],
		["git clone into pi-progress", "git clone -q --depth 1 https://github.com/yandex-cloud/geesefs pi-progress/tmp/geesefs 2>&1 | tail -2"],
		["git clone into cwd inside repo", "cd pi-progress && git clone -q https://github.com/a/MiddleClick && cd MiddleClick && git log -1"],
		["local git clone with --branch", "git clone -q --no-hardlinks --branch lld . pi-progress/rebase-check && cd pi-progress/rebase-check && git fetch -q ../.."],
		[
			"variables resolve to repo paths",
			"set -e; M=pi-progress/tmp/mut; rm -rf $M; mkdir -p $M; rsync -a --exclude pi-progress --exclude .git ./ $M/; cd $M\ncp a b",
		],
		["for loop with unknown loop var", "cd pi-progress && for f in a/*.ts; do mv \"$f\" \"$f.txt\"; done; cd ..; git status --short"],
		[
			"git -C and relative cp",
			"F=ci/x.py; git checkout HEAD -- $F; cd tmp/syncsim && git -C ../.. show HEAD:$F > pr.py && cp both.py ../../$F",
		],
		["git -C read-only elsewhere", "git -C ../other log --oneline -3"],
		["fd redirects and /dev/null", "ls 2>/dev/null >/dev/null; echo x &>/dev/null; echo y >&2"],
		["--rm is not rm", "echo --rm /opt/foo"],
		["sed without -i", "sed -n '1,20p' /etc/hosts"],
		["comment mentions writes", "ls # > /opt/x && rm -rf /opt"],
		["redirect inside quotes", "echo 'a > /opt/x' \"b >> /opt/y\""],
		["subshell keeps outer cwd", "(cd /opt && ls); touch x"],
	];
	for (const [name, cmd] of cases) test(name, () => assert.deepEqual(details(cmd), []));
});

describe("flags real writes", () => {
	const cases: Array<[string, string, string]> = [
		["rm outside", "rm -rf /opt/foo", "write rm /opt/foo"],
		["docker bind mount outside", "docker run --rm -v /etc:/x img", "write docker bind mount /etc"],
		["docker --mount bind", "docker run --mount type=bind,src=/srv/data,dst=/d img", "write docker bind mount /srv/data"],
		["redirect to /tmp", "echo hi > /tmp/x", "tmp redirect → /tmp/x"],
		["pipe to /tmp", "dataplanectl --help 2>&1 | sed -n '1,120p' > /tmp/dpi_help.txt; wc -l /tmp/dpi_help.txt", "tmp redirect → /tmp/dpi_help.txt"],
		["relative write after cd /tmp", "cd /tmp && echo hi > t.txt", "tmp redirect → /tmp/t.txt"],
		["clone outside", "cd .. && git clone https://github.com/a/b.git", "clone git clone → /work/b"],
		["git checkout in sibling repo", "cd ../other && git checkout -b x", "write git checkout in /work/other"],
		["cp to /etc", "cp a.txt /etc/hosts", "write cp → /etc/hosts"],
		["sed -i outside", "sed -i '' s/a/b/ /etc/x.conf", "write sed -i /etc/x.conf"],
		["perl -pi outside", "perl -0pi -e 's/a/b/' ~/.zshrc", `write perl -i ${HOME}/.zshrc`],
		["write after unresolved cd", `cd "${UNSET}" && touch x`, "write touch x (relative to a directory the guard could not resolve)"],
		["bash -c payload", "bash -c 'echo x > /opt/y'", "write redirect → /opt/y"],
		["tee outside", "echo x | tee -a /opt/log", "write tee → /opt/log"],
		["command substitution", "x=$(echo; mkdir /opt/z)", "write mkdir /opt/z"],
		["curl -o", "curl -fsSL -o /opt/f https://x", "write curl -o /opt/f"],
		["tar extract outside", "tar xzf a.tgz -C /opt/dst", "write tar extract into /opt/dst"],
		["sudo wrapper", "sudo -u root rm /etc/passwd", "write rm /etc/passwd"],
		["unparseable falls back", "echo 'oops > /opt/x", "write redirect → /opt/x"],
	];
	for (const [name, cmd, expected] of cases) test(name, () => assert.deepEqual(details(cmd), [expected]));
});

describe("isPathAllowed", () => {
	const base = mkdtempSync(join(tmpdir(), "grp-test-"));
	after(() => rmSync(base, { recursive: true, force: true }));
	const zone = join(base, "home", ".pi");
	const dotfiles = join(base, "home", "dotfiles");
	mkdirSync(join(zone, "agent"), { recursive: true });
	mkdirSync(join(dotfiles, "ext"), { recursive: true });
	writeFileSync(join(dotfiles, "ext", "a.ts"), "");
	symlinkSync(join(dotfiles, "ext"), join(zone, "agent", "extensions"));

	test("path through a symlink inside the zone", () => {
		const state = makeState(zone, { gitRoot: null });
		assert.equal(isPathAllowed(join(zone, "agent", "extensions", "a.ts"), state), true);
		assert.equal(isPathAllowed(join(dotfiles, "ext", "a.ts"), state), true);
		assert.equal(isPathAllowed(join(dotfiles, "ext", "new.ts"), state), true);
		assert.equal(isPathAllowed(join(dotfiles, "other.ts"), state), false);
	});

	test("prefix overrides", () => {
		const state = makeState(ROOT, { gitRoot: ROOT });
		assert.equal(addPrefixOverride(state, "/"), "refusing to allow filesystem root");
		assert.equal(addPrefixOverride(state, HOME), "refusing to allow $HOME (too broad)");
		assert.equal(addPrefixOverride(state, "/opt/shared/"), null);
		assert.equal(isPathAllowed("/opt/shared/x/y", state), true);
		assert.deepEqual(analyzeBashCommand("rm -rf /opt/shared/x", state), []);
	});
});

test("guidelines name the real paths", () => {
	const lines = safeZoneGuidelines(makeState(ROOT, { gitRoot: ROOT }));
	assert.ok(lines[0].includes(ROOT) && lines[0].includes(`${ROOT}/pi-progress/`));
});
