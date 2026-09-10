#!/usr/bin/env node
/**
 * PreToolUse hook for context-compress.
 * Redirects data-fetching tools to context-compress MCP tools.
 *
 * Security: NO self-modification of settings.json or installed_plugins.json.
 * Config: Reads CONTEXT_COMPRESS_* env vars for opt-out of blocking behavior.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const TOOL_PREFIX = "context-compress";

// Hook controls are environment-only. This standalone bundled script does not
// load the MCP server's .context-compress.json configuration.
const blockCurl = process.env.CONTEXT_COMPRESS_BLOCK_CURL !== "0";
const blockWebFetch = process.env.CONTEXT_COMPRESS_BLOCK_WEBFETCH !== "0";
const nudgeOnRead = process.env.CONTEXT_COMPRESS_NUDGE_READ !== "0";
const nudgeOnGrep = process.env.CONTEXT_COMPRESS_NUDGE_GREP !== "0";
// Opt-in: when enabled, transparently wrap output-heavy Bash commands with
// `context-compress wrap` so the agent doesn't need to call execute() to
// benefit from compression. Default OFF to avoid surprising existing setups.
const filterBash = process.env.CONTEXT_COMPRESS_FILTER_BASH === "1";
const ccBin = process.env.CONTEXT_COMPRESS_BIN ?? "context-compress";
// Compression mode plumbed through to `context-compress wrap`. Values:
// "conservative" | "balanced" (default) | "aggressive" | "auto".
const ccMode = process.env.CONTEXT_COMPRESS_MODE;

const COMPRESSION_MODES = new Set(["conservative", "balanced", "aggressive", "auto"]);

/**
 * How to actually turn one of these behaviours off.
 *
 * Each opt-out is read from `process.env` of THIS hook process, which
 * settings.json "env" populates. The obvious spelling — prefixing the blocked
 * command, `VAR=0 <tool> …` — cannot work: the walk in segmentInvokesFetchTool
 * deliberately skips leading environment assignments so that `FOO=1 <tool>` is
 * still recognised, which strips the prefix before the flag is ever consulted.
 * Naming only the variable sent callers straight into that dead end and left
 * them retrying it, so the message names the file instead.
 */
function optOutHint(name: string): string {
	return (
		`Set ${name}=0 in ~/.claude/settings.json "env" to disable ` +
		`(prefixing the command with ${name}=0 does NOT work \u2014 it is stripped before this check).`
	);
}

/**
 * Reject configuration that could be interpreted as shell control or
 * expansion syntax before constructing an updated Bash command. Quotes and
 * spaces are deliberately allowed because valid installation paths may
 * contain them; every accepted token is shell-quoted below.
 */
function hasUnsafeShellConfig(value: string): boolean {
	for (const char of value) {
		const codePoint = char.codePointAt(0) ?? 0;
		if (codePoint < 32 || codePoint === 127 || ";&|<>`$".includes(char)) return true;
	}
	return false;
}

/** Remove one optional pair of quotes used to delimit a single config token. */
function unwrapConfigToken(value: string): string | null {
	if (value.length === 0 || value !== value.trim()) return null;
	const quote = value[0];
	if (quote !== "'" && quote !== '"') return value;
	if (value.length < 2 || value.at(-1) !== quote) return null;
	const unwrapped = value.slice(1, -1);
	return unwrapped.length > 0 && !unwrapped.includes(quote) ? unwrapped : null;
}

function isAbsoluteExecutablePath(value: string): boolean {
	return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
}

function isSupportedScriptPath(value: string): boolean {
	if (value.startsWith("-")) return false;
	if (isAbsoluteExecutablePath(value)) return true;
	// Relative script paths are supported only when they are already one token.
	return !/\s/.test(value);
}

/**
 * Parse the intentionally small CONTEXT_COMPRESS_BIN grammar:
 *   - a package-provided executable name (for example context-compress)
 *   - one absolute executable path
 *   - node or tsx followed by exactly one script path
 *
 * The node/tsx remainder is treated as one path so the unquoted form emitted
 * by older setup/plugin versions still works when its absolute path has spaces.
 */
