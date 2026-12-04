import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { processFileArguments } from "../src/cli/file-processor.ts";
import { processImage } from "../src/utils/image-process.ts";
import { detectSupportedImageMimeType } from "../src/utils/mime.ts";

const TINY_PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

function createTinyBmp1x1Red24bpp(options?: { corrupt?: boolean }): Buffer {
	const buffer = Buffer.alloc(58);
	buffer.write("BM", 0, "ascii");
	buffer.writeUInt32LE(buffer.length, 2);
	buffer.writeUInt32LE(54, 10);
	buffer.writeUInt32LE(40, 14);
	buffer.writeInt32LE(options?.corrupt ? 0x7fffffff : 1, 18);
	buffer.writeInt32LE(options?.corrupt ? 0x7fffffff : 1, 22);
	buffer.writeUInt16LE(1, 26);
	buffer.writeUInt16LE(24, 28);
	buffer.writeUInt32LE(0, 30);
	buffer.writeUInt32LE(4, 34);
	buffer[56] = 0xff;
	return buffer;
}

function expectPngMagic(base64Data: string): void {
	const buffer = Buffer.from(base64Data, "base64");
	expect(buffer[0]).toBe(0x89);
	expect(buffer[1]).toBe(0x50);
	expect(buffer[2]).toBe(0x4e);
	expect(buffer[3]).toBe(0x47);
}

describe("image processing pipeline", () => {
	it("detects BMP files from magic bytes", () => {
		expect(detectSupportedImageMimeType(createTinyBmp1x1Red24bpp())).toBe("image/bmp");
	});

	it("converts BMP files to PNG attachments when auto-resize is disabled", async () => {
		const result = await processImage(createTinyBmp1x1Red24bpp(), "image/bmp", { autoResizeImages: false });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.mimeType).toBe("image/png");
		expect(result.hints).toContain("[Image converted from image/bmp to image/png.]");
		expectPngMagic(result.data);
	});

	it("converts BMP files before auto-resizing", async () => {
		const result = await processImage(createTinyBmp1x1Red24bpp(), "image/bmp");

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.mimeType).toBe("image/png");
		expect(result.hints).toContain("[Image converted from image/bmp to image/png.]");
		expectPngMagic(result.data);
	});
});

describe("processFileArguments image wrapper escaping (CLI-93)", () => {
	const entities: Record<string, string> = { amp: "&", quot: '"', lt: "<", gt: ">" };

	it("escapes special filename characters across all three image wrapper sites", async () => {
		const cases = [
			{
				fileName: 'img &quot; "draft" <v2>.png',
				bytes: TINY_PNG_1X1,
				expectedImages: 1,
				expectedBody: "",
			},
			{
				fileName: 'bmp &quot; "draft" <v2>.bmp',
				bytes: createTinyBmp1x1Red24bpp(),
				expectedImages: 1,
				expectedBody: "[Image converted from image/bmp to image/png.]",
			},
			{
				fileName: 'bad &quot; "draft" <v2>.bmp',
				bytes: createTinyBmp1x1Red24bpp({ corrupt: true }),
				expectedImages: 0,
				expectedBody: "[Image omitted: could not be converted to a supported inline image format.]",
			},
		];

		const dir = mkdtempSync(join(tmpdir(), "pi-cli-93-img-"));
		try {
			for (const entry of cases) {
				const filePath = join(dir, entry.fileName);
				writeFileSync(filePath, entry.bytes);
				const { text, images } = await processFileArguments([filePath]);
				const openers = [...text.matchAll(/<file name="((?:[^"&<>]|&(?:amp|quot|lt|gt);)+)">/g)];
				expect(openers).toHaveLength(1);
				const [[opener, encodedPath]] = openers;
				expect(encodedPath.replace(/&(amp|quot|lt|gt);/g, (_, name: string) => entities[name] ?? "")).toBe(
					filePath,
				);
				expect(images).toHaveLength(entry.expectedImages);
				expect(text).toBe(`${opener}${entry.expectedBody}</file>\n`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
