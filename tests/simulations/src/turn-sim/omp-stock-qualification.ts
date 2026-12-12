import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

export const OMP_QUALIFICATION_PROVIDER = "omp-fixture-local";
export const OMP_QUALIFICATION_MODEL = "qualification-model";
const SELECTOR = `${OMP_QUALIFICATION_PROVIDER}/${OMP_QUALIFICATION_MODEL}`;
const PROFILE = "omp-qualification";
const FIXTURE_IDENTITY = "synthetic-loopback";
const VERSION = "19.4.11";

export interface OmpQualificationProfile {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly identities: readonly string[];
	readonly retry: { readonly modelFallback?: boolean };
}

interface Turn {
	readonly messages: readonly unknown[];
	readonly tools?: readonly { type: "function"; function: { name: string } }[];
}

export type OmpFixture = (
	body: { model: string; messages: unknown[]; tools?: unknown[]; stream?: boolean },
	request: Request,
) => { status?: 200 | 401; body: object } | { chunks: readonly object[] };

function isFixtureRequest(value: unknown): value is Parameters<OmpFixture>[0] {
	return (
		typeof value === "object" &&
		value !== null &&
		"model" in value &&
		typeof value.model === "string" &&
		"messages" in value &&
		Array.isArray(value.messages) &&
		(!("tools" in value) || Array.isArray(value.tools)) &&
		(!("stream" in value) || typeof value.stream === "boolean")
	);
}

interface Reply {
	model: string;
	usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
	choices: [
		{
			finish_reason: "tool_calls" | "stop";
			message: {
				content: string | null;
				tool_calls?: { id: string; function: { name: string; arguments: string } }[];
			};
		},
	];
}

/** Test-only: one stateless Chat Completions exchange with a disposable omp profile. */
export async function qualifyOmpTurn(
	command: readonly string[],
	profile: OmpQualificationProfile,
	turn: Turn,
	respond: OmpFixture,
): Promise<Reply> {
	if (profile.env.PI_CONFIG_DIR !== PROFILE)
		throw new Error("An explicit PI_CONFIG_DIR for qualification is required");
	if (Object.keys(profile.env).some(key => key !== "PI_CONFIG_DIR")) {
		throw new Error("omp qualification rejects inherited environment overrides");
	}
	if (profile.identities.length !== 1 || profile.identities[0] !== FIXTURE_IDENTITY) {
		throw new Error("omp qualification requires exactly one synthetic identity");
	}
	if (profile.retry.modelFallback !== false) throw new Error("omp qualification modelFallback must be false");
	if (!command[0] || !isAbsolute(command[0])) throw new Error("An absolute omp executable is required");

	const home = await mkdtemp(join(tmpdir(), "veyyon-omp-qualification-"));
	let fixture: Bun.Server<undefined> | undefined;
	try {
		fixture = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
					return new Response(null, { status: 404 });
				}
				const body = await request.json();
				if (!isFixtureRequest(body)) return new Response(null, { status: 400 });
				const reply = respond(body, request);
				// Only generated JSON or SSE, with no redirects or custom headers.
				if ("chunks" in reply) {
					const data = reply.chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
					return new Response(`${data}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
				}
				return Response.json(reply.body, { status: reply.status === 401 ? 401 : 200 });
			},
		});
		const config = join(home, PROFILE, "agent");
		await mkdir(config, { recursive: true });
		await Promise.all([
			writeFile(join(config, "config.yml"), "retry:\n  modelFallback: false\n"),
			writeFile(
				join(config, "models.yml"),
				JSON.stringify({
					providers: {
						[OMP_QUALIFICATION_PROVIDER]: {
							baseUrl: `http://127.0.0.1:${fixture.port}/v1`,
							api: "openai-completions",
							apiKey: "omp-qualification-fixture",
							models: [{ id: OMP_QUALIFICATION_MODEL }],
						},
					},
				}),
			),
		]);
		// Do not pass through the caller's environment, config paths, or auth store.
		const env = {
			...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
			HOME: home,
			USERPROFILE: home,
			APPDATA: home,
			LOCALAPPDATA: home,
			XDG_CONFIG_HOME: home,
			XDG_DATA_HOME: home,
			XDG_CACHE_HOME: home,
			TEMP: home,
			TMP: home,
			TMPDIR: home,
			PI_CONFIG_DIR: PROFILE,
		};
		const processHandle = Bun.spawn([...command, "auth-gateway", "stdio"], {
			cwd: home,
			env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
		});
		processHandle.stdin.write(
			`${JSON.stringify({
				id: 1,
				path: "/v1/chat/completions",
				body: { model: SELECTOR, stream: false, messages: turn.messages, tools: turn.tools },
			})}\n`,
		);
		await processHandle.stdin.end();
		const [exit, output, errorOutput] = await Promise.all([
			processHandle.exited,
			processHandle.stdout.text(),
			processHandle.stderr.text(),
		]);
		if (exit !== 0) {
			throw new Error(
				`omp gateway did not exit cleanly (exit ${exit}; stdout=${output.length}; stderr=${errorOutput.length})`,
			);
		}
		const lines = output.trimEnd().split("\n");
		if (lines.length !== 2) throw new Error("Expected a ready frame and one omp reply");
		const [hello, result] = lines.map(line => JSON.parse(line));
		if (hello?.ready !== true || hello.version !== VERSION || result?.id !== 1) {
			throw new Error("Unexpected omp version, handshake or reply ID");
		}
		if (result.status !== 200) {
			throw new Error(
				`omp gateway returned ${Number.isInteger(result.status) ? result.status : "an invalid status"}`,
			);
		}
		const reply: Reply | undefined = result.body;
		if (reply?.model !== OMP_QUALIFICATION_MODEL && reply?.model !== SELECTOR) {
			throw new Error("omp gateway returned an unpinned model");
		}
		if (reply.choices?.length !== 1 || !reply.choices[0]?.message || !reply.usage) {
			throw new Error("Expected one omp choice with usage");
		}
		for (const call of reply.choices[0].message.tool_calls ?? []) {
			if (!turn.tools?.some(tool => tool.function.name === call.function?.name)) {
				throw new Error("omp proposed a tool not declared by the host");
			}
		}
		return reply;
	} finally {
		await fixture?.stop(true);
		await rm(home, { recursive: true, force: true });
	}
}