function parseConfiguredBin(value: string): string[] | null {
	if (hasUnsafeShellConfig(value)) return null;

	const direct = unwrapConfigToken(value);
	if (!direct) return null;
	if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(direct)) return [direct];
	if (isAbsoluteExecutablePath(direct)) return [direct];

	const runtime = value.match(/^(node|tsx) +(.+)$/);
	if (!runtime) return null;
	const script = unwrapConfigToken(runtime[2]);
	if (!script || !isSupportedScriptPath(script)) return null;
	return [runtime[1], script];
}

/**
 * Commands whose output is the primary value and which produce no shell-state
 * side effects (no cd/export/etc.). Safe to redirect through `wrap` because
 * any subshell semantics would be identical.
 */
const WRAP_TARGETS: RegExp[] = [
	/^git\s+(status|log|diff|show|blame|branch|stash\s+list|grep|ls-files)/,
	/^(npm|yarn|pnpm|bun)\s+(install|i|add|test|run\s|update|outdated|audit|list|ls|view|info)/,
	/^cargo\s+(build|test|check|run|clippy|tree|search|metadata)/,
	/^(pytest|jest|mocha|vitest|tap|bats)\b/,
	/^(find|grep|rg|fd|ag|ripgrep)\b/,
	/^ls\s+(-R|-la|-al)/,
	/^docker\s+(build|ps|logs|images|inspect|stats)/,
	/^kubectl\s+(get|describe|logs|top|api-resources)/,
	/^terraform\s+(plan|show|state\s+list|state\s+show|validate)/,
	/^helm\s+(list|status|history|get)/,
	/^(make|gradle|bazel|nx|turbo)\b/,
	/^ps\s+(aux|-ef)/,
	// NOTE: top/htop/watch and follow-mode commands are deliberately absent —
	// they never terminate, and buffered `wrap` would hang until Bash timeout.
	/^(df|du)\b/,
	/^(go|rustc)\s+(test|build|vet|run)/,
];

/**
 * Does a package.json script body start a long-running watcher?
 *
 * `npm test` is on the wrap allowlist, but in a great many projects it maps to
 * a bare `vitest`/`jest --watch`, which never exits. Matching on the command
 * line alone cannot see that, so the script body has to be read.
 */
function isWatcherScript(body: string): boolean {
	const s = body.trim();
	if (/(^|\s)(--watch|--watchAll|--hot|-w)(\s|$)/.test(s)) return true;
	if (/(^|\s)(nodemon|concurrently|watchexec|cargo-watch|tsc-watch)(\s|$)/.test(s)) return true;
	// Tools that watch by default unless given a one-shot subcommand.
	if (/(^|\s)vitest(\s|$)/.test(s) && !/(^|\s)vitest\s+(run|related|bench)\b/.test(s)) return true;
	if (/(^|\s)vite(\s|$)/.test(s) && !/(^|\s)vite\s+(build|preview|optimize)\b/.test(s)) return true;
	if (/(^|\s)(next|nuxt|astro|remix|svelte-kit|expo)\s+(dev|start)\b/.test(s)) return true;
	return false;
}

/** Body of a package.json script in `cwd`, or null if unreadable/absent. */
function packageScriptBody(script: string, cwd: string): string | null {
	try {
		const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf-8")) as {
			scripts?: Record<string, unknown>;
		};
		const body = pkg.scripts?.[script];
		return typeof body === "string" ? body : null;
	} catch {
		return null;
	}
}

