import { describe, expect, test } from "bun:test";
import { inspectImageInput, jpegStreamIsComplete } from "@veyyon/coding-agent/utils/image-resize";

// One-pixel grayscale JPEGs encoded with Pillow.
const baseline = Buffer.from(
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AH//Z",
	"base64",
);
const progressive = Buffer.from(
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wgALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/aAAgBAQAAAAE//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oACAEBAAAAEP8A/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=",
	"base64",
);
const scan = baseline.subarray(0, baseline.indexOf(Buffer.from([0xff, 0xda])));
const truncated = baseline.subarray(0, -2);

describe("JPEG stream completeness", () => {
	test("accepts baseline and progressive images with trailing data", () => {
		for (const image of [baseline, progressive]) {
			expect(jpegStreamIsComplete(image)).toBe(true);
			expect(jpegStreamIsComplete(Buffer.concat([image, Buffer.from("MPF")]))).toBe(true);
			expect(jpegStreamIsComplete(image.subarray(0, -2))).toBe(false);
		}
	});

	test("continues through stuffed bytes, restarts and marker fill", () => {
		const data = Buffer.from([...truncated, 0xff, 0x00, 0xd9, 0xff, 0xd0, 0x42, 0xff, 0xff]);
		expect(jpegStreamIsComplete(data)).toBe(false);
		expect(jpegStreamIsComplete(Buffer.from([...data, 0xd9]))).toBe(true);
	});

	test("requires SOI and valid segment lengths", () => {
		expect(jpegStreamIsComplete(baseline.subarray(2))).toBe(false);
		expect(jpegStreamIsComplete(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 1, 0xff, 0xd9]))).toBe(false);
	});

	const exif = Buffer.concat([Buffer.from("Exif\0\0"), baseline]);
	const length = exif.length + 2;
	const withThumbnail = Buffer.concat([
		Buffer.from([0xff, 0xd8, 0xff, 0xe1, length >> 8, length & 255]),
		exif,
		truncated.subarray(2),
	]);
	for (const [name, data] of [
		["segment length", Buffer.from([...scan, 0xff, 0xda, 0])],
		["segment payload", Buffer.from([...scan, 0xff, 0xda, 0, 8, 1, 0xff, 0xd9])],
		["entropy data", truncated],
		["outer image with complete EXIF thumbnail", withThumbnail],
	] as const) {
		test(`rejects truncation in ${name}`, async () => {
			expect(jpegStreamIsComplete(data)).toBe(false);
			await expect(inspectImageInput(data.toString("base64"))).rejects.toThrow("Incomplete JPEG stream");
		});
	}
});
