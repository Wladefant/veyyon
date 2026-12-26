import { expect, it } from "bun:test";
import { mnemopiBackend } from "../../src/memory/mnemopi/backend";
import { MnemopiSessionState, setMnemopiSessionState } from "../../src/memory/mnemopi/state";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";

useIsolatedAgentDir();

function writeFixture(remember: (content: string) => string) {
	const session = {} as MnemopiSessionState["session"];
	const target = { bank: "test-bank", memory: { remember } };
	const state = new MnemopiSessionState({
		sessionId: "test-session",
		config: { bank: target.bank } as MnemopiSessionState["config"],
		session,
		scoped: { recall: [target], retain: target } as never,
	});
	setMnemopiSessionState(session, state);
	return {
		state,
		save: () => mnemopiBackend.save!({ agentDir: "/tmp/agent", cwd: "/tmp", session }, { content: " preference " }),
	};
}

it("reports the storage error for explicit writes while automatic retention remains best effort", async () => {
	const error = new Error("database is read-only");
	const { state, save } = writeFixture(() => {
		throw error;
	});
	expect(() => state.rememberScoped("preference")).toThrow(error);
	expect(state.rememberInScope("transcript")).toBeUndefined();
	expect(await save()).toEqual({
		backend: "mnemopi",
		stored: 0,
		ids: [],
		message: "Mnemopi did not store the memory: database is read-only",
	});
});

it("returns the stored record ID for a successful write", async () => {
	const records = new Map<string, string>();
	const { save } = writeFixture(content => {
		records.set("record-1", content);
		return "record-1";
	});
	const result = await save();
	expect(result.stored).toBe(1);
	expect(result.ids).toEqual(["record-1"]);
	expect(records.get("record-1")).toBe("preference");
});