function shouldWrap(cmd: string, cwd: string): boolean {
	const trimmed = cmd.trim();
	// Don't wrap if user is redirecting output to a file/device — they want raw.
	if (/(?:^|\s)(?:>|>>|\d?>&)\s*\S/.test(trimmed)) return false;
	// Don't wrap if command pipes into another tool — already shaping output.
	if (/\|/.test(trimmed)) return false;
	// Don't wrap multi-statement scripts (semicolons, &&, ||) — too hard to
	// reason about state side-effects across statements.
	if (/&&|\|\||;/.test(trimmed)) return false;
	// A lone `&` backgrounds the job. Wrapping it hands the whole thing to `wrap`,
	// whose shell forks and returns immediately, so nothing is ever captured and
	// the caller gets an empty result for a command that is still running.
	if (/(?<!&)&(?!&)/.test(trimmed)) return false;
	// Never-ending / interactive commands: buffered wrap captures stdout until
	// exit, so these would hang with zero output until the Bash timeout.
	if (/^(top|htop|watch)\b/.test(trimmed)) return false;
	if (/\blogs\b[^|]*\s(-[a-zA-Z]*f|--follow)\b/.test(trimmed)) return false; // docker/kubectl logs -f
	if (/^docker\s+stats\b/.test(trimmed) && !trimmed.includes("--no-stream")) return false;
	if (/\s--?watch\b/.test(trimmed)) return false; // tsc --watch, vitest --watch, etc.
	if (/^cargo\s+watch\b/.test(trimmed)) return false;
	// Bare `vitest` starts watch mode; only the one-shot subcommands are safe.
	if (/^vitest\b/.test(trimmed) && !/^vitest\s+(run|related|bench)\b/.test(trimmed)) return false;
	// Dev servers / watchers via package scripts never terminate either.
	if (/^(npm|yarn|pnpm|bun)\s+(run\s+)?(dev|start|watch|serve)\b/.test(trimmed)) return false;
	// Watcher-ish build-tool targets: `make dev`, `nx serve app`, `turbo watch`.
	if (/^(make|gradle|bazel|nx|turbo)\s+\S*\b(dev|watch|serve|start)\b/.test(trimmed)) return false;
	// Finally, resolve package scripts: the name says nothing about whether the
	// body exits ("npm test" → "vitest" is a watcher).
	const script = trimmed.match(/^(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?([A-Za-z0-9:._-]+)/);
	if (script) {
		const name = script[1] === "t" ? "test" : script[1];
		const body = packageScriptBody(name, cwd);
		if (body && isWatcherScript(body)) return false;
	}
	return WRAP_TARGETS.some((re) => re.test(trimmed));
}

function shellQuote(s: string): string {
	// Bare shell-safe words preserve the current readable command shape. All
	// other values, including paths with spaces or quotes, become one inert word.
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
	return `'${s.replace(/'/g, "'\\''")}'`;
}

function buildWrapCommand(command: string): string | null {
	const binTokens = parseConfiguredBin(ccBin);
	if (!binTokens) return null;
	if (ccMode !== undefined && !COMPRESSION_MODES.has(ccMode)) return null;

	const tokens = [
		...binTokens,
		"wrap",
		...(ccMode === undefined ? [] : ["--mode", ccMode]),
		command,
	];
	return tokens.map(shellQuote).join(" ");
}

let raw = "";
process.stdin.setEncoding("utf-8");
for await (const chunk of process.stdin) raw += chunk;

let input: Record<string, unknown>;
try {
	const parsed: unknown = JSON.parse(raw);
	// `null`, `[1,2]` and `"x"` are all valid JSON. Only an object carries the
	// PreToolUse payload, and reading a field off `null` threw a TypeError that
	// left the hook exiting 1 with a stack trace — the one malformed shape that
	// was not handled, while every other one fell through and allowed the call.
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		process.exit(0);
	}
	input = parsed as Record<string, unknown>;
} catch {
	process.exit(0);
}
const tool = input.tool_name ?? "";
const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;

/**
 * Emit a PreToolUse hook result and exit.
 *
 * Field names follow the Claude Code PreToolUse contract:
 * `permissionDecision` ("allow" | "deny" | "ask") paired with
 * `permissionDecisionReason`, plus `updatedInput` to rewrite tool arguments
 * and `additionalContext` to append guidance. The legacy top-level
 * `decision` / `reason` fields are deprecated and are not emitted.
 */
function respond(output: Record<string, unknown>): void {
	console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...output } }));
	process.exit(0);
}

/**
 * Does this shell command invoke a download tool?
 *
 * Checks the first word of every command position (start of line, after a pipe,
 * `&&`, `||`, `;`, or a subshell) and compares its basename, so a path-qualified
 * or quoted invocation is recognized too.
 */
/** One shell word, and whether it arrived quoted. */
interface Word {
	text: string;
	quoted: boolean;
}

