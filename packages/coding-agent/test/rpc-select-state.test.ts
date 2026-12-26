import { describe, expect, it } from "bun:test";
import type { ExtensionUIDialogOptions } from "../src/extensibility/extensions";
import type { RpcExtensionUIRequest } from "../src/modes/rpc/rpc-types";
import { RpcExtensionUIContext, RpcPendingExtensionRequests } from "../src/modes/rpc/rpc-ui-context";

async function selectRequest(options?: ExtensionUIDialogOptions) {
	const pending = new RpcPendingExtensionRequests();
	const frames: RpcExtensionUIRequest[] = [];
	const ui = new RpcExtensionUIContext(pending, frame => frames.push(frame), { emitTitles: false });
	const result = ui.select("Pick", ["A", "B", "Done"], options);
	const [frame] = frames;
	if (frame?.method !== "select") throw new Error("Expected a select request");
	pending.get(frame.id)?.resolve({ type: "extension_ui_response", id: frame.id, value: "A" });
	expect(await result).toBe("A");
	return frame;
}

describe("RPC select requests", () => {
	it("sends checkbox state and keeps trailing actions outside the marked rows", async () => {
		const state = { initialIndex: 1, selectionMarker: "checkbox", checkedIndices: [0], markableCount: 2 } as const;
		const frame = await selectRequest({ ...state, timeout: 5000 });
		expect(frame).toMatchObject({ ...state, options: ["A", "B", "Done"], timeout: 5000 });
	});

	it("preserves zero indices, zero marked rows and an empty checked list", async () => {
		const state = { initialIndex: 0, selectionMarker: "checkbox", checkedIndices: [], markableCount: 0 } as const;
		expect(await selectRequest(state)).toMatchObject(state);
	});

	it("sends radio markers independently of checkbox state", async () => {
		const frame = await selectRequest({ selectionMarker: "radio" });
		expect(frame.selectionMarker).toBe("radio");
		expect(frame).not.toHaveProperty("checkedIndices");
	});

	it("omits selection state for plain dialogs", async () => {
		const frame = await selectRequest();
		expect(frame).not.toHaveProperty("initialIndex");
		expect(frame).not.toHaveProperty("selectionMarker");
		expect(frame).not.toHaveProperty("checkedIndices");
		expect(frame).not.toHaveProperty("markableCount");
	});
});
