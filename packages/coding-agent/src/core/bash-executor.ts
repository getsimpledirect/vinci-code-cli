/**
 * Bash command execution with streaming support and cancellation.
 *
 * This module provides a unified bash execution implementation used by:
 * - AgentSession.executeBash() for interactive and RPC modes
 * - Direct calls from modes that need bash execution
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripAnsi } from "../utils/ansi.ts";
import { sanitizeBinaryOutput } from "../utils/shell.ts";
import type { BashOperations } from "./tools/bash.ts";
import { DEFAULT_MAX_BYTES, truncateTail } from "./tools/truncate.ts";

// ============================================================================
// Types
// ============================================================================

export interface BashExecutorOptions {
	/** Callback for streaming output chunks (already sanitized) */
	onChunk?: (chunk: string) => void;
	/** AbortSignal for cancellation */
	signal?: AbortSignal;
}

export interface BashResult {
	/** Combined stdout + stderr output (sanitized, possibly truncated) */
	output: string;
	/** Process exit code (undefined if killed/cancelled) */
	exitCode: number | undefined;
	/** Whether the command was cancelled via signal */
	cancelled: boolean;
	/** Whether the output was truncated */
	truncated: boolean;
	/** Path to temp file containing full output (if output exceeded truncation threshold) */
	fullOutputPath?: string;
}

// ============================================================================
// Implementation
// ============================================================================

/**
 * Execute a bash command using custom BashOperations.
 * Used for remote execution (SSH, containers, etc.).
 */
export async function executeBashWithOperations(
	command: string,
	cwd: string,
	operations: BashOperations,
	options?: BashExecutorOptions,
): Promise<BashResult> {
	const outputChunks: string[] = [];
	let outputBytes = 0;
	const maxOutputBytes = DEFAULT_MAX_BYTES * 2;

	let tempFilePath: string | undefined;
	let tempFileStream: WriteStream | undefined;
	let tempFileFailed = false;
	let totalBytes = 0;

	const unlinkTempFileBestEffort = async (filePath: string | undefined): Promise<void> => {
		if (!filePath) return;
		try {
			await unlink(filePath);
		} catch {
			// Best-effort cleanup only.
		}
	};

	const ensureTempFile = () => {
		if (tempFilePath || tempFileFailed) {
			return;
		}
		const id = randomBytes(8).toString("hex");
		const candidatePath = join(tmpdir(), `pi-bash-${id}.log`);
		const stream = createWriteStream(candidatePath);
		tempFilePath = candidatePath;
		tempFileStream = stream;
		stream.on("error", () => {
			tempFileFailed = true;
			stream.destroy();
			void unlinkTempFileBestEffort(candidatePath);
		});
		for (const chunk of outputChunks) {
			if (tempFileFailed) break;
			stream.write(chunk);
		}
	};

	const finalizeTempFile = async (): Promise<string | undefined> => {
		const stream = tempFileStream;
		const filePath = tempFilePath;
		tempFileStream = undefined;
		tempFilePath = undefined;
		if (!stream || !filePath) {
			return undefined;
		}
		if (tempFileFailed || stream.destroyed) {
			stream.destroy();
			await unlinkTempFileBestEffort(filePath);
			return undefined;
		}
		const flushed = await new Promise<boolean>((resolve) => {
			let settled = false;
			const settle = (ok: boolean) => {
				if (settled) return;
				settled = true;
				stream.off("error", onFail);
				stream.off("finish", onFinish);
				stream.off("close", onClose);
				resolve(ok);
			};
			const onFail = () => {
				tempFileFailed = true;
				settle(false);
			};
			const onFinish = () => settle(!tempFileFailed);
			const onClose = () => settle(!tempFileFailed && stream.writableFinished);
			stream.once("error", onFail);
			stream.once("finish", onFinish);
			stream.once("close", onClose);
			if (stream.writableFinished) {
				settle(!tempFileFailed);
				return;
			}
			stream.end();
		});
		if (!flushed) {
			stream.destroy();
			await unlinkTempFileBestEffort(filePath);
			return undefined;
		}
		return filePath;
	};

	const decoder = new TextDecoder();

	const onData = (data: Buffer) => {
		totalBytes += data.length;

		// Sanitize: strip ANSI, replace binary garbage, normalize newlines
		const text = sanitizeBinaryOutput(stripAnsi(decoder.decode(data, { stream: true }))).replace(/\r/g, "");

		// Start writing to temp file if exceeds threshold
		if (totalBytes > DEFAULT_MAX_BYTES) {
			ensureTempFile();
		}

		if (tempFileStream && !tempFileFailed) {
			tempFileStream.write(text);
		}

		// Keep rolling buffer
		outputChunks.push(text);
		outputBytes += text.length;
		while (outputBytes > maxOutputBytes && outputChunks.length > 1) {
			const removed = outputChunks.shift()!;
			outputBytes -= removed.length;
		}

		// Stream to callback
		if (options?.onChunk) {
			options.onChunk(text);
		}
	};

	const buildResult = async (exitCode: number | undefined, cancelled: boolean): Promise<BashResult> => {
		const fullOutput = outputChunks.join("");
		const truncationResult = truncateTail(fullOutput);
		if (truncationResult.truncated) {
			ensureTempFile();
		}
		const persistedFullOutputPath = await finalizeTempFile();
		const truncatedOutput = truncationResult.truncated ? truncationResult.content : fullOutput;
		const output =
			truncationResult.truncated && !persistedFullOutputPath
				? `${truncatedOutput}${truncatedOutput ? "\n" : ""}[Full output could not be saved to a temporary file.]`
				: truncatedOutput;
		return {
			output,
			exitCode,
			cancelled,
			truncated: truncationResult.truncated,
			fullOutputPath: persistedFullOutputPath,
		};
	};

	try {
		const result = await operations.exec(command, cwd, {
			onData,
			signal: options?.signal,
		});

		const cancelled = options?.signal?.aborted ?? false;
		return await buildResult(cancelled ? undefined : (result.exitCode ?? undefined), cancelled);
	} catch (err) {
		// Check if it was an abort
		if (options?.signal?.aborted) {
			return await buildResult(undefined, true);
		}

		const stream = tempFileStream;
		const filePath = tempFilePath;
		tempFileStream = undefined;
		tempFilePath = undefined;
		stream?.destroy();
		await unlinkTempFileBestEffort(filePath);

		throw err;
	}
}