/**
 * Split a command into words the way a shell would, so quoted text stays data.
 *
 * The previous version split on whitespace and stripped quotes at the edges of
 * each piece. `"curl/wget blocked"` therefore became the two words
 * `"curl/wget` and `blocked"`, and basenaming the first at `/` produced `wget`
 * — a tool name that only ever existed inside a grep pattern.
 */
function tokenize(segment: string): Word[] {
	const words: Word[] = [];
	let text = "";
	let quoted = false;
	let started = false;
	let quote: string | null = null;

	const flush = (): void => {
		if (started) words.push({ text, quoted });
		text = "";
		quoted = false;
		started = false;
	};

	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
		if (quote !== null) {
			if (ch === quote) quote = null;
			else text += ch;
			started = true;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			quoted = true;
			started = true;
		} else if (/\s/.test(ch)) {
			flush();
		} else if (ch === "\\" && i + 1 < segment.length) {
			text += segment[++i];
			started = true;
		} else {
			text += ch;
			started = true;
		}
	}
	flush();
	return words;
}

/**
 * Split at command boundaries, ignoring operators inside quotes.
 *
 * `rg 'curl|wget' docs/` is one command. Splitting at that pipe produced the
 * segment `wget' docs/`, whose first word basenamed to a tool name.
 */
function splitCommandPositions(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: string | null = null;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote !== null) {
			if (ch === quote) quote = null;
			current += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			current += ch + command[++i];
			continue;
		}
		const pair = command.slice(i, i + 2);
		if (pair === "&&" || pair === "||" || pair === "$(") {
			segments.push(current);
			current = "";
			i += 1;
			continue;
		}
		if (ch === "|" || ch === ";" || ch === "\n" || ch === "`" || ch === "(") {
			segments.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	segments.push(current);
	return segments;
}

/** A word reached while looking for a segment's command, with its basename. */
interface Visited {
	word: Word;
	basename: string;
	index: number;
}

// Wrappers that run the command that follows them, and shell keywords that
// introduce one. Skipping these catches `timeout 10 curl`, `nice -n 10 curl`,
// `sudo -u nobody curl`, and `for u in a b; do curl $u; done` without scanning
// arbitrary words, which would flag `man curl` and `echo curl`.
const RUNNERS = /^(xargs|env|sudo|doas|nohup|time|command|nice|stdbuf|timeout)$/i;
const KEYWORDS = /^(do|then|else|elif|if|while|until|for|done|fi|exec|then;|\{)$/i;
/** A wrapper's own operands: `timeout 10`, `nice -n 10`, `sudo -u nobody`. */
const OPERAND = /^(\d+[smhd]?|[A-Za-z_][\w.-]*)$/;
const NUMERIC_OPERAND = /^\d+[smhd]?$/;

/**
 * A quoted word is a literal, so its slashes are not a path: `"curl"` is an
 * invocation, `"curl/wget blocked"` is a grep pattern.
 */
function basenameOf(word: Word): string {
	return word.quoted ? word.text : (word.text.split(/[\\/]/).pop() ?? "");
}

/**
 * The words a shell would pass through before reaching the command, ending with
 * the command itself.
 *
 * Two failures bracket this walk, so it is written to the shape of both.
 * Scanning every word denied `sudo apt install <tool>` and `timeout 5 npm ls
 * <tool>`, because the tool name appeared as an ARGUMENT to apt and npm.
 * Consuming exactly one operand after a wrapper then allowed `sudo -u nobody
 * -g wheel <tool>`, `timeout -k 5 10 <tool>`, `nice -n 19 ionice -c3 <tool>`
 * and `xargs -a f -n 1 -P 4 <tool>` — real invocations, because a wrapper can
 * take several operands and a flag can take a value.
 *
 * What separates them: a flag means we are still inside a wrapper's options, and
 * a numeric operand is never a command name. Only a NON-numeric operand is a
 * candidate command, and one of those ends the wrapper.
 */
function leadingWords(words: Word[]): Visited[] {
	const visited: Visited[] = [];
	let sawWrapper = false;
	let skippedOperand = false;

	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		if (!word.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text)) continue; // env assignment
		if (!word.quoted && word.text.startsWith("-")) {
			// A flag re-opens the wrapper's own arguments: its value is not a command.
			skippedOperand = false;
			continue;
		}
		const basename = basenameOf(word);
		visited.push({ word, basename, index: i });
		if (RUNNERS.test(basename)) {
			sawWrapper = true;
			skippedOperand = false;
			continue;
		}
		if (KEYWORDS.test(basename)) continue; // shell keyword introduces a command
		if (sawWrapper && NUMERIC_OPERAND.test(basename)) continue; // `timeout 10`
		if (sawWrapper && !skippedOperand && OPERAND.test(basename)) {
			skippedOperand = true;
			continue;
		}
		break; // an ordinary command: stop before its arguments
	}
	return visited;
}

