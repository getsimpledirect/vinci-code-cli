import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VinciLines } from "../../../src/cli/vinci-lines.ts";
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { vinciMaskSecrets } from "../../../src/core/vinci-mask-secrets.ts";
import { VinciPlainStreamHold, vinciScreenReaderLineMayChange } from "../../../src/core/vinci-stream-mask.ts";
import { runVinciPlainMode } from "../../../src/modes/vinci-plain-mode.ts";
import { createHarnessWithExtensions, type Harness } from "../../test-harness.ts";

function makeRuntime(harness: Harness): AgentSessionRuntime {
	return new AgentSessionRuntime(
		harness.session,
		{
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
			authStorage: harness.authStorage,
			settingsManager: harness.settingsManager,
			modelRegistry: harness.modelRegistry,
			resourceLoader: harness.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("Unexpected session replacement");
		},
	);
}

function makeMessage(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

describe("issue #209: screen-reader streaming hold buffer", () => {
	const cleanups: Harness[] = [];

	beforeEach(() => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_SCREEN_READER", "1");
		vi.stubEnv("VINCI_PLAIN", "");
		vi.stubEnv("TERM", "xterm-256color");
		vi.stubEnv("PI_OFFLINE", "1");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		for (const harness of cleanups.splice(0)) {
			harness.cleanup();
		}
	});

	async function driveStreamedTurn(
		chunks: string[],
		onAfterChunk: (index: number, chunk: string, writesSoFar: string[]) => void,
	): Promise<string[]> {
		const harness = await createHarnessWithExtensions({ responses: ["Unused"] });
		cleanups.push(harness);
		writeFileSync(join(harness.tempDir, ".vinci-welcome-v1"), "later\n");

		let activeStream: AssistantMessageEventStream | undefined;
		let streamReady!: () => void;
		const readyPromise = new Promise<void>((resolve) => {
			streamReady = resolve;
		});

		harness.agent.streamFn = () => {
			activeStream = createAssistantMessageEventStream();
			streamReady();
			return activeStream;
		};

		const writes: string[] = [];
		vi.spyOn(VinciLines.prototype, "write").mockImplementation((line) => {
			writes.push(line);
		});

		let askCount = 0;
		let resolveQuit!: (val: string | undefined) => void;
		const quitGate = new Promise<string | undefined>((resolve) => {
			resolveQuit = resolve;
		});
		vi.spyOn(VinciLines.prototype, "ask").mockImplementation(async () => {
			askCount++;
			if (askCount === 1) return "stream test";
			return quitGate;
		});

		const runPromise = runVinciPlainMode(makeRuntime(harness), { agentDir: harness.tempDir, messages: [] });
		await readyPromise;
		if (!activeStream) throw new Error("Stream did not start");

		const basePartial = makeMessage("");
		activeStream.push({ type: "start", partial: { ...basePartial, content: [] } });
		activeStream.push({
			type: "text_start",
			contentIndex: 0,
			partial: { ...basePartial, content: [{ type: "text", text: "" }] },
		});

		let accumulated = "";
		for (let i = 0; i < chunks.length; i++) {
			const delta = chunks[i]!;
			accumulated += delta;
			const partial = makeMessage(accumulated);
			activeStream.push({ type: "text_delta", contentIndex: 0, delta, partial });
			await flushMicrotasks();
			onAfterChunk(i, delta, [...writes]);
		}

		const finalMessage = makeMessage(accumulated, "stop");
		activeStream.push({ type: "text_end", contentIndex: 0, content: accumulated, partial: finalMessage });
		activeStream.push({ type: "done", reason: "stop", message: finalMessage });
		await flushMicrotasks();

		resolveQuit("/quit");
		await runPromise;
		return writes;
	}

	it("streams ordinary unpunctuated markdown headings, bullets, and code lines promptly without waiting for end-of-answer", async () => {
		const chunks = [
			"# Architecture Overview\n",
			"- Update packages/coding-agent/src/core/vinci-stream-mask\n",
			"const result = computeValue\n",
			"\n",
			"Done.\n",
		];
		const snapshots: string[][] = [];
		const writes = await driveStreamedTurn(chunks, (_idx, _chunk, writesSoFar) => {
			snapshots.push(writesSoFar);
		});

		expect(snapshots[0]!.join("\n")).toContain("# Architecture Overview");
		expect(snapshots[1]!.join("\n")).toContain("- Update packages/coding-agent/src/core/vinci-stream-mask");
		expect(snapshots[2]!.join("\n")).toContain("const result = computeValue");
		expect(writes.join("\n")).toContain("Done.");
	});

	it("holds lines inside open BEGIN...END private key blocks and masks before emitting", async () => {
		const secretLine = "MIIEpAIBAAKCAQEA1234567890abcdef";
		const chunks = [
			"Intro heading\n",
			"-----BEGIN RSA PRIVATE KEY-----\n",
			"ordinary unpunctuated line inside block\n",
			"\n",
			`${secretLine}\n`,
			"-----END RSA PRIVATE KEY-----\n",
			"Finished.\n",
		];
		const snapshots: string[][] = [];
		const writes = await driveStreamedTurn(chunks, (_idx, _chunk, writesSoFar) => {
			snapshots.push(writesSoFar);
		});

		// Intro heading streams right away.
		expect(snapshots[0]!.join("\n")).toContain("Intro heading");
		// While inside open BEGIN...END, nothing inside the block leaks or streams early.
		for (const idx of [1, 2, 3, 4]) {
			const joined = snapshots[idx]!.join("\n");
			expect(joined).not.toContain("BEGIN RSA PRIVATE KEY");
			expect(joined).not.toContain("ordinary unpunctuated line inside block");
			expect(joined).not.toContain(secretLine);
		}
		// Once END arrives, the masked block emits without raw key body bytes.
		const afterEnd = snapshots[5]!.join("\n");
		expect(afterEnd).toContain("-----BEGIN RSA PRIVATE KEY----- ‹redacted› -----END RSA PRIVATE KEY-----");
		expect(afterEnd).not.toContain(secretLine);
		expect(writes.join("\n")).not.toContain(secretLine);
	});

	it("holds encoded-looking runs (END-only PEM, multi-line base64, base64url, hex) and multi-line assignments until masked", async () => {
		const b64Secret = Buffer.from("padding pad\nTOKEN=zq8v3kxw2p9m1234").toString("base64");
		const b64Part1 = `${b64Secret.slice(0, 20)}\n`;
		const b64Part2 = `${b64Secret.slice(20)}\n`;
		const b64UrlSecret = Buffer.from("padding pad\nTOKEN=zq8v~~??w2p9m1").toString("base64url");
		const b64UrlPart1 = `${b64UrlSecret.slice(0, 24)}\n`;
		const b64UrlPart2 = `${b64UrlSecret.slice(24)}\n`;
		const hexSecret = Buffer.from("padding pad\nTOKEN=zq8v3kxw2p9m1234").toString("hex");
		const hexPart1 = `${hexSecret.slice(0, 24)}\n`;
		const hexPart2 = `${hexSecret.slice(24)}\n`;
		const orphanKeyLine = "MIIEpAIBAAKCAQEA1234567890abcdef";

		const cases: Array<{ label: string; chunks: string[]; forbidden: string[] }> = [
			{
				label: "END-only private key body",
				chunks: ["Key follows\n", `${orphanKeyLine}\n`, "ODkwMTIzNDU=\n", "-----END PRIVATE KEY-----\n", "Ok.\n"],
				forbidden: [orphanKeyLine, "ODkwMTIzNDU="],
			},
			{
				label: "multi-line base64 secret",
				chunks: ["Encoded\n", b64Part1, b64Part2, "# Next heading\n"],
				forbidden: [b64Secret.slice(0, 20), b64Secret.slice(20)],
			},
			{
				label: "multi-line url-safe base64 secret",
				chunks: ["Encoded url\n", b64UrlPart1, b64UrlPart2, "Done.\n"],
				forbidden: [b64UrlSecret.slice(0, 24), b64UrlSecret.slice(24)],
			},
			{
				label: "multi-line hex secret",
				chunks: ["Hex secret\n", hexPart1, hexPart2, "Done.\n"],
				forbidden: [hexSecret.slice(0, 24), hexSecret.slice(24)],
			},
			{
				label: "multi-line assignment & scheme & angle & interp",
				chunks: [
					"password:\n",
					"supersecret123456\n",
					"Authorization:\n",
					"Bearer \n",
					"tok_live_abcdefghijklmnop\n",
					"token=<first\n",
					"second123456>\n",
					`secret=${"$"}{FOO:-\n`,
					"innersecret123456}\n",
					"Done.\n",
				],
				forbidden: ["supersecret123456", "tok_live_abcdefghijklmnop", "second123456", "innersecret123456"],
			},
		];

		for (const testCase of cases) {
			const snapshots: string[][] = [];
			const writes = await driveStreamedTurn(testCase.chunks, (_idx, _chunk, writesSoFar) => {
				snapshots.push(writesSoFar);
			});
			const fullOutput = writes.join("\n");
			for (const secretFragment of testCase.forbidden) {
				for (const snap of snapshots) {
					expect(snap.join("\n"), `${testCase.label}: leaked mid-stream`).not.toContain(secretFragment);
				}
				expect(fullOutput, `${testCase.label}: leaked in final output`).not.toContain(secretFragment);
			}
			// Verify final output contains masked form matching vinciMaskSecrets.
			const expected = vinciMaskSecrets(testCase.chunks.join("")).trimEnd();
			expect(fullOutput).toContain(expected);
		}
	});

	it("vinciScreenReaderLineMayChange narrows hold to encoded-looking lines and trailing keys while keeping fallback inside open blocks", () => {
		// Ordinary unpunctuated headings, bullets, file paths, identifiers, and code lines release immediately.
		for (const line of [
			"# Architecture Overview",
			"## Next Steps",
			"- Fix the screen-reader hold buffer",
			"* Update packages/coding-agent/src/core/vinci-stream-mask",
			"- Check src/components/ButtonGroup",
			"1. Verify build and tests",
			"const handler = getScreenReaderHoldBuffer",
			"const MAX_RETRY_ATTEMPTS_COUNT = DEFAULT_LIMIT",
			"  const item_0 = computeValue_0",
			"return nextValue",
			"",
			"deadbeefcafebabe",
			"20261205",
		]) {
			expect(vinciScreenReaderLineMayChange(line, false), `outside block: ${JSON.stringify(line)}`).toBe(false);
			expect(vinciScreenReaderLineMayChange(line, true), `inside block: ${JSON.stringify(line)}`).toBe(true);
		}

		// Encoded-looking runs and trailing secret keys/schemes are held even outside BEGIN...END.
		for (const line of [
			"MIIEpAIBAAKCAQEA1234567890abcdef",
			"MIIEpAIBAAKC",
			"aGhnaHBfaGhoaGhoaGho",
			"aGE_aGhnaHBfaGhoaGho",
			"ampqampqaGE/ampqampq",
			"c2stYW50LTEyMzQ1Njc4OTAxMjM0NTY3",
			"VE9LRU49YWJjZGVm",
			"QUtJQVFRUVFRUVFRUVFRUVFRUVE",
			"544f4b45",
			"5041535357",
			"736b2d616e742d3132333435",
			"736b 2d61 6e74 2d31",
			"prefix: 736b 2d61 6e74 2d31",
			"hex: 54 4f 4b 45 4e 3d",
			"password",
			'"key"',
			"Bearer",
			"Authorization:",
		]) {
			expect(vinciScreenReaderLineMayChange(line, false), `encoded/key: ${JSON.stringify(line)}`).toBe(true);
		}
	});

	it("VinciPlainStreamHold handles review edge cases: ZWSP OSC, multi-line OSC, low-upper/url base64, short hex, indented END-only, cut finish, non-prefix edit", () => {
		const hold = new VinciPlainStreamHold({ shouldMask: () => true });

		// 1. Blank lines outside open holds release promptly after ordinary headings.
		expect(hold.push("# Heading\n")).toBe("# Heading\n");
		expect(hold.push("# Heading\n\n")).toBe("\n");
		expect(hold.finish("# Heading\n\n- Tail bullet\n")).toBe("- Tail bullet\n");

		// 2. Zero-width interleaved open control string across newline does not corrupt or leak password=.
		hold.reset();
		const zwspChunk1 = "# Ok\npassword=\x1b\u200b]0;noise\n";
		const zwspChunk2 = `${zwspChunk1}\x07supersecret123456\nDone.\n`;
		const zwspOut1 = hold.push(zwspChunk1);
		expect(zwspOut1).not.toContain("password=");
		const zwspOut = zwspOut1 + hold.push(zwspChunk2) + hold.finish(zwspChunk2);
		expect(zwspOut).not.toContain("supersecret123456");
		expect(zwspOut).toBe("# Ok\npassword=supe…‹redacted›\nDone.\n");

		// 3. Closed multi-line OSC spanning newline does not leak OSC body or corrupt subsequent lines.
		hold.reset();
		const oscChunk1 = "# Ok\n\x1b]0;foo\nbar\x07";
		const oscChunk2 = `${oscChunk1}Done.\n`;
		const oscOut = hold.push(oscChunk1) + hold.push(oscChunk2) + hold.finish(oscChunk2);
		expect(oscOut).toBe("# Ok\nDone.\n");

		// 4. Low-uppercase base64 (<35% upper, 0 digits) and base64url with '_' (0 digits).
		const lowUpperB64 = Buffer.from("hhghp_hhhhhhhhhhhhhhhhhhhh").toString("base64");
		const lowUpperSplit = `${lowUpperB64.slice(0, 20)}\n`;
		const lowUpperFull = `${lowUpperSplit}${lowUpperB64.slice(20)}\nDone.\n`;
		hold.reset();
		expect(hold.push(lowUpperSplit)).toBe("");
		const lowUpperOut = hold.push(lowUpperFull) + hold.finish(lowUpperFull);
		expect(lowUpperOut).not.toContain(lowUpperB64.slice(0, 20));
		expect(lowUpperOut).toBe(vinciMaskSecrets(lowUpperFull));

		const b64UrlNoDigits = Buffer.from("ha?hhghp_hhhhhhhhhhhhhhhhhhhh").toString("base64url");
		const b64UrlSplit = `${b64UrlNoDigits.slice(0, 20)}\n`;
		const b64UrlFull = `${b64UrlSplit}${b64UrlNoDigits.slice(20)}\nDone.\n`;
		hold.reset();
		expect(hold.push(b64UrlSplit)).toBe("");
		const b64UrlOut = hold.push(b64UrlFull) + hold.finish(b64UrlFull);
		expect(b64UrlOut).not.toContain(b64UrlNoDigits.slice(0, 20));
		expect(b64UrlOut).toBe(vinciMaskSecrets(b64UrlFull));

		// 5. Short 8-hex-digit first line and 12-hex-digit prefixed spaced hex.
		const hexFullSecret = Buffer.from("TOKEN=zq8v3kxw2p9m1234").toString("hex");
		const hexLine1 = `${hexFullSecret.slice(0, 8)}\n`;
		const hexRest = `${hexFullSecret.slice(8)}\nDone.\n`;
		hold.reset();
		expect(hold.push(hexLine1)).toBe("");
		const shortHexOut = hold.push(hexLine1 + hexRest) + hold.finish(hexLine1 + hexRest);
		expect(shortHexOut).not.toContain(hexFullSecret.slice(0, 8));
		expect(shortHexOut).toBe(vinciMaskSecrets(hexLine1 + hexRest));

		const spacedPairs = hexFullSecret.match(/.{2}/g)!.join(" ");
		const spacedLine1 = `hex: ${spacedPairs.slice(0, 17)}\n`;
		const spacedRest = `${spacedPairs.slice(18)}\nDone.\n`;
		hold.reset();
		expect(hold.push(spacedLine1)).toBe("");
		const spacedPrefixOut = hold.push(spacedLine1 + spacedRest) + hold.finish(spacedLine1 + spacedRest);
		expect(spacedPrefixOut).not.toContain("54 4f 4b");
		expect(spacedPrefixOut).toBe(vinciMaskSecrets(spacedLine1 + spacedRest));

		// 6. END-only private key with shorter 12-char initial line and indented continuation line.
		hold.reset();
		const shortFirst = "MIIEpAIBAAKC\n";
		const indentedCont = "  ODkwMTIzNDU=\n";
		const endLine = "-----END PRIVATE KEY-----\n";
		expect(hold.push(shortFirst)).toBe("");
		expect(hold.push(shortFirst + indentedCont)).toBe("");
		const indentedEndOut =
			hold.push(shortFirst + indentedCont + endLine) + hold.finish(shortFirst + indentedCont + endLine);
		expect(indentedEndOut).not.toContain("MIIEpAIBAAKC");
		expect(indentedEndOut).not.toContain("ODkwMTIzNDU=");
		expect(indentedEndOut).toContain("‹redacted› -----END PRIVATE KEY-----");

		// 7. Cut finish ({ cut: true }) masks held END-only key body / cut secret runs with placeholder.
		hold.reset();
		const cutInput = "Intro\nMIIEpAIBAAKCAQEA1234567890abcdef\nODkwMTIzNDU=";
		expect(hold.push(cutInput)).toBe("Intro\n");
		const cutRest = hold.finish(cutInput, { cut: true });
		expect(cutRest).toBe("‹redacted›");
		expect(cutRest).not.toContain("MIIEpAIBAAKCAQEA1234567890abcdef");

		// 8. Non-prefix edit before emitted boundary masks mutated suffix safely.
		hold.reset();
		expect(hold.push("# Heading\n")).toBe("# Heading\n");
		const mutated = "password=supersecret123456\n";
		const mutatedOut = hold.push(mutated) + hold.finish(mutated);
		expect(mutatedOut).not.toContain("supersecret123456");

		// 9. Slash-containing base64 (ampqampqaGE/ampqampq) and 10-digit all-numeric ASCII hex (5041535357 = PASSW).
		const slashB64 = Buffer.from("jjjjjjha?jjjjjjghp_jjjjjjjjjjjjjjjjjjjj").toString("base64");
		const slashLine1 = `${slashB64.slice(0, 20)}\n`;
		const slashFull = `${slashLine1}${slashB64.slice(20)}\nDone.\n`;
		hold.reset();
		expect(hold.push(slashLine1)).toBe("");
		const slashOut = hold.push(slashFull) + hold.finish(slashFull);
		expect(slashOut).not.toContain(slashB64.slice(0, 20));
		expect(slashOut).toBe(vinciMaskSecrets(slashFull));

		const numericHex = Buffer.from("PASSWORD=zq8v3kxw2p9m1234").toString("hex");
		const numericHexLine1 = `${numericHex.slice(0, 10)}\n`;
		const numericHexFull = `${numericHexLine1}${numericHex.slice(10)}\nDone.\n`;
		hold.reset();
		expect(hold.push(numericHexLine1)).toBe("");
		const numericHexOut = hold.push(numericHexFull) + hold.finish(numericHexFull);
		expect(numericHexOut).not.toContain(numericHex.slice(0, 10));
		expect(numericHexOut).toBe(vinciMaskSecrets(numericHexFull));

		// 10. END-only continuation with mid-line spaces stays held until END.
		hold.reset();
		const midSpaced1 = "MIIEpAIBAAKCAQEA1234567890abcdef\n";
		const midSpaced2 = "ODkw MTIz NDU=\n";
		const midSpacedEnd = "-----END PRIVATE KEY-----\n";
		expect(hold.push(midSpaced1)).toBe("");
		expect(hold.push(midSpaced1 + midSpaced2)).toBe("");
		const midSpacedOut =
			hold.push(midSpaced1 + midSpaced2 + midSpacedEnd) + hold.finish(midSpaced1 + midSpaced2 + midSpacedEnd);
		expect(midSpacedOut).not.toContain("MIIEpAIBAAKCAQEA1234567890abcdef");
		expect(midSpacedOut).toContain("‹redacted› -----END PRIVATE KEY-----");

		// 11. Clobbered END inside BEGIN block keeps holding until real END.
		hold.reset();
		const clobberedSecret = "MIIEpAIBAAKCAQEA1234567890abcdef";
		let acc = "-----BEGIN RSA PRIVATE KEY-----\n";
		expect(hold.push(acc)).toBe("");
		acc += "password=-----END RSA PRIVATE KEY-----\n";
		expect(hold.push(acc)).toBe("");
		acc += `${clobberedSecret}\n`;
		expect(hold.push(acc)).toBe("");
		acc += "-----END RSA PRIVATE KEY-----\n";
		const flushed = hold.push(acc);
		expect(flushed).not.toContain(clobberedSecret);
		expect(flushed).toContain("‹redacted›");
		expect(hold.finish(acc)).toBe("");

		// 3. Spaced multi-line hex run is held until closed, then masked.
		hold.reset();
		const hexFull = Buffer.from("padding pad\nTOKEN=zq8v3kxw2p9m1234").toString("hex");
		const grouped = hexFull.match(/.{1,4}/g)!.join(" ");
		const mid = Math.floor(grouped.length / 2);
		const line1 = `${grouped.slice(0, mid).trimEnd()}\n`;
		const line2 = `${grouped.slice(mid).trimStart()}\n`;
		expect(hold.push(line1)).toBe("");
		expect(hold.push(line1 + line2)).toBe("");
		const spacedOut = hold.push(`${line1}${line2}Done.\n`) + hold.finish(`${line1}${line2}Done.\n`);
		expect(spacedOut).toBe(vinciMaskSecrets(`${line1}${line2}Done.\n`));
	});

	it("matches whole-text secret masking across 500 seeded mixed streams with headings, bullets, code, and secrets", () => {
		let seed = 209_2026;
		const rand = (n: number) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed % n;
		};
		const b64Secret = Buffer.from("padding pad\nTOKEN=zq8v3kxw2p9m1234").toString("base64");
		const hexSecret = Buffer.from("padding pad\nTOKEN=zq8v3kxw2p9m1234").toString("hex");
		const b64UrlSecret = Buffer.from("padding pad\nTOKEN=zq8v~~??w2p9m1").toString("base64url");
		const safeAtoms = [
			"# Section Heading\n",
			"- Unpunctuated bullet item\n",
			"  * Nested path packages/coding-agent/src/core/vinci-stream-mask\n",
			"const result = computeValue\n",
			"  const item_0 = computeValue_0\n",
			"\n",
			"Done.\n",
		];
		const secretAtoms = [
			{
				text: `-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----\n`,
				leak: "MIIEpAIBAAKCAQEA1234567890abcdef",
			},
			{ text: `${b64Secret.slice(0, 20)}\n${b64Secret.slice(20)}\n`, leak: b64Secret.slice(0, 20) },
			{ text: `${b64UrlSecret.slice(0, 24)}\n${b64UrlSecret.slice(24)}\n`, leak: b64UrlSecret.slice(0, 24) },
			{ text: `${hexSecret.slice(0, 24)}\n${hexSecret.slice(24)}\n`, leak: hexSecret.slice(0, 24) },
			{ text: "password:\nsupersecret123456\n", leak: "supersecret123456" },
			{ text: "Authorization:\nBearer \ntok_live_abcdefghijklmnop\n", leak: "tok_live_abcdefghijklmnop" },
			{ text: "token=<first\nsecond123456>\n", leak: "second123456" },
			{ text: `secret=${"$"}{FOO:-\ninnersecret123456}\n`, leak: "innersecret123456" },
			{ text: 'password="abc\\\nquotedsecret1234"\n', leak: "quotedsecret1234" },
			{ text: 'secret=os.getenv(\n  "MY_KEY"\n)\n.trim()\n', leak: "" },
		];

		for (let i = 0; i < 500; i++) {
			const parts: string[] = [];
			const leaks: string[] = [];
			const count = 3 + rand(5);
			for (let j = 0; j < count; j++) {
				if (rand(2) === 0) {
					parts.push(safeAtoms[rand(safeAtoms.length)]!);
				} else {
					const s = secretAtoms[rand(secretAtoms.length)]!;
					parts.push(s.text);
					if (s.leak) leaks.push(s.leak);
				}
			}
			const full = parts.join("");
			// Re-chunk into irregular boundaries (splitting inside lines and across boundaries).
			const hold = new VinciPlainStreamHold({ shouldMask: () => true });
			let acc = "";
			let streamed = "";
			let pos = 0;
			while (pos < full.length) {
				const step = 3 + rand(19);
				const nextPos = Math.min(full.length, pos + step);
				acc = full.slice(0, nextPos);
				const emitted = hold.push(acc);
				streamed += emitted;
				for (const leak of leaks) {
					expect(emitted, `case ${i}: leaked ${leak}`).not.toContain(leak);
				}
				pos = nextPos;
			}
			streamed += hold.finish(full);
			for (const leak of leaks) {
				expect(streamed, `case ${i}: final leaked ${leak}`).not.toContain(leak);
			}
			expect(streamed).not.toContain("\x1b");
		}
	});
});
