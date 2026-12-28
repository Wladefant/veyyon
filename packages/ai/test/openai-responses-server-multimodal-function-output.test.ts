import { describe, expect, it } from "bun:test";
import { parseRequest } from "@veyyon/ai/providers/openai-responses-server";
import type { ToolResultMessage } from "@veyyon/ai/types";

const SAMPLE_PNG_BASE64 = "iVBORw0KGgo=";
const SAMPLE_JPEG_BASE64 = "/9j/4AAQ";
const SAMPLE_WEBP_BASE64 = "UklGRg==";

function parseSingleToolResult(output: unknown): ToolResultMessage {
	const parsed = parseRequest({
		model: "gpt-5",
		input: [
			{
				type: "function_call",
				id: "fc_1",
				call_id: "call_1",
				name: "screenshot",
				arguments: "{}",
			},
			{
				type: "function_call_output",
				call_id: "call_1",
				...(output !== undefined ? { output } : {}),
			},
		],
	});

	const toolResult = parsed.context.messages.find(
		(message): message is ToolResultMessage => message.role === "toolResult",
	);
	if (!toolResult) throw new Error("expected a toolResult message");
	return toolResult;
}

describe("openai-responses parseRequest multimodal function_call_output", () => {
	it("preserves text, refusal, and valid base64 input_image blocks in wire order", () => {
		const toolResult = parseSingleToolResult([
			{ type: "input_text", text: "Captured viewport" },
			{
				type: "input_image",
				image_url: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
				detail: "high",
			},
			{ type: "output_text", text: "Dimensions: 1280x720" },
			{ type: "text", text: "Done" },
			{ type: "refusal", refusal: "redacted region" },
		]);

		expect(toolResult.toolCallId).toBe("call_1");
		expect(toolResult.toolName).toBe("screenshot");
		expect(toolResult.isError).toBe(false);
		expect(toolResult.content).toEqual([
			{ type: "text", text: "Captured viewport" },
			{ type: "image", data: SAMPLE_PNG_BASE64, mimeType: "image/png", detail: "high" },
			{ type: "text", text: "Dimensions: 1280x720" },
			{ type: "text", text: "Done" },
			{ type: "text", text: "[refusal: redacted region]" },
		]);
	});

	it("preserves image-only function_call_output arrays without adding empty text", () => {
		const toolResult = parseSingleToolResult([
			{
				type: "input_image",
				image_url: `DATA:IMAGE/JPEG;charset=utf-8;BASE64, ${SAMPLE_JPEG_BASE64} `,
				detail: "original",
			},
		]);

		expect(toolResult.content).toEqual([
			{ type: "image", data: SAMPLE_JPEG_BASE64, mimeType: "image/jpeg", detail: "original" },
		]);
	});

	it("omits detail on ImageContent when input_image omits or nulls detail", () => {
		const toolResult = parseSingleToolResult([
			{
				type: "input_image",
				image_url: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
				detail: null,
			},
		]);

		expect(toolResult.content).toEqual([{ type: "image", data: SAMPLE_PNG_BASE64, mimeType: "image/png" }]);
		expect(Object.hasOwn(toolResult.content[0]!, "detail")).toBe(false);
	});

	it("keeps plain string function_call_output unchanged", () => {
		expect(parseSingleToolResult("plain text result").content).toEqual([{ type: "text", text: "plain text result" }]);
		expect(parseSingleToolResult("").content).toEqual([{ type: "text", text: "" }]);
	});

	it("falls back to placeholders for malformed, non-data-URI, or non-image input_image parts without losing siblings", () => {
		const toolResult = parseSingleToolResult([
			{ type: "input_text", text: "before" },
			{ type: "input_image", image_url: "https://example.com/screen.png" },
			{ type: "input_image", image_url: "data:image/png;base64," },
			{ type: "input_image", image_url: "data:image/png,raw-bytes" },
			{ type: "input_image", image_url: "data:text/plain;base64,SGVsbG8=" },
			{ type: "input_image", image_url: "data:image/png;base64,not!valid!base64" },
			{ type: "input_image", image_url: "data:image/png;base64,A==" },
			{ type: "input_image", image_url: "data:image/png;base64,AAAA==" },
			{ type: "input_image", image_url: "data:image/png;base64,A===" },
			{ type: "input_image", image_url: "data:image/png;base64,AA==AAAA" },
			{ type: "input_image", file_id: "file_abc123" },
			{ type: "input_image" },
			{ type: "input_file", filename: "trace.pdf" },
			{
				type: "input_file",
				file_id: null,
				filename: null,
				file_data: null,
				file_url: "https://example.com/report.pdf",
			},
			{ type: "input_image", image_url: `data:image/webp;base64,${SAMPLE_WEBP_BASE64}` },
			{ type: "input_text", text: "after" },
		]);

		expect(toolResult.content).toEqual([
			{ type: "text", text: "before" },
			{ type: "text", text: "[image: https://example.com/screen.png]" },
			{ type: "text", text: "[image: data:image/png;base64,]" },
			{ type: "text", text: "[image: data:image/png,raw-bytes]" },
			{ type: "text", text: "[image: data:text/plain;base64,SGVsbG8=]" },
			{ type: "text", text: "[image: data:image/png;base64,not!valid!base64]" },
			{ type: "text", text: "[image: data:image/png;base64,A==]" },
			{ type: "text", text: "[image: data:image/png;base64,AAAA==]" },
			{ type: "text", text: "[image: data:image/png;base64,A===]" },
			{ type: "text", text: "[image: data:image/png;base64,AA==AAAA]" },
			{ type: "text", text: "[image: file_abc123]" },
			{ type: "text", text: "[image: ?]" },
			{ type: "text", text: "[file: trace.pdf]" },
			{ type: "text", text: "[file: https://example.com/report.pdf]" },
			{ type: "image", data: SAMPLE_WEBP_BASE64, mimeType: "image/webp" },
			{ type: "text", text: "after" },
		]);
	});

	it("keeps user message input_image and input_file validation unchanged while allowing nullable fields in function_call_output", () => {
		expect(() =>
			parseRequest({
				model: "gpt-5",
				input: [
					{
						role: "user",
						content: [{ type: "input_image", image_url: "https://example.com/screen.png", detail: null }],
					},
				],
			}),
		).toThrow(/openai-responses:/);

		expect(() =>
			parseRequest({
				model: "gpt-5",
				input: [
					{
						role: "user",
						content: [{ type: "input_image", image_url: "https://example.com/screen.png", detail: "original" }],
					},
				],
			}),
		).toThrow(/openai-responses:/);

		const parsed = parseRequest({
			model: "gpt-5",
			input: [
				{
					role: "user",
					content: [{ type: "input_file", file_url: 42 }],
				},
			],
		});
		const userMessage = parsed.context.messages[0];
		if (userMessage?.role !== "user") throw new Error("expected a user message");
		expect(userMessage.content).toBe("[file: ?]");
	});

	it("scopes input_file file_url placeholder fallback to function_call_output", () => {
		const parsed = parseRequest({
			model: "gpt-5",
			input: [
				{
					role: "system",
					content: [{ type: "input_file", file_url: "https://example.org/sys" }],
				},
				{
					role: "developer",
					content: [{ type: "input_file", file_url: "https://example.org/dev" }],
				},
				{
					role: "user",
					content: [{ type: "input_file", file_url: "https://example.org/a" }],
				},
			],
		});
		expect(parsed.context.systemPrompt).toEqual(["[file: ?]"]);
		const developerMessage = parsed.context.messages[0];
		if (developerMessage?.role !== "developer") throw new Error("expected a developer message");
		expect(developerMessage.content).toBe("[file: ?]");
		const userMessage = parsed.context.messages[1];
		if (userMessage?.role !== "user") throw new Error("expected a user message");
		expect(userMessage.content).toBe("[file: ?]");

		const toolResult = parseSingleToolResult([
			{
				type: "input_file",
				file_url: "https://example.org/a",
			},
		]);
		expect(toolResult.content).toEqual([{ type: "text", text: "[file: https://example.org/a]" }]);
	});

	it("preserves nullish placeholder fallback when input_file or input_image fields are empty strings", () => {
		const parsed = parseRequest({
			model: "gpt-5",
			input: [
				{
					role: "user",
					content: [{ type: "input_file", file_id: "", filename: "report.pdf" }],
				},
				{
					role: "user",
					content: [{ type: "input_image", image_url: "", file_id: "file_1" }],
				},
			],
		});
		const fileMessage = parsed.context.messages[0];
		if (fileMessage?.role !== "user") throw new Error("expected a user message");
		expect(fileMessage.content).toBe("[file: ]");

		const imageMessage = parsed.context.messages[1];
		if (imageMessage?.role !== "user") throw new Error("expected a user message");
		expect(imageMessage.content).toBe("[image: ]");

		const toolResult = parseSingleToolResult([
			{ type: "input_file", file_id: "", filename: "report.pdf" },
			{ type: "input_image", image_url: "", file_id: "file_1" },
		]);
		expect(toolResult.content).toEqual([
			{ type: "text", text: "[file: ]" },
			{ type: "text", text: "[image: ]" },
		]);
	});

	it("normalizes empty, omitted, or unrepresentable array outputs to an empty text block", () => {
		expect(parseSingleToolResult([]).content).toEqual([{ type: "text", text: "" }]);
		expect(parseSingleToolResult(undefined).content).toEqual([{ type: "text", text: "" }]);
		expect(
			parseSingleToolResult([{ type: "unknown_future_part" }, { type: "input_text", text: "" }]).content,
		).toEqual([{ type: "text", text: "" }]);
	});
});