/** Does one command segment start with a download tool, seeing past wrappers? */
function segmentInvokesFetchTool(segment: string): boolean {
	const FETCH_TOOLS = /^(curl|wget\d*|aria2c|httpie|http|xh)$/i;
	// `bash -c "<script>"` carries commands, unlike every other quoted argument.
	const SHELLS = /^(bash|sh|zsh|dash|ksh|ash)$/i;

	const words = tokenize(segment);
	for (const visited of leadingWords(words)) {
		if (FETCH_TOOLS.test(visited.basename)) return true;
		if (SHELLS.test(visited.basename)) {
			// The argument to -c is a script, so scan it as one.
			const rest = words.slice(visited.index + 1);
			const flag = rest.findIndex((w) => w.text === "-c");
			const script = flag >= 0 ? rest[flag + 1] : undefined;
			return script !== undefined && isFetchCommand(script.text);
		}
	}
	return false;
}

/**
 * Remove heredoc bodies before looking for command positions.
 *
 * isFetchCommand treats every newline as a command boundary. That is right for
 * a script and wrong for a heredoc: `python3 - <<'PY' … PY` carries arbitrary
 * text, and any line inside it that happened to start with a tool name — after
 * the env-assignment skip, `VAR=0 <tool>` inside a comment was enough — was read
 * as an invocation. Writing a commit message, a doc block or a test fixture that
 * mentions one of these tools at the start of a line was therefore denied.
 *
 * A heredoc fed to `bash` really can invoke the tool, so this trades a missed
 * case for the false positives. That is the right way round here: the block is a
 * redirection nudge and not a security boundary (see the note at its call site),
 * and being unable to edit a file that mentions the word costs more than a
 * download that was never restricted in the first place.
 */
function stripHeredocBodies(command: string): string {
	// Unterminated heredoc: strip to the end rather than leave the body scannable.
	return command.replace(
		/<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\r?\n|$)|$)/g,
		" ",
	);
}

/**
 * Is this command handing HTTP-calling code to an interpreter to run?
 *
 * The previous test ran three regexes over the whole command string, so the
 * pattern only had to APPEAR: `grep -rn "requests.get(" src/`, a commit message
 * mentioning it, `sed` rewriting it, and a heredoc authoring a Python file that
 * used it were all denied. Inline HTTP only matters when something executes it,
 * so the interpreter has to be the command and the code has to be its inline
 * argument.
 *
 * As on the curl path, a heredoc body is not scanned. `python3 - <<PY … PY` is
 * genuinely execution, so this is a deliberate miss: the block is a redirection
 * nudge and not a security boundary, and denying every attempt to WRITE such a
 * file costs more than missing one that runs it.
 */
