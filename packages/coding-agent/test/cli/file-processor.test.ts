/**
 * CLI `@file` MP4 attachments retain native video bytes. Other video formats
 * keep the compact PNG preview path, including containers larger than the
 * normal text-file limit.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { processFileArguments } from "@oh-my-pi/pi-coding-agent/cli/file-processor";
import { $which, removeWithRetries } from "@oh-my-pi/pi-utils";

const hasFfmpeg = Boolean($which("ffmpeg") && $which("ffprobe"));

describe.skipIf(!hasFfmpeg)("processFileArguments video attachments", () => {
	let testDir: string;
	let videoPath: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "file-processor-video-"));
		videoPath = path.join(testDir, "clip.mp4");
		const process = Bun.spawn(
			`ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=duration=1:size=320x240:rate=30 -pix_fmt yuv420p -c:v libx264`
				.split(" ")
				.concat(videoPath),
		);
		expect(await process.exited).toBe(0);
		await fs.truncate(videoPath, 6 * 1024 * 1024);
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	it("attaches native MP4 bytes rather than silently substituting a contact sheet", async () => {
		const processed = await processFileArguments([videoPath], { autoResizeImages: false });

		expect(processed.images).toHaveLength(1);
		const attachment = processed.images[0];
		expect(attachment?.type).toBe("video");
		expect(attachment?.mimeType).toBe("video/mp4");
		expect(Buffer.from(attachment.data, "base64")).toEqual(await fs.readFile(videoPath));
		expect(processed.text).not.toContain("Preview grid:");
	});

	it("attaches a preview for non-native video formats larger than the text-file limit", async () => {
		const previewPath = path.join(testDir, "clip.mov");
		await fs.copyFile(videoPath, previewPath);
		const processed = await processFileArguments([previewPath], { autoResizeImages: false });

		expect(processed.images).toHaveLength(1);
		expect(processed.images[0]?.mimeType).toBe("image/png");
		expect(processed.text).toContain("Video:");
		expect(processed.text).toContain("Preview grid: 6 frames (3x2)");
	});
});

/** A minimal one-page PDF whose content stream draws `text`. */
function createPdfWithText(text: string): string {
	const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((body, i) => {
		const offset = Buffer.byteLength(pdf);
		pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
		return offset;
	});
	const xref = Buffer.byteLength(pdf);
	pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
	return `${pdf}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

describe("processFileArguments PDF attachments", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-pdf-file-args-"));
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	it("converts PDF file arguments before adding them to the prompt", async () => {
		const pdfPath = path.join(testDir, "document.pdf");
		await fs.writeFile(pdfPath, createPdfWithText("Hello PDF attachment"));

		const result = await processFileArguments([pdfPath], { autoResizeImages: false });

		expect(result.images).toEqual([]);
		expect(result.text).toContain("Hello PDF attachment");
		expect(result.text).not.toContain("%PDF-1.4");
		expect(result.text).not.toContain("stream");
	});
});
