/**
 * WHY: `an-orphaned-topic-claim-is-rolled-back-and-the-lane-replenished.test.ts` previously called
 * an unawaited top-level `runTests()` without importing `bun:test`, causing `bun test` to exit
 * immediately with `Ran 0 tests` and hiding a production double-counting regression where running
 * workers already represented in `currentRoster` were counted a second time in
 * `replenishmentReservations`.
 *
 * This suite runs every contract test under `bun:test` (`describe`/`it`) and defends:
 * - Strict authorization, topic reconciliation, memory admission, and cross-process FileLock.
 * - Multi-worker reservation/roster deduplication (`targetCount >= 2`) across `recordNativeDispatch`,
 *   `onWorkerStart`, relative vs absolute ledger paths, unrepresented reservations, unrelated running
 *   workers, concurrent replenishment leases, and orphaned claim recovery.
 * - What this suite does not cover: live LLM execution or multi-process OS crashes outside the
 *   Python bridge tests (skipped only when no runnable Python interpreter is available in the host
 *   environment).
 */

import { describe, it } from "bun:test";
import * as assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import * as topicReplenishmentModule from "../../src/task/topic-replenishment";
import {
	checkMemoryAdmission,
	claimNextAuthorizedTicket,
	completeClaimedTicket,
	FileLock,
	isValidAuthorization,
	type LedgerFileShape,
	type NativeActorSnapshot,
	reconcileRunningTopics,
	recordNativeDispatch,
	recoverOrphanedClaims,
	resolvePythonExecutable,
	rollbackClaimedTicket,
	type SubagentCompleteEvent,
	setSystemMemoryProviderForTesting,
	TopicReplenishmentEngine,
} from "../../src/task/topic-replenishment";