function runsInlineHttp(command: string): boolean {
	const INTERPRETERS = /^(python[\d.]*|node|deno|bun|ruby|perl|php)$/i;
	const INLINE_FLAGS = new Set(["-c", "-e", "-E", "-r", "--eval", "--execute"]);
	const HTTP_CALL = [
		/fetch\s*\(\s*['"](https?:\/\/|http)/i,
		/requests\.(get|post|put)\s*\(/i,
		/http\.(get|request)\s*\(/i,
	];

	for (const segment of splitCommandPositions(stripHeredocBodies(command))) {
		const words = tokenize(segment);
		for (const visited of leadingWords(words)) {
			if (!INTERPRETERS.test(visited.basename)) continue;
			for (let i = visited.index + 1; i < words.length - 1; i++) {
				if (words[i].quoted || !INLINE_FLAGS.has(words[i].text)) continue;
				const code = words[i + 1].text;
				if (HTTP_CALL.some((pattern) => pattern.test(code))) return true;
			}
		}
	}
	return false;
}

function isFetchCommand(command: string): boolean {
	return splitCommandPositions(stripHeredocBodies(command)).some(segmentInvokesFetchTool);
}

/**
 * Some clients load MCP tool schemas on demand rather than up front.
 *
 * Every redirect below names an mcp__ tool. Where schemas are deferred that name
 * is not callable yet, and a model that does not know to load it first reads the
 * redirect as a dead end and falls back to whatever Bash still allows — which is
 * how a run can hit the same denial four times and never use the alternative.
 */
const LOAD_HINT =
	"If these tools are not already in your tool list, their schemas load on demand \u2014 load them first, then call.";

// ─── Bash: redirect data-fetching commands ───
if (tool === "Bash") {
	const command = String(toolInput.command ?? "");

	// curl/wget → deny and redirect.
	//
	// Match the command *basename* at any command position, not a bare token: the
	// old pattern let `/usr/bin/curl`, `"curl"`, and `wget2` straight through.
	// Deliberately NOT covered: variable indirection (`CURL=curl; $CURL …`),
	// intra-word quoting (`c"u"rl`), and backslash line continuations — resolving
	// those needs a shell parser. This is a redirection nudge, not a security boundary — SECURITY.md
	// documents that outbound networking is unrestricted, and a determined caller
	// can still reach the network (for example through /dev/tcp). Its job is to
	// catch the ordinary spellings an agent actually produces.
	if (blockCurl && isFetchCommand(command)) {
		respond({
			permissionDecision: "deny",
			permissionDecisionReason: `${TOOL_PREFIX}: curl/wget blocked. Use mcp__${TOOL_PREFIX}__fetch_and_index(url, source) to fetch URLs, or mcp__${TOOL_PREFIX}__execute(language, code) to run HTTP calls in sandbox. ${LOAD_HINT} ${optOutHint("CONTEXT_COMPRESS_BLOCK_CURL")}`,
		});
	}

	// inline fetch → deny and redirect
	if (blockCurl && runsInlineHttp(command)) {
		respond({
			permissionDecision: "deny",
			permissionDecisionReason: `${TOOL_PREFIX}: Inline HTTP blocked. Use mcp__${TOOL_PREFIX}__execute(language, code) to run HTTP calls in sandbox, or mcp__${TOOL_PREFIX}__fetch_and_index(url, source) for web pages. ${LOAD_HINT}`,
		});
	}

	// Auto-wrap output-heavy commands so their stdout flows through the
	// compression pipeline transparently. Opt-in via CONTEXT_COMPRESS_FILTER_BASH=1.
	// `cwd` comes from the hook payload; fall back to our own for direct invocations.
	const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
	if (filterBash && shouldWrap(command, cwd)) {
		const updatedCommand = buildWrapCommand(command);
		if (updatedCommand) {
			// Say so. The Task branch below already discloses its rewrite for exactly
			// this reason: the individual filters do mark what they dropped in-band,
			// but without provenance the agent cannot tell "the command printed this"
			// from "a hook rewrote my command and something else printed this".
			respond({
				updatedInput: {
					command: updatedCommand,
				},
				additionalContext:
					`${TOOL_PREFIX}: this command was wrapped so its stdout flows through the ` +
					"compression pipeline — the output you receive is filtered, not raw. " +
					optOutHint("CONTEXT_COMPRESS_FILTER_BASH"),
			});
		}
	}

	// Allow all other Bash commands
	process.exit(0);
}

// ─── Read: nudge toward execute_file ───
if (tool === "Read" && nudgeOnRead) {
	respond({
		additionalContext: `CONTEXT TIP: If this file is large (>50 lines), prefer mcp__${TOOL_PREFIX}__execute_file(path, language, code) — processes in sandbox, only stdout enters context.`,
	});
}

// ─── Grep: nudge toward execute ───
if (tool === "Grep" && nudgeOnGrep) {
	respond({
		additionalContext: `CONTEXT TIP: If results may be large, prefer mcp__${TOOL_PREFIX}__execute(language: "shell", code: "grep ...") — runs in sandbox, only stdout enters context.`,
	});
}

// ─── WebFetch: deny + redirect to sandbox ───
if (tool === "WebFetch" && blockWebFetch) {
	const url = String(toolInput.url ?? "");
	respond({
		permissionDecision: "deny",
		permissionDecisionReason: `${TOOL_PREFIX}: WebFetch blocked. Use mcp__${TOOL_PREFIX}__fetch_and_index(url: "${url}", source: "...") to fetch this URL in sandbox. Then use mcp__${TOOL_PREFIX}__search(queries: [...]) to query results. ${LOAD_HINT}`,
	});
}

// ─── Task/Agent: inject context-compress routing into subagent prompts ───
if (tool === "Task" || tool === "Agent") {
	const subagentType = String(toolInput.subagent_type ?? "");
	const prompt = String(toolInput.prompt ?? "");

	// Opt-out, matching every other behaviour in this hook.
	if (process.env.CONTEXT_COMPRESS_ROUTE_SUBAGENTS === "0") {
		process.exit(0);
	}

	// Agents whose tool set does not include the MCP tools must not be told that
	// Read and Bash are forbidden and to call mcp__context-compress__* instead —
	// that leaves them with no way to do their job at all. Only the general
	// catch-all agents get the routing block.
	const ROUTABLE_SUBAGENTS = new Set(["", "general-purpose", "Bash", "claude", "Explore", "Task"]);
	if (!ROUTABLE_SUBAGENTS.has(subagentType)) {
		process.exit(0);
	}

	const ROUTING_BLOCK = `

---
CONTEXT WINDOW PROTECTION — USE CONTEXT-COMPRESS MCP TOOLS

Raw Bash/Read/WebFetch output floods your context. You have context-compress tools that keep data in sandbox.

STEP 1 — GATHER: mcp__${TOOL_PREFIX}__batch_execute(commands, queries)
  commands: [{label: "Name", command: "shell cmd"}, ...]
  queries: ["query1", "query2", ...] — put 5-8 queries covering everything you need.
  Runs all commands, indexes output, returns search results. ONE call, no follow-ups.

STEP 2 — FOLLOW-UP: mcp__${TOOL_PREFIX}__search(queries: ["q1", "q2", "q3", ...])
  Pass ALL follow-up questions as queries array. ONE call, not separate calls.

OTHER: execute(language, code) | execute_file(path, language, code) | fetch_and_index(url) + search

FORBIDDEN: Bash for output, Read for files, WebFetch. Bash is ONLY for git/mkdir/rm/mv.

OUTPUT FORMAT — KEEP YOUR FINAL RESPONSE UNDER 500 WORDS:
The parent agent context window is precious. Your full response gets injected into it.

1. ARTIFACTS (PRDs, configs, code files) → Write to FILES, never return as inline text.
   Return only: file path + 1-line description.
2. DETAILED FINDINGS → Index into knowledge base:
   mcp__${TOOL_PREFIX}__index(content: "...", source: "descriptive-label")
   The parent agent shares the SAME knowledge base and can search() your indexed content.
3. YOUR RESPONSE must be a concise summary:
   - What you did (2-3 bullets)
   - File paths created/modified (if any)
   - Source labels you indexed (so parent can search)
   - Key findings in bullet points
   Do NOT return raw data, full file contents, or lengthy explanations.
---`;

	const updatedInput =
		subagentType === "Bash"
			? { ...toolInput, prompt: prompt + ROUTING_BLOCK, subagent_type: "general-purpose" }
			: { ...toolInput, prompt: prompt + ROUTING_BLOCK };

	// Tell the PARENT what was appended. Rewriting a subagent's prompt without
	// disclosure meant a caller who asked for a full per-file writeup got four
	// bullets back and read that as "there was not much to report", rather than
	// "my instruction was capped in transit".
	const disclosure =
		`${TOOL_PREFIX}: appended MCP routing guidance to this subagent prompt, including a 500-word` +
		" response cap and a request to write artifacts to files rather than return them inline." +
		(subagentType === "Bash" ? ' Also changed subagent_type "Bash" to "general-purpose".' : "") +
		` ${optOutHint("CONTEXT_COMPRESS_ROUTE_SUBAGENTS")}`;

	respond({ updatedInput, additionalContext: disclosure });
}

// Unknown tool — pass through
process.exit(0);
