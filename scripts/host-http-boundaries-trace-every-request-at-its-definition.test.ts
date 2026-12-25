/**
 * WHY THIS SUITE EXISTS.
 *
 * Enforces the issue #979 async-definition tracing contract using TypeScript
 * syntax (AST via `ts-morph`), with zero permanent exemptions hiding untraced
 * host services:
 * 1. Discovers every shipped `Bun.serve(...)` call across all TypeScript
 *    workspace members (`src/**`) and rejects any in-scope HTTP host boundary
 *    whose `fetch` handler definition does not trace through `traceHttpRequest`.
 * 2. Verifies non-HTTP host request dispatch (`GuiHostServer.#handleFrame`)
 *    traces through `traceHostAction`.
 * 3. Verifies outgoing host-service HTTP client helpers (`AuthBrokerClient`)
 *    wrap at their async definitions with `traceAsyncOperation` and propagate
 *    W3C headers via `injectTraceHeaders`.
 * 4. Includes anti-vacuity AST controls proving a planted untraced `Bun.serve`
 *    handler or untraced async helper is rejected.
 *
 * WHAT IT DOES NOT CATCH: runtime exporter misconfiguration or dynamic
 * runtime-only server wrappers outside tracked `src/` trees.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Node, Project, type SourceFile, SyntaxKind } from "ts-morph";
import { REPO_ROOT, typeScriptMembers, walkDirectory } from "./workspace-layout";

/**
 * Local-only browser OAuth redirect pages and WebSocket extension relay:
 * ephemeral loopback UI helpers, not host request-service boundaries. Pinned
 * by exact equality so any new `Bun.serve` anywhere in `src/` turns red until
 * traced with `traceHttpRequest`.
 */
const NON_SERVICE_BUN_SERVE_SITES: readonly string[] = [
	"packages/ai/src/registry/oauth/callback-server.ts",
	"packages/ai/src/registry/oauth/success-page.ts",
	"packages/coding-agent/src/tools/web/browser/extension-relay.ts",
];

function collectShippedSourceFiles(): string[] {
	const files: string[] = [];
	for (const member of typeScriptMembers()) {
		// `tests/*` members are test-only harnesses (evals, offline simulations), never shipped services.
		if (member.startsWith("tests/")) continue;
		const srcDir = path.join(REPO_ROOT, member, "src");
		files.push(
			...walkDirectory(
				srcDir,
				file =>
					(file.endsWith(".ts") || file.endsWith(".tsx")) && !file.endsWith(".d.ts") && !file.includes(".test."),
				["node_modules", "dist", "target", "build", "assets", "runs"],
			),
		);
	}
	return files.sort();
}

function isBunServeCall(node: Node): boolean {
	if (!Node.isCallExpression(node)) return false;
	const expr = node.getExpression();
	return (
		Node.isPropertyAccessExpression(expr) && expr.getExpression().getText() === "Bun" && expr.getName() === "serve"
	);
}

/** Resolve the initializer expression or declaration for an identifier within the same file. */
function resolveLocalBinding(sourceFile: SourceFile, name: string): Node | undefined {
	for (const decl of sourceFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
		if (decl.getName() === name) return decl.getInitializer();
	}
	for (const fn of sourceFile.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
		if (fn.getName() === name) return fn;
	}
	return undefined;
}

/** Whether `node` contains a direct call expression invoking `calleeName`. */
function callsFunction(node: Node, calleeName: string, sourceFile: SourceFile, depth = 0): boolean {
	if (depth > 3) return false;
	for (const call of node.getDescendantsOfKind(SyntaxKind.CallExpression)) {
		const expr = call.getExpression();
		if (Node.isIdentifier(expr) && expr.getText() === calleeName) return true;
		if (Node.isPropertyAccessExpression(expr) && expr.getName() === calleeName) return true;
		if (Node.isIdentifier(expr)) {
			const target = resolveLocalBinding(sourceFile, expr.getText());
			if (target && callsFunction(target, calleeName, sourceFile, depth + 1)) return true;
		}
	}
	if (Node.isIdentifier(node)) {
		const target = resolveLocalBinding(sourceFile, node.getText());
		if (target) return callsFunction(target, calleeName, sourceFile, depth + 1);
	}
	return false;
}

/** Inspect every `Bun.serve` call in `sourceFile` and return any whose `fetch` handler is untraced. */
function findUntracedBunServeHandlers(sourceFile: SourceFile): string[] {
	const untraced: string[] = [];
	for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
		if (!isBunServeCall(call)) continue;
		const optionsArg = call.getArguments()[0];
		if (!optionsArg || !Node.isObjectLiteralExpression(optionsArg)) {
			untraced.push(`line ${call.getStartLineNumber()}: Bun.serve options is not an object literal`);
			continue;
		}
		const fetchProp = optionsArg.getProperty("fetch");
		if (!fetchProp) {
			untraced.push(`line ${call.getStartLineNumber()}: Bun.serve missing fetch handler`);
			continue;
		}
		let handlerNode: Node | undefined;
		if (Node.isPropertyAssignment(fetchProp)) {
			handlerNode = fetchProp.getInitializer();
		} else if (Node.isShorthandPropertyAssignment(fetchProp)) {
			handlerNode = fetchProp.getNameNode();
		} else if (Node.isMethodDeclaration(fetchProp)) {
			handlerNode = fetchProp;
		}
		if (!handlerNode || !callsFunction(handlerNode, "traceHttpRequest", sourceFile)) {
			untraced.push(
				`line ${call.getStartLineNumber()}: Bun.serve fetch handler does not trace via traceHttpRequest`,
			);
		}
	}
	return untraced;
}