const gitCmd = process.platform === "win32" ? "git.exe" : "git";
let scratchHead = "0".repeat(40);
try {
	scratchHead = execFileSync(gitCmd, ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch {}

const validAuthorization = {
	status: "authorized",
	timestamp: "2026-09-06T10:00:00Z",
	scope: "staging",
	authorized_by: "operator",
} as const;

function prepareScratchLedger(ledger: LedgerFileShape): void {
	for (const request of Object.values(ledger.requests)) {
		request.head ??= scratchHead;
		request.repo_root ??= process.cwd();
	}
}

/**
 * Resolve the interpreter through the production resolver, then prove it runs.
 * Nothing is written to `process.env`: the resolver finds `python3` on hosts that
 * ship no bare `python`, so the suite no longer has to plant an override for the
 * code under test and leave it behind for every suite that follows.
 */
function detectPython(): string | null {
	let resolved: string;
	try {
		resolved = resolvePythonExecutable();
	} catch {
		return null;
	}
	try {
		const probe = spawnSync(resolved, ["--version"], { stdio: "ignore" });
		return probe.status === 0 ? resolved : null;
	} catch {
		return null;
	}
}

const detectedPython = detectPython();
const bridgeScriptPath = path.resolve(import.meta.dirname, "../../src/task/native-ledger-bridge.py");

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
	const testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
	try {
		return await run(testDir);
	} finally {
		await fs.promises.rm(testDir, { recursive: true, force: true }).catch(() => {});
	}
}

async function withIsolatedWorkflowsDir<T>(testDir: string, run: () => Promise<T>): Promise<T> {
	const previousWorkflowsDir = process.env.VEYYON_WORKFLOWS_DIR;
	process.env.VEYYON_WORKFLOWS_DIR = path.join(testDir, "no-worker-backend");
	try {
		return await run();
	} finally {
		if (previousWorkflowsDir === undefined) delete process.env.VEYYON_WORKFLOWS_DIR;
		else process.env.VEYYON_WORKFLOWS_DIR = previousWorkflowsDir;
	}
}

describe("native topic replenishment contracts", () => {
	it("rejects non-records and incomplete authorization payloads", () => {
		assert.equal(isValidAuthorization(validAuthorization), true);
		assert.equal(
			isValidAuthorization({ ...validAuthorization, status: "denied" }),
			false,
			"A denied status must win even when every other field looks valid",
		);
		assert.equal(isValidAuthorization({ timestamp: validAuthorization.timestamp }), false);
		assert.equal(isValidAuthorization({ ...validAuthorization, timestamp: "not-a-date" }), false);
		assert.equal(isValidAuthorization("2026-09-06T10:00:00Z operator"), false);
		// Behavioral contract verification for isRecord guard: reject non-records by behavior
		assert.equal(isValidAuthorization(null), false, "null is not a record and must be rejected");
		assert.equal(isValidAuthorization(undefined), false, "undefined is not a record and must be rejected");
		assert.equal(isValidAuthorization([]), false, "array is not a record and must be rejected");
		assert.equal(isValidAuthorization([validAuthorization]), false, "array of records must be rejected");
		assert.equal(isValidAuthorization(42), false, "number primitive must be rejected");
		assert.equal(isValidAuthorization(true), false, "boolean primitive must be rejected");
		assert.equal(isValidAuthorization(false), false, "boolean primitive must be rejected");
		assert.equal(isValidAuthorization(Symbol("auth")), false, "symbol primitive must be rejected");
		assert.equal(
			isValidAuthorization(() => {}),
			false,
			"function must be rejected",
		);
		assert.equal(isValidAuthorization({}), false, "empty record lacks required fields and must be rejected");
	});

	it("reconcileRunningTopics strictly counts active running workers and rejects idle/parked/fake actors", () => {
		const roster: NativeActorSnapshot[] = [
			{ id: "main:orchestrator", status: "running", role: "main" }, // Main orchestrator - excluded
			{ id: "TopicGuiDelivery", status: "parked", role: "sub", topic: "Desktop GUI" }, // Parked - excluded
			{ id: "TopicWorkflowGates", status: "idle", role: "sub", topic: "Workflow" }, // Idle - excluded
			{ id: "TopicMotionRecovery", status: "parked", role: "sub", topic: "Motion" }, // Parked - excluded
			{ id: "TopicDecisionsArchive", status: "parked", role: "sub", topic: "Workflow" }, // Parked - excluded
			{ id: "TopicInventoryCoverage", status: "parked", role: "sub", topic: "Workflow" }, // Parked - excluded
			{ id: "TopicDedicatedIssues", status: "parked", role: "sub", topic: "Workflow" }, // Parked - excluded
			{ id: "fake-worker-probe", status: "running", role: "sub" }, // Fake worker id - rejected
			{ id: "simulated-daemon", status: "simulated_active", role: "sub" }, // Simulated active - rejected
			{ id: "worker-gui-active", status: "running", role: "sub", task: "Fix DirectX GUI primitives" }, // Running -> Desktop GUI
			{ id: "worker-motion-active", status: "running", role: "sub", task: "Spring motion curves" }, // Running -> Motion
			{ id: "worker-workflow-active", status: "running", role: "sub", task: "Workflow gate runner" }, // Running -> Workflow
			{ id: "worker-agent-active", status: "running", role: "sub", task: "Agent system change" }, // Running -> Agent system change
		];

		const res = reconcileRunningTopics(roster, { minFloor: 4, targetCount: 6 });

		assert.equal(res.activeUsefulCount, 4, "Must recognize exactly 4 useful running workers");
		assert.equal(res.idleWorkers.length, 1, "Must recognize 1 idle worker");
		assert.equal(res.parkedWorkers.length, 5, "Must recognize 5 parked workers");
		assert.equal(res.fakeWorkersRejected.length, 2, "Must reject 2 fake/simulated workers");
		assert.equal(res.floorDeficit, 0, "Worker floor of 4 is satisfied");
		assert.equal(res.targetDeficit, 2, "Target deficit from 6 should be 2");

		// Verify topic classification
		assert.ok(res.coveredTopics.includes("Desktop GUI"), "Desktop GUI must be covered");
		assert.ok(res.coveredTopics.includes("Motion"), "Motion must be covered");
		assert.ok(res.coveredTopics.includes("Workflow"), "Workflow must be covered");
		assert.ok(res.coveredTopics.includes("Agent system change"), "Agent system change must be covered");
		assert.ok(!res.coveredTopics.includes("UX/design"), "UX/design should be uncovered");
		assert.ok(res.uncoveredTopics.includes("UX/design"), "UX/design must be in uncoveredTopics");
	});

	it("reconcileRunningTopics computes floor and target deficits below minimum", () => {
		const roster: NativeActorSnapshot[] = [
			{ id: "TopicGuiDelivery", status: "parked", role: "sub" },
			{ id: "TopicWorkflowGates", status: "idle", role: "sub" },
			{ id: "worker-1", status: "running", role: "sub", task: "Desktop GUI" },
			{ id: "worker-2", status: "running", role: "sub", task: "Workflow" },
		];

		const res = reconcileRunningTopics(roster, { minFloor: 7, targetCount: 10 });
		assert.equal(res.activeUsefulCount, 2, "Only 2 running workers");
		assert.equal(res.floorDeficit, 5, "Floor deficit must be 5 (7 - 2)");
		assert.equal(res.targetDeficit, 8, "Target deficit must be 8 (10 - 2)");
	});

	it("checkMemoryAdmission enforces thresholds, cleanup retries, and test provider overrides", async () => {
		const liveCheck = await checkMemoryAdmission();
		assert.ok(liveCheck.totalMb > 0, "Must report total memory");
		assert.ok(liveCheck.freeMb > 0, "Must report free memory");

		// Healthy admission with injected RAM reading (50% used)
		const healthyCheck = await checkMemoryAdmission({
			memoryProvider: () => ({ total: 16384 * 1024 * 1024, free: 8192 * 1024 * 1024 }),
		});
		assert.equal(healthyCheck.admitted, true, "Must admit when RAM used is below ceiling");
		assert.equal(healthyCheck.usedPct, 50.0);
		assert.equal(healthyCheck.totalMb, 16384);
		assert.equal(healthyCheck.freeMb, 8192);

		// Enforce ceiling when maxPct is provided with deterministic injected RAM reading (96.09% used)
		const blockedCheck = await checkMemoryAdmission({
			maxPct: 95.0,
			memoryProvider: () => ({ total: 16384 * 1024 * 1024, free: 640 * 1024 * 1024 }),
		});
		assert.equal(blockedCheck.admitted, false, "Must reject when RAM used exceeds threshold");
		assert.equal(blockedCheck.capacityException, true, "Must flag capacity exception");
		assert.ok(blockedCheck.reason?.includes("No new workers permitted"), "Must state explicit refusal reason");

		// Custom threshold override enforced deterministically
		const customBlockedCheck = await checkMemoryAdmission({
			maxPct: 10.0,
			memoryProvider: () => ({ total: 16384 * 1024 * 1024, free: 14415 * 1024 * 1024 }), // 12.02% used > 10%
		});
		assert.equal(customBlockedCheck.admitted, false, "Must reject when RAM used exceeds custom threshold");
		assert.equal(customBlockedCheck.capacityException, true);

		// Test cleanup callback invocation with explicit cleanup threshold
		let cleanedUpCalled = false;
		let currentMem = { total: 16384 * 1024 * 1024, free: 1600 * 1024 * 1024 }; // 90.23% used (>= 85% cleanup, < 95% ceiling)
		const cleanCheck = await checkMemoryAdmission({
			maxPct: 95.0,
			cleanupPct: 85.0,
			memoryProvider: () => currentMem,
			onCleanup: () => {
				cleanedUpCalled = true;
				currentMem = { total: 16384 * 1024 * 1024, free: 8192 * 1024 * 1024 }; // drops to 50%
			},
		});
		assert.equal(cleanedUpCalled, true, "Must invoke cleanup callback when above cleanup threshold");
		assert.equal(cleanCheck.cleanedUp, true, "Must flag cleanedUp = true");
		assert.equal(cleanCheck.admitted, true, "Must admit after cleanup frees memory below ceiling");

		// Test post-cleanup still exceeding ceiling (starts in cleanup window 90%, exceeds ceiling 96% after)
		let cleanFailedCalled = false;
		let spikingMem = { total: 16384 * 1024 * 1024, free: 1600 * 1024 * 1024 }; // 90.23% used
		const stillBlockedCheck = await checkMemoryAdmission({
			maxPct: 95.0,
			cleanupPct: 85.0,
			memoryProvider: () => spikingMem,
			onCleanup: () => {
				cleanFailedCalled = true;
				spikingMem = { total: 16384 * 1024 * 1024, free: 640 * 1024 * 1024 }; // 96.09% used (>= 95% ceiling)
			},
		});
		assert.equal(cleanFailedCalled, true, "Must invoke cleanup callback when above cleanup threshold");
		assert.equal(stillBlockedCheck.admitted, false, "Must reject when memory remains above ceiling after cleanup");
		assert.equal(stillBlockedCheck.capacityException, true, "Must flag capacity exception");
		assert.ok(stillBlockedCheck.reason?.includes("even after cleanup"), "Must state failure after cleanup");

		// Test module-level stub of measurement function
		setSystemMemoryProviderForTesting(() => ({ total: 16384 * 1024 * 1024, free: 640 * 1024 * 1024 }));
		try {
			const stubbedCheck = await checkMemoryAdmission({ maxPct: 95.0 });
			assert.equal(stubbedCheck.admitted, false, "Must reject via stubbed measurement function");
		} finally {
			setSystemMemoryProviderForTesting(null);
		}
	});

	it.skipIf(!detectedPython)(
		"FileLock enforces bidirectional two-process mutual exclusion against Python ledger locking",
		async () => {
			await withTempDir("test-lock-", async testDir => {
				const targetFile = path.join(testDir, "test.json");
				const lockFile = `${targetFile}.lock`;
				const python = detectedPython!;

				// 1. Start a separate Python process (Process 1) holding the OS lock
				const p1 = spawn(
					python,
					[bridgeScriptPath, "hold-lock", "--lock-path", lockFile, "--duration", "10", "--ready-signal", "LOCKED"],
					{ stdio: ["ignore", "pipe", "pipe"] },
				);
				const lockTs = new FileLock(targetFile);

				try {
					// Wait for P1 to acquire the lock
					const { promise: p1Acquired, resolve: p1Resolve, reject: p1Reject } = Promise.withResolvers<void>();
					p1.stdout?.on("data", (chunk: Buffer) => {
						if (chunk.toString().includes("LOCKED")) p1Resolve();
					});
					p1.on("error", p1Reject);
					p1.on("close", code => {
						p1Reject(new Error(`P1 exited prematurely with code ${code}`));
					});
					await p1Acquired;

					// 2. While Python holds the lock, TypeScript attempt to acquire must fail/timeout
					let tsAcquisitionBlocked = false;
					try {
						await lockTs.acquire(400); // short timeout
					} catch {
						tsAcquisitionBlocked = true;
					}
					assert.equal(tsAcquisitionBlocked, true, "TypeScript must be blocked while Python holds lock");

					// 3. Release Python process 1
					p1.kill();
					await once(p1, "close");

					// 4. TypeScript acquires the lock
					await lockTs.acquire(5000);

					// 5. While TypeScript holds the lock, a concurrent Python child process must be blocked
					const p2 = spawn(
						python,
						[bridgeScriptPath, "hold-lock", "--lock-path", lockFile, "--duration", "0.1", "--timeout", "0.4"],
						{ stdio: ["ignore", "ignore", "pipe"] },
					);
					const [p2ExitCode] = (await once(p2, "close")) as [number];
					assert.notEqual(p2ExitCode, 0, "Concurrent Python process must fail to acquire while TS holds lock");

					// 6. Release lock from TypeScript
					await lockTs.release();

					// 7. After release, a new Python process acquires immediately
					const p3 = spawn(
						python,
						[bridgeScriptPath, "hold-lock", "--lock-path", lockFile, "--duration", "0.1", "--timeout", "2.0"],
						{ stdio: ["ignore", "ignore", "pipe"] },
					);
					const [p3ExitCode] = (await once(p3, "close")) as [number];
					assert.equal(p3ExitCode, 0, "Python process acquires lock successfully after TS release");
				} finally {
					await lockTs.release().catch(() => {});
					if (p1.exitCode === null && p1.signalCode === null) {
						p1.kill();
						await once(p1, "close").catch(() => {});
					}
				}
			});
		},
		20_000,
	);

	it.skipIf(!detectedPython)(
		"claimNextAuthorizedTicket enforces fail-closed authorization, forbidden targets, and uncovered topic priority",
		async () => {
			await withTempDir("test-ledger-", async testDir => {
				const ledgerPath = path.join(testDir, "ledger.json");

				const mockLedger: LedgerFileShape = {
					version: 2,
					role: "orchestrator",
					created_at: new Date().toISOString(),
					updated_at: new Date().toISOString(),
					requests: {
						"req-unauthorized": {
							prompt: "Do work without operator authorization",
							state: "pending",
						},
						"req-auth-string-false": {
							prompt: "Do work with negative string authorization",
							authorization: "false",
							state: "pending",
						},
						"req-auth-string-unauth": {
							prompt: "Do work with unapproved string authorization",
							authorization: "unauthorized",
							state: "pending",
						},
						"req-forbidden-prod": {
							prompt: "Deploy directly to target: production and branch main",
							target: "production",
							forbidden_targets: ["production"],
							authorization: validAuthorization,
							state: "pending",
						},
						"req-forbidden-project": {
							prompt: "Harmless prompt text but forbidden project target",
							environment: "production",
							forbidden_environments: ["production"],
							authorization: validAuthorization,
							state: "pending",
						},
						"req-forbidden-target": {
							prompt: "Harmless prompt text but forbidden target field",
							target: "production",
							forbidden_targets: ["production"],
							authorization: validAuthorization,
							state: "pending",
						},
						"req-cancelled-task": {
							prompt: "Explicitly cancelled maintenance task",
							authorization: validAuthorization,
							state: "cancelled",
						},
						"req-blocked-task": {
							prompt: "Perform staging migration",
							authorization: validAuthorization,
							state: "blocked",
							blocker: "Missing database credentials",
						},
						"req-dep-blocked": {
							prompt: "Run scenario QA on staging",
							authorization: validAuthorization,
							dependencies: ["req-blocked-task"],
							state: "pending",
						},
						"req-awaiting-merge": {
							prompt: "Merge workflow PR to staging",
							authorization: validAuthorization,
							state: "awaiting authorization",
						},
						"req-empty-auth": {
							prompt: "Task with empty auth object",
							authorization: {},
							state: "pending",
						},
						"req-decision-blocked": {
							prompt: "Task awaiting human operator decision",
							authorization: validAuthorization,
							decision_blockers: ["staging-ci-access-403"],
							state: "pending",
						},
						"req-workflow-staging": {
							prompt: "Update workflow engine in staging branch",
							repo: "test-org/workflow-core",
							target: "staging",
							environment: "staging",
							topic: "Workflow",
							authorization: validAuthorization,
							state: "pending",
							criteria: ["Engine updated"],
						},
						"req-prompt-mentioning-main": {
							prompt: "Notify Main orchestrator regarding completed verification and fix main menu layout",
							authorization: validAuthorization,
							state: "pending",
							criteria: ["Menu layout fixed"],
						},
						"req-eligible-gui": {
							prompt: "Fix desktop GUI slider rendering and theme tokens",
							authorization: validAuthorization,
							state: "pending",
							criteria: ["Slider renders without clipping", "Theme tokens updated"],
						},
						"req-eligible-motion": {
							prompt: "Tune motion curve spring parameters for drawer animation",
							topic: "Motion",
							authorization: validAuthorization,
							state: "pending",
							criteria: ["Drawer springs smoothly"],
						},
					},
				};

				prepareScratchLedger(mockLedger);
				await fs.promises.writeFile(ledgerPath, JSON.stringify(mockLedger, null, 2), "utf-8");

				// Claim 1: Should pick an eligible ticket and skip unauthorized, prod, cancelled, blocked, and awaiting-auth
				const claim1 = await claimNextAuthorizedTicket(ledgerPath, {
					coveredTopics: ["Desktop GUI"],
					workerId: "native-worker-motion-1",
				});

				assert.equal(claim1.claimed, true, "Must claim an eligible ticket");
				assert.ok(claim1.ticket, "Ticket must be defined");
				assert.equal(
					claim1.ticket.id,
					"req-eligible-motion",
					"Must prioritize uncovered topic Motion over already-covered GUI",
				);
				assert.equal(claim1.ticket.owner, "", "An absent accountable owner stays absent");
				assert.equal(claim1.ticket.state, "implementation", "Must advance state from pending to implementation");

				// Verify decision blockers and explicit blockers were tracked (Finding 5)
				assert.ok(claim1.blockedTopics && claim1.blockedTopics.length >= 3, "Must track blocked topics");
				const decBlocked = claim1.blockedTopics.find(b => b.ticketId === "req-decision-blocked");
				assert.ok(decBlocked, "Must track req-decision-blocked as blocked");
				assert.ok(decBlocked.reason.includes("Awaiting human decision on: staging-ci-access-403"));

				// Verify req-empty-auth was never claimed (Finding 5)
				assert.notEqual(claim1.ticket.id, "req-empty-auth");

				// Verify ledger was updated atomically on disk and history audit was appended (Finding 5)
				const rawUpdated = await fs.promises.readFile(ledgerPath, "utf-8");
				const updatedLedger = JSON.parse(rawUpdated) as LedgerFileShape;
				assert.equal(updatedLedger.requests["req-eligible-motion"].state, "implementation");
				assert.equal(
					updatedLedger.requests["req-eligible-motion"].native_claim?.worker_id,
					"native-worker-motion-1",
				);
				assert.ok(Array.isArray(updatedLedger.requests["req-eligible-motion"].history), "History must be array");
				assert.equal(updatedLedger.requests["req-eligible-motion"].history?.length, 1);
				assert.equal(updatedLedger.requests["req-eligible-motion"].history?.[0].actor, "TopicReplenishmentEngine");
				assert.equal(updatedLedger.requests["req-eligible-motion"].history?.[0].to_state, "implementation");

				// Claim 2: Now claim the remaining eligible GUI ticket
				const claim2 = await claimNextAuthorizedTicket(ledgerPath, {
					coveredTopics: ["Motion"],
					workerId: "native-worker-gui-1",
				});
				assert.equal(claim2.claimed, true, "Must claim req-eligible-gui");
				assert.equal(claim2.ticket?.id, "req-eligible-gui");

				// Claim 3: Claim ticket with word 'main' in prompt (proves prompt words do not falsely block)
				const claim3 = await claimNextAuthorizedTicket(ledgerPath, {
					coveredTopics: ["Motion", "Desktop GUI"],
					workerId: "native-worker-menu-1",
				});
				assert.equal(claim3.claimed, true, "Prompt with word 'Main' must not be falsely blocked");
				assert.equal(claim3.ticket?.id, "req-prompt-mentioning-main");

				// Claim 4: Claim workflow staging ticket (proves target: staging is allowed)
				const claim4 = await claimNextAuthorizedTicket(ledgerPath, {
					coveredTopics: ["Motion", "Desktop GUI"],
					workerId: "native-worker-workflow-1",
				});
				assert.equal(claim4.claimed, true, "Must claim workflow staging ticket");
				assert.equal(claim4.ticket?.id, "req-workflow-staging");

				const claim5 = await claimNextAuthorizedTicket(ledgerPath);
				assert.equal(claim5.claimed, false, "Must not claim any unauthorized or blocked ticket");
				assert.ok(claim5.reason?.includes("No eligible authorized tickets"), "Must report reason");
			});
		},
		20_000,
	);

	it.skipIf(!detectedPython)(
		"TopicReplenishmentEngine replenishes on worker completion without double-counting running siblings and recovers failed spawns",
		async () => {
			await withTempDir("test-engine-", async testDir => {
				const ledgerPath = path.join(testDir, "ledger.json");

				const testLedger: LedgerFileShape = {
					version: 2,
					created_at: new Date().toISOString(),
					requests: {
						"req-1": {
							prompt: "UX design token update",
							state: "pending",
							authorization: validAuthorization,
						},
						"req-2": {
							prompt: "Workflow notification formatting",
							state: "pending",
							authorization: validAuthorization,
						},
						"req-3": {
							prompt: "Staging database query optimization",
							state: "pending",
							authorization: validAuthorization,
						},
					},
				};
				prepareScratchLedger(testLedger);
				await fs.promises.writeFile(ledgerPath, JSON.stringify(testLedger, null, 2), "utf-8");

				const engine = new TopicReplenishmentEngine({
					ledgerPath,
					minFloor: 3,
					targetCount: 3,
					maxRamPct: 100,
				});

				// Finding 2: Missing native executor must fail before claiming or incrementing counts
				const engineNoExec = new TopicReplenishmentEngine({ ledgerPath });
				let threwNoExec = false;
				try {
					await engineNoExec.replenish([]);
				} catch (err: unknown) {
					threwNoExec = true;
					assert.ok(String(err).includes("native task executor is required"));
				}
				assert.equal(threwNoExec, true, "Must throw immediately if no native executor is provided");

				// Empty roster -> replenish should claim all 3 eligible tickets
				const dispatched: string[] = [];
				const claimedTickets = new Map<string, { runId: string; agentId: string }>();
				const outcome = await engine.replenish([], {
					dispatchWorker: async ticket => {
						const agentId = `worker-${ticket.id.slice(-1)}`;
						assert.ok(ticket.runId, "Canonical WorkerBackend preparation must return a run ID");
						await recordNativeDispatch(ticket.runId, `agent://${agentId}`, ledgerPath, ticket.id);
						claimedTickets.set(ticket.id, { runId: ticket.runId, agentId });
						dispatched.push(ticket.id);
					},
				});

				assert.equal(outcome.status, "replenished");
				assert.equal(outcome.dispatchedCount, 3, "Must dispatch 3 tickets to satisfy floor/target");
				assert.deepEqual(dispatched, ["req-1", "req-2", "req-3"]);

				// Now simulate completion of req-1 by worker
				// Add new pending ticket req-4 to ledger
				const raw = await fs.promises.readFile(ledgerPath, "utf-8");
				const curLedger = JSON.parse(raw) as LedgerFileShape;
				curLedger.requests["req-4"] = {
					prompt: "Desktop GUI modal focus trap",
					state: "pending",
					authorization: validAuthorization,
				};
				prepareScratchLedger(curLedger);
				await fs.promises.writeFile(ledgerPath, JSON.stringify(curLedger, null, 2), "utf-8");

				// Worker 1 finishes!
				const completeEvent: SubagentCompleteEvent = {
					agentId: "worker-1",
					agentName: "deep",
					task: "UX design token update",
					status: "completed",
					exitCode: 0,
					durationMs: 1200,
					ticketId: "req-1",
					runId: claimedTickets.get("req-1")?.runId,
					structuredResult: {
						stage: "build",
						request_id: "req-1",
						head_sha: scratchHead,
						artifacts: [{ path: "package.json", role: "verified_existing" }],
						verdict: "pass",
						summary: "Tokens updated and verified",
						checks: [
							{
								name: "verify-tokens",
								command: ["git", "status"],
								exit_code: 0,
								observed: "clean",
								purpose: "verification",
							},
						],
					},
				};

				// Running roster currently has worker-2 and worker-3
				const currentRoster: NativeActorSnapshot[] = [
					{ id: "worker-1", status: "running", role: "sub", task: "UX design" },
					{ id: "worker-2", status: "running", role: "sub", task: "Workflow" },
					{ id: "worker-3", status: "running", role: "sub", task: "Staging" },
				];

				const newlyDispatched: string[] = [];
				const completeOutcome = await engine.onWorkerComplete(completeEvent, currentRoster, {
					dispatchWorker: async ticket => {
						assert.ok(ticket.runId, "Replenished ticket must retain its native run identity");
						await recordNativeDispatch(ticket.runId, "agent://worker-4", ledgerPath, ticket.id);
						newlyDispatched.push(ticket.id);
					},
				});

				// The completed request is immediately eligible for its next QA stage,
				// so stage continuity wins over unrelated pending work.
				assert.equal(completeOutcome.dispatchedCount, 1, "Must immediately claim the next stage on completion");
				assert.deepEqual(newlyDispatched, ["req-1"], "Must re-dispatch req-1 for its QA stage");

				const postRaw = await fs.promises.readFile(ledgerPath, "utf-8");
				const postLedger = JSON.parse(postRaw) as LedgerFileShape;
				assert.equal(postLedger.requests["req-1"].state, "QA", "Successful implementation must advance to QA");
				assert.equal(postLedger.requests["req-1"].native_claim?.worker_id, "worker-4");
				assert.equal(postLedger.requests["req-4"].state, "pending", "Unrelated pending work remains preserved");

				// Finding 6: Recover failed spawn claims and prevent ticket leakage
				// Add failing ticket to ledger
				const preFailRaw = await fs.promises.readFile(ledgerPath, "utf-8");
				const preFailLedger = JSON.parse(preFailRaw) as LedgerFileShape;
				preFailLedger.requests["req-fail-test"] = {
					prompt: "Failing dispatch task",
					state: "pending",
					authorization: validAuthorization,
				};
				prepareScratchLedger(preFailLedger);
				await fs.promises.writeFile(ledgerPath, JSON.stringify(preFailLedger, null, 2), "utf-8");

				const engineFailing = new TopicReplenishmentEngine({
					ledgerPath,
					minFloor: 4,
					targetCount: 4,
					maxRamPct: 100,
					executor: async () => {
						throw new Error("Worker spawn failure: memory limit");
					},
				});

				const liveRosterAfterCompletion = currentRoster.filter(worker => worker.id !== "worker-1");
				const failOutcome = await engineFailing.replenish(liveRosterAfterCompletion);
				assert.equal(failOutcome.status, "error");
				assert.ok(failOutcome.reason?.includes("claim released"));

				// Rollback is retryable: the claim is released and the failure remains in history,
				// not in the blocker field that eligibility intentionally rejects.
				const rolledId = failOutcome.dispatchedTickets.at(-1)?.id;
				assert.ok(rolledId, "Failed dispatch must identify the rolled-back ticket");
				const postFailRaw = await fs.promises.readFile(ledgerPath, "utf-8");
				const postFailLedger = JSON.parse(postFailRaw) as LedgerFileShape;
				const failReq = postFailLedger.requests[rolledId];
				assert.equal(failReq.state, "pending", "Failed dispatch must roll back ticket to pending");
				assert.equal(
					failReq.native_claim?.state,
					"retryable",
					"Rollback must clear only native execution ownership",
				);
				assert.equal(failReq.blocker, null, "Retryable dispatch failure must not permanently block the ticket");
				assert.ok(
					Array.isArray(failReq.history) && failReq.history.length >= 2,
					"History must record claim and rollback",
				);

				const retried: string[] = [];
				const retryEngine = new TopicReplenishmentEngine({
					ledgerPath,
					minFloor: 4,
					targetCount: 4,
					maxRamPct: 100,
					executor: async ticket => {
						retried.push(ticket.id);
					},
				});
				const retryOutcome = await retryEngine.replenish(liveRosterAfterCompletion);
				assert.equal(retryOutcome.status, "replenished");
				assert.deepEqual(retried, [rolledId], "The same rolled-back ticket must be reclaimable");
			});
		},
		20_000,
	);

	it.skipIf(!detectedPython)(
		"deduplicates bound reservations against active roster without conflating unrelated workers or losing unrepresented reservations",
		async () => {
			await withTempDir("test-dedup-mix-", async testDir => {
				await withIsolatedWorkflowsDir(testDir, async () => {
					const ledgerPath = path.join(testDir, "ledger.json");
					const relCandidate = path.relative(process.cwd(), ledgerPath);
					const nonCanonicalLedgerPath = path.isAbsolute(relCandidate)
						? path.join(path.dirname(ledgerPath), ".", "ledger.json")
						: relCandidate;
					const ledger: LedgerFileShape = {
						version: 2,
						requests: {
							"mix-1": {
								prompt: "Desktop GUI card layout",
								state: "pending",
								authorization: validAuthorization,
							},
							"mix-2": { prompt: "Motion drawer easing", state: "pending", authorization: validAuthorization },
							"mix-3": { prompt: "Workflow gate report", state: "pending", authorization: validAuthorization },
							"mix-4": {
								prompt: "UX design button spacing",
								state: "pending",
								authorization: validAuthorization,
							},
						},
					};
					prepareScratchLedger(ledger);
					await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");

					// Construct engine with a non-canonical path while recordNativeDispatch receives ticket.ledgerPath (absolute).
					const engine = new TopicReplenishmentEngine({
						ledgerPath: nonCanonicalLedgerPath,
						minFloor: 2,
						targetCount: 2,
						maxCeiling: 3,
						maxRamPct: 100,
					});

					const claimed: Array<{ id: string; runId: string }> = [];
					const initial = await engine.replenish([], {
						dispatchWorker: async ticket => {
							const workerId = `bound-${ticket.id}`;
							if (claimed.length === 0) {
								await recordNativeDispatch(
									ticket.runId,
									`agent://${workerId}`,
									ticket.ledgerPath ?? ledgerPath,
									ticket.id,
								);
							} else {
								// Second worker reports binding through onWorkerStart without calling recordNativeDispatch.
								engine.onWorkerStart({
									agentId: workerId,
									agentName: "task",
									ticketId: ticket.id,
									runId: ticket.runId,
								});
							}
							claimed.push({ id: ticket.id, runId: ticket.runId });
						},
					});
					assert.equal(initial.dispatchedCount, 2);

					// Roster has: 1 bound running worker (claimed[0]) + 1 unrelated manual worker.
					// claimed[1] is STILL unrepresented (not in roster yet).
					// Distinct active + reserved workers = 2 (roster) + 1 (unrepresented claimed[1]) = 3.
					const expandEngine = new TopicReplenishmentEngine({
						ledgerPath,
						minFloor: 3,
						targetCount: 3,
						maxCeiling: 3,
						maxRamPct: 100,
						executor: async () => {
							throw new Error(
								"Must not over-dispatch when unrelated worker + unrepresented reservation fill target",
							);
						},
					});
					const satisfied = await expandEngine.replenish([
						{ id: `bound-${claimed[0]!.id}`, status: "running", role: "sub", task: "Desktop GUI" },
						{ id: "unrelated-manual-worker", status: "running", role: "sub", task: "Workflow" },
					]);
					assert.equal(satisfied.status, "floor_satisfied");
					assert.equal(satisfied.dispatchedCount, 0);

					// Once both bound workers appear in the roster (no unrelated worker),
					// distinct active + reserved workers = 2 (roster) + 0 (pending reservations) = 2 < 3,
					// so targetCount 3 must immediately dispatch exactly 1 more ticket.
					const thirdDispatched: string[] = [];
					const refilled = await expandEngine.replenish(
						[
							{ id: `bound-${claimed[0]!.id}`, status: "running", role: "sub", task: "Desktop GUI" },
							{ id: `bound-${claimed[1]!.id}`, status: "running", role: "sub", task: "Motion" },
						],
						{
							dispatchWorker: async ticket => {
								thirdDispatched.push(ticket.id);
							},
						},
					);
					assert.equal(refilled.status, "replenished");
					assert.equal(refilled.dispatchedCount, 1);
					assert.equal(thirdDispatched.length, 1);

					// Stale start-failure for an old runId must never release an active reservation,
					// while matching runId releases it cleanly.
					const staleFail = await expandEngine.onWorkerStartFailed({
						agentId: `bound-${claimed[0]!.id}`,
						agentName: "task",
						ticketId: claimed[0]!.id,
						runId: "stale-run-id",
					});
					assert.equal(staleFail.rolledBack, false);
					// With an empty roster, all 3 reservations remain intact -> floor_satisfied at targetCount 3.
					assert.equal((await expandEngine.replenish([])).status, "floor_satisfied");
				});
			});
		},
		20_000,
	);

	it.skipIf(!detectedPython)(
		"onSessionRecovery preserves durable work and replenishes worker pool",
		async () => {
			await withTempDir("test-recovery-", async testDir => {
				const ledgerPath = path.join(testDir, "ledger.json");

				const recoveryLedger: LedgerFileShape = {
					version: 2,
					created_at: new Date().toISOString(),
					requests: {
						"req-done-1": {
							prompt: "Completed feature",
							state: "done",
							authorization: validAuthorization,
							criteria: ["Done criteria"],
						},
						"req-in-progress-1": {
							prompt: "Motion spring physics",
							state: "implementation",
							owner: "worker-motion-persisted",
							authorization: validAuthorization,
						},
						"req-pending-recovered": {
							prompt: "Staging database read replica",
							state: "pending",
							authorization: validAuthorization,
						},
					},
				};
				prepareScratchLedger(recoveryLedger);
				await fs.promises.writeFile(ledgerPath, JSON.stringify(recoveryLedger, null, 2), "utf-8");

				const engine = new TopicReplenishmentEngine({
					ledgerPath,
					minFloor: 2,
					targetCount: 2,
					maxRamPct: 100,
				});

				// Recovery with 1 surviving running worker (worker-motion-persisted)
				const survivingRoster: NativeActorSnapshot[] = [
					{ id: "worker-motion-persisted", status: "running", role: "sub", task: "Motion spring physics" },
				];

				const recoveryDispatched: string[] = [];
				const recoveryOutcome = await engine.onSessionRecovery(survivingRoster, {
					dispatchWorker: async ticket => {
						recoveryDispatched.push(ticket.id);
					},
				});

				assert.equal(recoveryOutcome.status, "replenished");
				assert.equal(recoveryOutcome.dispatchedCount, 1, "Must replenish 1 missing worker to satisfy target 2");
				assert.deepEqual(recoveryDispatched, ["req-pending-recovered"]);

				// Verify done request was untouched (work preserved)
				const postRaw = await fs.promises.readFile(ledgerPath, "utf-8");
				const postLedger = JSON.parse(postRaw) as LedgerFileShape;
				assert.equal(postLedger.requests["req-done-1"].state, "done", "Completed work must be preserved");
			});
		},
		20_000,
	);

	it.skipIf(!detectedPython)(
		"ToolSession callback wiring and canonical outcome validation advance only on valid results",
		async () => {
			await withTempDir("test-lifecycle-", async testDir => {
				await withIsolatedWorkflowsDir(testDir, async () => {
					const ledgerPath = path.join(testDir, "ledger.json");

					const lifecycleLedger: LedgerFileShape = {
						version: 2,
						created_at: new Date().toISOString(),
						requests: {
							"req-native-1": {
								id: "req-native-1",
								prompt: "Implement motion physics spring",
								topic: "Motion",
								state: "implementation",
								stage: "qa",
								owner: "worker-native-1",
								authorization: validAuthorization,
							},
							"req-native-2": {
								id: "req-native-2",
								prompt: "Fix desktop GUI focus trap",
								topic: "Desktop GUI",
								state: "pending",
								authorization: validAuthorization,
							},
						},
					};
					prepareScratchLedger(lifecycleLedger);
					await fs.promises.writeFile(ledgerPath, JSON.stringify(lifecycleLedger, null, 2), "utf-8");

					const bindCompletion = async (runId: string, taskHandle = "agent://worker-native-1"): Promise<void> => {
						const current = JSON.parse(await fs.promises.readFile(ledgerPath, "utf-8")) as LedgerFileShape;
						const request = current.requests["req-native-1"];
						request.native_claim = {
							version: 1,
							state: "active",
							worker_id: taskHandle.replace("agent://", ""),
							run_id: runId,
							task_handle: taskHandle,
						};
						request.blocker = undefined;
						await fs.promises.writeFile(ledgerPath, JSON.stringify(current, null, 2), "utf-8");
					};

					// Focus Test A: exit0 + error stays unadvanced
					await bindCompletion("run-test-a");
					const resError = await completeClaimedTicket(ledgerPath, "req-native-1", {
						runId: "run-test-a",
						taskHandle: "agent://worker-native-1",
						exitCode: 0,
						error: "Unexpected runtime failure in worker",
						structuredResult: {
							stage: "qa",
							request_id: "req-native-1",
							verdict: "pass",
							summary: "Verification claimed ok but error logged",
							checks: [
								{
									name: "c",
									command: ["git", "status"],
									exit_code: 0,
									observed: "ok",
									purpose: "verification",
								},
							],
						},
					});
					assert.equal(resError.ok, false, "Must not advance on exit0 when error is present");
					const postError = JSON.parse(await fs.promises.readFile(ledgerPath, "utf-8")) as LedgerFileShape;
					assert.equal(
						postError.requests["req-native-1"].state,
						"implementation",
						"State must remain implementation on error",
					);
					assert.ok(postError.requests["req-native-1"].blocker?.includes("Unexpected runtime failure"));

					// Focus Test B: verdict fail stays unadvanced
					await bindCompletion("run-test-b");
					const resVerdictFail = await completeClaimedTicket(ledgerPath, "req-native-1", {
						runId: "run-test-b",
						taskHandle: "agent://worker-native-1",
						exitCode: 0,
						structuredResult: {
							stage: "qa",
							request_id: "req-native-1",
							verdict: "fail",
							summary: "Test suite failed",
							checks: [
								{ name: "c", command: ["test"], exit_code: 1, observed: "failed", purpose: "verification" },
							],
						},
					});
					assert.equal(resVerdictFail.ok, false, "Must not advance on failed verdict");
					const postFail = JSON.parse(await fs.promises.readFile(ledgerPath, "utf-8")) as LedgerFileShape;
					assert.equal(
						postFail.requests["req-native-1"].state,
						"implementation",
						"State must remain implementation on failed verdict",
					);

					// Focus Test C: empty checks stays unadvanced
					await bindCompletion("run-test-c");
					const resEmptyChecks = await completeClaimedTicket(ledgerPath, "req-native-1", {
						runId: "run-test-c",
						taskHandle: "agent://worker-native-1",
						exitCode: 0,
						structuredResult: {
							stage: "qa",
							request_id: "req-native-1",
							verdict: "pass",
							summary: "Passed without checks",
							checks: [],
						},
					});
					assert.equal(resEmptyChecks.ok, false, "Must not advance on pass verdict with empty checks");
					const postEmpty = JSON.parse(await fs.promises.readFile(ledgerPath, "utf-8")) as LedgerFileShape;
					assert.equal(
						postEmpty.requests["req-native-1"].state,
						"implementation",
						"State must remain implementation on empty checks",
					);

					// Focus Test D: valid native structured result advances via canonical validator
					await bindCompletion("run-test-d");
					const resValid = await completeClaimedTicket(ledgerPath, "req-native-1", {
						runId: "run-test-d",
						taskHandle: "agent://worker-native-1",
						exitCode: 0,
						structuredResult: {
							stage: "qa",
							request_id: "req-native-1",
							head_sha: "abcdef1234567890abcdef1234567890abcdef12",
							verdict: "pass",
							summary: "Verification succeeded",
							checks: [
								{
									name: "check-spring",
									command: ["git", "status"],
									exit_code: 0,
									observed: "clean",
									purpose: "verification",
								},
							],
						},
					});
					assert.equal(resValid.ok, true, "Must advance on valid canonical structured result");
					const postValid = JSON.parse(await fs.promises.readFile(ledgerPath, "utf-8")) as LedgerFileShape;
					assert.equal(
						postValid.requests["req-native-1"].state,
						"QA",
						"Stage must advance to QA on valid implementation result",
					);
					assert.equal(postValid.requests["req-native-1"].blocker, null, "Blocker must be cleared on success");

					// Focus Test E: full engine lifecycle with onWorkerComplete and automatic replenishment
					const newlyClaimed: string[] = [];
					const engine = new TopicReplenishmentEngine({
						ledgerPath,
						minFloor: 2,
						targetCount: 2,
						maxRamPct: 100,
						executor: async ticket => {
							newlyClaimed.push(ticket.id);
						},
					});

					await bindCompletion("run-test-e");
					const completeEvent: SubagentCompleteEvent = {
						agentId: "worker-native-1",
						agentName: "fast",
						task: "Implement motion physics spring",
						status: "completed",
						exitCode: 0,
						ticketId: "req-native-1",
						runId: "run-test-e",
						structuredResult: {
							stage: "review",
							request_id: "req-native-1",
							verdict: "pass",
							summary: "Review passed",
							checks: [
								{
									name: "c1",
									command: ["git", "status"],
									exit_code: 0,
									observed: "clean",
									purpose: "verification",
								},
							],
						},
					};

					const rosterAfter1: NativeActorSnapshot[] = [
						{ id: "worker-native-1", status: "running", role: "sub", task: "Motion" },
					];

					const after1Outcome = await engine.onWorkerComplete(completeEvent, rosterAfter1);
					assert.equal(after1Outcome.status, "replenished");
					assert.equal(after1Outcome.dispatchedCount, 2, "Must replenish both available slots up to floor");
					assert.deepEqual(newlyClaimed, ["req-native-1", "req-native-2"]);

					// Verify package exports
					const exported = topicReplenishmentModule;
					assert.ok(exported.TopicReplenishmentEngine, "TopicReplenishmentEngine must be exported");
					assert.ok(exported.reconcileRunningTopics, "reconcileRunningTopics must be exported");
					assert.ok(exported.claimNextAuthorizedTicket, "claimNextAuthorizedTicket must be exported");
					assert.ok(exported.checkMemoryAdmission, "checkMemoryAdmission must be exported");
					assert.ok(exported.FileLock, "FileLock must be exported");
					assert.ok(exported.isValidAuthorization, "isValidAuthorization must be exported");
					assert.ok(exported.getSystemMemory, "getSystemMemory must be exported");
					assert.ok(
						exported.setSystemMemoryProviderForTesting,
						"setSystemMemoryProviderForTesting must be exported",
					);
				});
			});
		},
		20_000,
	);

	it.skipIf(!detectedPython)(
		"concurrent replenishment calls share capacity reservations and respect maxCeiling",
		async () => {
			await withTempDir("test-concurrent-", async testDir => {
				await withIsolatedWorkflowsDir(testDir, async () => {
					const ledgerPath = path.join(testDir, "ledger.json");
					const ledger: LedgerFileShape = { version: 2, requests: {} };
					for (let index = 0; index < 5; index++) {
						ledger.requests[`concurrent-${index}`] = {
							prompt: `Independent workflow task ${index}`,
							state: "pending",
							authorization: validAuthorization,
						};
					}
					prepareScratchLedger(ledger);
					await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");
					const dispatched: string[] = [];
					const dispatchWorker = async (ticket: { id: string }) => {
						dispatched.push(ticket.id);
						await delay(10);
					};
					const first = new TopicReplenishmentEngine({
						ledgerPath,
						minFloor: 2,
						targetCount: 2,
						maxCeiling: 2,
						maxRamPct: 100,
					});
					const second = new TopicReplenishmentEngine({
						ledgerPath,
						minFloor: 2,
						targetCount: 2,
						maxCeiling: 2,
						maxRamPct: 100,
					});
					await Promise.all([
						first.replenish([], { dispatchWorker }),
						second.replenish([], { dispatchWorker }),
						first.replenish([], { dispatchWorker }),
					]);
					assert.equal(dispatched.length, 2, "Concurrent cycles must reserve only two worker slots");
				});
			});
		},
		20_000,
	);

	it.skipIf(!detectedPython)(
		"recovery reclaims a crashed worker's durable claim and releases its stale reservation",
		async () => {
			await withTempDir("test-orphan-recovery-", async testDir => {
				await withIsolatedWorkflowsDir(testDir, async () => {
					const ledgerPath = path.join(testDir, "ledger.json");
					const ledger: LedgerFileShape = {
						version: 2,
						requests: {
							"orphan-ticket": {
								prompt: "Resume interrupted workflow implementation",
								state: "implementation",
								owner: "person-1",
								native_claim: {
									version: 1,
									state: "active",
									worker_id: "worker-that-crashed",
									run_id: "old-run",
									task_handle: "agent://worker-that-crashed",
									host: { name: os.hostname(), pid: process.pid, started: "prior-sdk-process" },
								},
								authorization: validAuthorization,
							},
						},
					};
					prepareScratchLedger(ledger);
					await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");
					const dispatched: string[] = [];
					const engine = new TopicReplenishmentEngine({
						ledgerPath,
						minFloor: 1,
						targetCount: 1,
						maxCeiling: 1,
						maxRamPct: 100,
					});
					await engine.onSessionRecovery([], { dispatchWorker: async ticket => void dispatched.push(ticket.id) });
					assert.deepEqual(
						dispatched,
						["orphan-ticket"],
						"The crashed worker's request must be immediately reclaimable",
					);
					const recovered = JSON.parse(await fs.promises.readFile(ledgerPath, "utf8")) as LedgerFileShape;
					assert.equal(recovered.requests["orphan-ticket"].owner, "person-1");
					assert.ok(
						recovered.requests["orphan-ticket"].history?.some(item =>
							item.reason.includes("Recovered orphaned claim"),
						),
						"Recovery must preserve an audit event for the released native claim",
					);

					// Simulate the newly claimed worker also dying with a stale host birth identity:
					// onSessionRecovery must release the prior in-memory reservation for the recovered
					// ticket so it can be reclaimed immediately under targetCount 1.
					const activeClaim = recovered.requests["orphan-ticket"].native_claim;
					assert.ok(activeClaim && activeClaim.state === "active");
					recovered.requests["orphan-ticket"].native_claim = {
						...activeClaim,
						host: { name: os.hostname(), pid: process.pid, started: "prior-sdk-process-2" },
					};
					await fs.promises.writeFile(ledgerPath, JSON.stringify(recovered, null, 2), "utf8");

					const redispatched: string[] = [];
					const secondRecovery = await engine.onSessionRecovery([], {
						dispatchWorker: async ticket => void redispatched.push(ticket.id),
					});
					assert.equal(secondRecovery.status, "replenished");
					assert.deepEqual(redispatched, ["orphan-ticket"]);
				});
			});
		},
		20_000,
	);

	it.skipIf(!detectedPython)(
		"stale worker completion and rollback cannot advance or release a reclaimed ticket",
		async () => {
			await withTempDir("test-stale-completion-", async testDir => {
				await withIsolatedWorkflowsDir(testDir, async () => {
					const ledgerPath = path.join(testDir, "ledger.json");
					const ledger: LedgerFileShape = {
						version: 2,
						requests: {
							"reclaimed-ticket": {
								prompt: "Concurrency-sensitive transport repair",
								state: "pending",
								authorization: validAuthorization,
							},
						},
					};
					prepareScratchLedger(ledger);
					await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");
					const oldClaim = await claimNextAuthorizedTicket(ledgerPath, { workerId: "old-dispatch" });
					assert.ok(oldClaim.ticket?.runId);
					await recordNativeDispatch(oldClaim.ticket.runId, "agent://old-worker", ledgerPath, "reclaimed-ticket");
					await rollbackClaimedTicket(ledgerPath, "reclaimed-ticket", "old dispatch failed", {
						runId: oldClaim.ticket.runId,
						previousState: oldClaim.ticket.previousState,
						taskHandle: "agent://old-worker",
					});
					const newClaim = await claimNextAuthorizedTicket(ledgerPath, { workerId: "new-dispatch" });
					assert.ok(newClaim.ticket?.runId);
					await recordNativeDispatch(newClaim.ticket.runId, "agent://new-worker", ledgerPath, "reclaimed-ticket");
					const staleRollback = await rollbackClaimedTicket(
						ledgerPath,
						"reclaimed-ticket",
						"late failure from old dispatch",
						{ runId: oldClaim.ticket.runId, previousState: oldClaim.ticket.previousState },
					);
					assert.equal(staleRollback.rolled_back, false, "A stale rollback must not release the current claim");
					const structuredResult = {
						stage: "build",
						request_id: "reclaimed-ticket",
						head_sha: scratchHead,
						verdict: "pass",
						checks: [
							{
								name: "verify",
								command: ["git", "status"],
								exit_code: 0,
								observed: "clean",
								purpose: "verification",
							},
						],
					};
					const stale = await completeClaimedTicket(ledgerPath, "reclaimed-ticket", {
						runId: oldClaim.ticket.runId,
						taskHandle: "agent://old-worker",
						agentId: "old-worker",
						structuredResult,
					});
					assert.equal(stale.completed, false, "A stale completion must be rejected");
					const afterStale = JSON.parse(await fs.promises.readFile(ledgerPath, "utf8")) as LedgerFileShape;
					assert.equal(afterStale.requests["reclaimed-ticket"].native_claim?.worker_id, "new-worker");
					assert.equal(afterStale.requests["reclaimed-ticket"].native_claim?.run_id, newClaim.ticket.runId);
					const current = await completeClaimedTicket(ledgerPath, "reclaimed-ticket", {
						runId: newClaim.ticket.runId,
						taskHandle: "agent://new-worker",
						agentId: "new-worker",
						structuredResult,
					});
					assert.equal(current.ok, true, "The current dispatch must still be able to complete");
				});
			});
		},
		20_000,
	);

	it.skipIf(!detectedPython)(
		"completion persistence failure is surfaced and fails closed before replenishment",
		async () => {
			await withTempDir("test-completion-outage-", async testDir => {
				await withIsolatedWorkflowsDir(testDir, async () => {
					const ledgerPath = path.join(testDir, "ledger.json");
					const ledger: LedgerFileShape = {
						version: 2,
						requests: {
							"owned-ticket": {
								prompt: "Persist worker completion",
								state: "implementation",
								owner: "current-worker",
								native_claim: {
									version: 1,
									state: "active",
									worker_id: "current-worker",
									run_id: "current-run",
									task_handle: "agent://current-worker",
								},
								authorization: validAuthorization,
							},
							"replacement-ticket": {
								prompt: "Must not dispatch during completion outage",
								state: "pending",
								authorization: validAuthorization,
							},
						},
					};
					prepareScratchLedger(ledger);
					await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");
					let dispatched = 0;
					const engine = new TopicReplenishmentEngine({
						ledgerPath,
						minFloor: 1,
						targetCount: 1,
						maxCeiling: 1,
						maxRamPct: 100,
						executor: async () => {
							dispatched++;
						},
					});
					await assert.rejects(
						engine.onWorkerComplete(
							{
								agentId: "stale-worker",
								agentName: "task",
								task: "Persist worker completion",
								status: "completed",
								ticketId: "owned-ticket",
								runId: "stale-run",
							},
							[],
						),
						/Native completion rejected/,
					);
					assert.equal(dispatched, 0, "No replacement worker may start after completion persistence fails");
					const preserved = JSON.parse(await fs.promises.readFile(ledgerPath, "utf8")) as LedgerFileShape;
					assert.equal(preserved.requests["owned-ticket"].owner, "current-worker");
					assert.equal(preserved.requests["replacement-ticket"].state, "pending");
					assert.ok(recoverOrphanedClaims, "Recovery bridge must be exported");
				});
			});
		},
		20_000,
	);

	it("enforces neutral authorization semantics in TypeScript and Python bridge", () => {
		// TypeScript: unconfigured -> no target or environment is forbidden by default
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ target: "main" }),
			false,
			"main must be allowed by default",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ target: "master" }),
			false,
			"master must be allowed by default",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ target: "production" }),
			false,
			"production must be allowed when unconfigured",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ environment: "production" }),
			false,
			"production environment must be allowed when unconfigured",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ target: "production", environment: "staging" }),
			false,
			"unconfigured targets are allowed",
		);

		// TypeScript: configured -> forbidden targets are blocked and NEVER bypassed by environment=staging
		const configured = ["production", "main", "restricted"];
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ target: "main" }, configured),
			true,
			"configured main is blocked",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ target: "main", environment: "staging" }, configured),
			true,
			"explicit forbidden main is NEVER bypassed by environment=staging",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ target: "production", environment: "staging" }, configured),
			true,
			"explicit forbidden production is NEVER bypassed by environment=staging",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ target: "restricted", environment: "staging" }, configured),
			true,
			"restricted target is blocked even when environment is staging",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ environment: "production" }, configured),
			true,
			"configured forbidden environment is blocked",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({ target: "feature-branch", environment: "staging" }, configured),
			false,
			"unforbidden target in staging is allowed",
		);
		assert.equal(
			topicReplenishmentModule.isForbiddenTarget({
				target: "req-blocked",
				forbidden_targets: ["req-blocked"],
				environment: "staging",
			}),
			true,
			"request-level forbidden target is blocked even if staging",
		);

		// Python bridge contract: exercise is_forbidden_target in native-ledger-bridge.py directly
		if (detectedPython) {
			const pyCode = `
import sys, os, importlib.util
spec = importlib.util.spec_from_file_location("native_ledger_bridge", ${JSON.stringify(bridgeScriptPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. Unconfigured: main, master, production are not forbidden by default
assert not mod.is_forbidden_target({"repo": "example/library", "target": "main"}), "main must be allowed by default"
assert not mod.is_forbidden_target({"target": "master"}), "master must be allowed by default"
assert not mod.is_forbidden_target({"target": "production"}), "production must be allowed when unconfigured"
assert not mod.is_forbidden_target({"environment": "production"}), "env production must be allowed when unconfigured"

# 2. Configured forbidden targets via request: never bypassed by staging
assert mod.is_forbidden_target({"target": "main", "environment": "staging", "forbidden_targets": ["main"]}), "staging must NOT bypass configured forbidden target main"
assert mod.is_forbidden_target({"target": "production", "environment": "staging", "forbidden_targets": ["production"]}), "staging must NOT bypass configured forbidden target production"
assert mod.is_forbidden_target({"target": "restricted", "environment": "staging", "forbidden_targets": ["restricted"]}), "staging must NOT bypass configured forbidden target restricted"
assert not mod.is_forbidden_target({"target": "feature-123", "environment": "staging", "forbidden_targets": ["main"]}), "non-forbidden target in staging must be allowed"

# 3. Configured forbidden targets via VEYYON_FORBIDDEN_TARGETS env
os.environ["VEYYON_FORBIDDEN_TARGETS"] = "main,production,restricted"
assert mod.is_forbidden_target({"target": "main"}), "env-configured main must be blocked"
assert mod.is_forbidden_target({"target": "main", "environment": "staging"}), "env-configured main must be blocked even if staging"
assert mod.is_forbidden_target({"target": "production", "environment": "staging"}), "env-configured production must be blocked even if staging"
assert mod.is_forbidden_target({"target": "restricted", "environment": "staging"}), "env-configured restricted must be blocked even if staging"
assert not mod.is_forbidden_target({"repo": "example/library", "target": "feature-123"}), "unforbidden target must be allowed"
print("PYTHON_BRIDGE_AUTH_OK")
`;
			const pyRun = spawnSync(detectedPython, ["-c", pyCode], { encoding: "utf8" });
			assert.equal(pyRun.status, 0, `Python bridge authorization check failed:\n${pyRun.stderr}\n${pyRun.stdout}`);
			assert.ok(pyRun.stdout.includes("PYTHON_BRIDGE_AUTH_OK"), "Python bridge verification succeeded");
		}
	});

	it("resolves topic worker models via Config API without operator-specific stock defaults", async () => {
		assert.equal(
			"DEFAULT_FLASH_MODEL" in topicReplenishmentModule,
			false,
			"DEFAULT_FLASH_MODEL must not be exported",
		);

		resetSettingsForTest();
		try {
			const settings = await Settings.init({ inMemory: true });

			const stockModels = JSON.stringify({
				defaultModel: settings.get("defaultModel"),
				helpers: settings.get("agent.helpers"),
			});
			assert.ok(
				!/fable|sol|astra|spark|flash/i.test(stockModels),
				`Stock model settings contain operator-specific model: ${stockModels}`,
			);

			const defaultResolved = topicReplenishmentModule.resolveTopicWorkerModel({ settings });
			assert.ok(
				!/fable|sol|astra|spark|flash/i.test(defaultResolved),
				`Resolved default model contains operator-specific model: ${defaultResolved}`,
			);

			assert.equal(
				topicReplenishmentModule.resolveTopicWorkerModel({
					settings,
					requestModel: "custom-provider/test-model:medium",
				}),
				"custom-provider/test-model:medium",
				"Must respect explicit request model",
			);

			settings.setDefaultModel("custom-provider/configured-default");
			assert.equal(
				topicReplenishmentModule.resolveTopicWorkerModel({ settings }),
				"custom-provider/configured-default",
				"Must resolve configured default model role via config API",
			);

			settings.set("agent.agents", { task: { model: "custom-provider/configured-task-worker" } });
			assert.equal(
				topicReplenishmentModule.resolveTopicWorkerModel({ settings, agentRole: "task" }),
				"custom-provider/configured-task-worker",
				"Must resolve configured task agent model via config API",
			);
		} finally {
			resetSettingsForTest();
		}
	});

	it("prefers explicit and environment overrides when resolving the Python interpreter", () => {
		const previousExecutable = process.env.PYTHON_EXECUTABLE;
		const previousPython = process.env.PYTHON;
		delete process.env.PYTHON_EXECUTABLE;
		delete process.env.PYTHON;
		try {
			if (detectedPython) {
				const resolved = resolvePythonExecutable();
				// The bug this defends: the fallback used to be the bare name "python", which
				// CreateProcess/execvp cannot find on a host that ships only python3, so every
				// bridge call died with `Executable not found in $PATH: "python"`.
				assert.ok(
					path.isAbsolute(resolved),
					`Resolution without an override must yield a located executable, got ${resolved}`,
				);
				assert.equal(
					spawnSync(resolved, ["--version"], { stdio: "ignore" }).status,
					0,
					`Resolved interpreter must run: ${resolved}`,
				);
			}

			process.env.PYTHON = "env-python-wins";
			assert.equal(resolvePythonExecutable(), "env-python-wins", "PYTHON must override PATH lookup");
			process.env.PYTHON_EXECUTABLE = "env-executable-wins";
			assert.equal(resolvePythonExecutable(), "env-executable-wins", "PYTHON_EXECUTABLE must outrank PYTHON");
			assert.equal(
				resolvePythonExecutable("call-site-wins"),
				"call-site-wins",
				"An explicit call-site path must outrank both environment overrides",
			);
		} finally {
			if (previousExecutable === undefined) delete process.env.PYTHON_EXECUTABLE;
			else process.env.PYTHON_EXECUTABLE = previousExecutable;
			if (previousPython === undefined) delete process.env.PYTHON;
			else process.env.PYTHON = previousPython;
		}
	});
});