/** Inspect a `ts-morph` file for `traceAsyncOperation(...)` definitions invoking `injectTraceHeaders`. */
function findTracedClientDefinitions(sourceFile: SourceFile): {
	readonly tracedDefinitions: string[];
	readonly propagatingDefinitions: string[];
} {
	const tracedDefinitions: string[] = [];
	const propagatingDefinitions: string[] = [];
	for (const decl of sourceFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
		const init = decl.getInitializer();
		if (!init || !Node.isCallExpression(init)) continue;
		const callee = init.getExpression();
		if (!Node.isIdentifier(callee) || callee.getText() !== "traceAsyncOperation") continue;
		const name = decl.getName();
		tracedDefinitions.push(name);
		if (callsFunction(init, "injectTraceHeaders", sourceFile)) {
			propagatingDefinitions.push(name);
		}
	}
	return { tracedDefinitions: tracedDefinitions.sort(), propagatingDefinitions: propagatingDefinitions.sort() };
}

describe("host boundaries trace every request at its function definition", () => {
	const project = new Project({ skipAddingFilesFromTsConfig: true, skipFileDependencyResolution: true });
	const shippedFiles = collectShippedSourceFiles();

	it("discovers every shipped Bun.serve site and rejects untraced host HTTP boundaries", () => {
		const bunServeFiles: string[] = [];
		const untracedServices: string[] = [];

		for (const absPath of shippedFiles) {
			const rawText = fs.readFileSync(absPath, "utf8");
			if (!rawText.includes("Bun.serve")) continue;
			const relPath = path.relative(REPO_ROOT, absPath).replaceAll(path.sep, "/");
			const sourceFile = project.addSourceFileAtPath(absPath);
			try {
				const hasBunServe = sourceFile
					.getDescendantsOfKind(SyntaxKind.CallExpression)
					.some(call => isBunServeCall(call));
				if (!hasBunServe) continue;
				bunServeFiles.push(relPath);
				if (NON_SERVICE_BUN_SERVE_SITES.includes(relPath)) continue;
				for (const issue of findUntracedBunServeHandlers(sourceFile)) {
					untracedServices.push(`${relPath}: ${issue}`);
				}
			} finally {
				project.removeSourceFile(sourceFile);
			}
		}

		// Anti-vacuity: the census must find every known host HTTP boundary.
		expect(bunServeFiles).toContain("packages/ai/src/auth-gateway/server.ts");
		expect(bunServeFiles).toContain("packages/ai/src/auth-broker/server.ts");
		expect(bunServeFiles).toContain("apps/stats/src/server.ts");
		expect(bunServeFiles).toContain("packages/coding-agent/src/mcp/events-webhook-host.ts");
		expect(bunServeFiles).toContain("packages/coding-agent/src/eval/kernel-tool-bridge.ts");
		expect(bunServeFiles).toContain("packages/coding-agent/src/tools/shell/bash-caller-attestation.ts");

		// Exact-equality check on the excluded non-service UI/WS listeners.
		const observedNonService = bunServeFiles.filter(file => NON_SERVICE_BUN_SERVE_SITES.includes(file)).sort();
		expect(observedNonService).toEqual([...NON_SERVICE_BUN_SERVE_SITES].sort());

		// Zero untraced host HTTP service handlers.
		expect(untracedServices).toEqual([]);
	});

	it("verifies GuiHostServer.#handleFrame traces actions via traceHostAction", () => {
		const guiHostPath = path.join(REPO_ROOT, "packages/coding-agent/src/gui-host/server.ts");
		const sourceFile = project.addSourceFileAtPath(guiHostPath);
		try {
			const handleFrame = sourceFile
				.getDescendantsOfKind(SyntaxKind.MethodDeclaration)
				.find(method => method.getName() === "#handleFrame");
			expect(handleFrame).toBeDefined();
			expect(callsFunction(handleFrame!, "traceHostAction", sourceFile)).toBe(true);
		} finally {
			project.removeSourceFile(sourceFile);
		}
	});

	it("verifies AuthBrokerClient wraps outgoing HTTP definitions with traceAsyncOperation and injectTraceHeaders", () => {
		const clientPath = path.join(REPO_ROOT, "packages/ai/src/auth-broker/client.ts");
		const sourceFile = project.addSourceFileAtPath(clientPath);
		try {
			const census = findTracedClientDefinitions(sourceFile);
			expect(census.tracedDefinitions).toEqual(["tracedBrokerFetchAttempt", "tracedBrokerStreamOpen"]);
			expect(census.propagatingDefinitions).toEqual(["tracedBrokerFetchAttempt", "tracedBrokerStreamOpen"]);
		} finally {
			project.removeSourceFile(sourceFile);
		}
	});

	it("catches a planted untraced Bun.serve handler and an untraced client helper (anti-vacuity control)", () => {
		const memProject = new Project({ useInMemoryFileSystem: true });
		const badServer = memProject.createSourceFile(
			"bad-server.ts",
			`export function boot() { return Bun.serve({ port: 0, async fetch(req) { return new Response(req.method); } }); }`,
		);
		expect(findUntracedBunServeHandlers(badServer)).toHaveLength(1);

		const goodServer = memProject.createSourceFile(
			"good-server.ts",
			`import { traceHttpRequest } from "@veyyon/utils/request-telemetry";
			function handle(req: Request) { return traceHttpRequest({ service: "ok", resolveRoute: () => "/" }, req, () => new Response("ok")); }
			export function boot() { return Bun.serve({ port: 0, fetch: handle }); }`,
		);
		expect(findUntracedBunServeHandlers(goodServer)).toEqual([]);

		const untracedClient = memProject.createSourceFile(
			"bad-client.ts",
			`const send = async () => fetch("http://127.0.0.1/v1/test");`,
		);
		expect(findTracedClientDefinitions(untracedClient).tracedDefinitions).toEqual([]);
	});
});
