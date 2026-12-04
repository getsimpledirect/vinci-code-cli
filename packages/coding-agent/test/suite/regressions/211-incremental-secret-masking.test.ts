import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vitest";
import { vinciMaskSecrets } from "../../../src/core/vinci-mask-secrets.ts";
import {
	VinciIncrementalMasker,
	VinciStreamMask,
	vinciMaskCutPoint,
	vinciMaskStreamJson,
} from "../../../src/core/vinci-stream-mask.ts";

describe("issue #211: incremental secret masking for long streamed answers", () => {
	test.each([
		[
			"PEM BEGIN...END",
			[
				"Header.\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA",
				"123456\n-----END RSA PRIVATE KEY-----\nDone.\n",
			],
		],
		[
			"clobbered END inside BEGIN block",
			[
				"-----BEGIN RSA PRIVATE KEY-----\nHello world.\npassword=",
				"-----END RSA PRIVATE KEY-----\nsk-ant-api03-1234567890abcdefghij\n",
			],
		],
		[
			"END-only private key with leading base64 and spaces",
			["   MIIEpAIBAAKCAQEA1234567890abcdef\n", "-----END PRIVATE KEY-----\n"],
		],
		["multi-line standard base64 encoded secret", ["c2stYW50LTEyMzQ1Njc4OTAxMjM0NTY3\n", "ODkwMTIzNDU=\nDone.\n"]],
		[
			"multi-line url-safe base64 and hex encoded secret",
			["c2stYW50X3Rlc3RfMTIzNDU2Nzg5MDEy\nMzQ1\n", "736b2d616e742d313233343536373839\n30\n"],
		],
		["multi-line nested interpolation", [`password=${"$"}{OUTER:-`, `inner_${"$"}{INNER:-secret123456}}"\n`]],
		["backslash-continued quoted assignment", ['password="abc\\\n', 'secret123456"\n']],
		["angle-bracket secret across lines", ["token=<first\n", "second123456>\nok\n"]],
		["delimited env lookup with chained call", ['secret=os.getenv(\n  "MY_KEY"\n)\n', ".trim()\nok\n"]],
		["Bearer/Authorization schemes across newline", ["Authorization:\nBearer ", "tok_live_abcdefghijklmnop\n"]],
		["trailing unquoted assignment colon across newline", ["password:\n", "supersecret123456\n"]],
		["trailing quoted key before colon across newline", ['"password"\n', ": supersecret123456\n"]],
		["trailing bare key alias before colon across newline", ['"key"\n', ": supersecret123456\n"]],
		["URL credentials across chunks", ["https://user:", "pass123456@example.com/path\n"]],
		[
			"mid-stream ANSI escape falls back cleanly to exact whole-string mask",
			["Intro line.\n", "\x1b[32msk-ant-api03-1234567890abcdefghij\x1b[0m\nOutro.\n"],
		],
		["mid-stream CRLF and zero-width char fall back cleanly", ["Intro.\r\n", "password=sec\u200bret123456\n"]],
	])("incremental equals whole-text masking: %s", (_label, chunks) => {
		const cumMasker = new VinciIncrementalMasker();
		const appendMasker = new VinciIncrementalMasker();
		let accumulated = "";
		for (const chunk of chunks) {
			accumulated += chunk;
			const expected = vinciMaskSecrets(accumulated);
			expect(cumMasker.mask(accumulated)).toBe(expected);
			expect(appendMasker.append(chunk)).toBe(expected);
		}
		expect(cumMasker.mask(accumulated)).toBe(vinciMaskSecrets(accumulated));
	});

	test("resets cleanly on non-prefix edits and handles empty inputs", () => {
		const masker = new VinciIncrementalMasker();
		const prefix = "Settled safe paragraph.\n";
		const first = `${prefix}token=secret_one_123456\n`;
		expect(masker.mask(first)).toBe(vinciMaskSecrets(first));
		expect(masker.settledLength).toBeGreaterThanOrEqual(prefix.length);

		const edited = "Edited prefix token=secret_two_123456\n";
		expect(masker.mask(edited)).toBe(vinciMaskSecrets(edited));
		expect(masker.mask("")).toBe("");
		expect(masker.settledLength).toBe(0);
	});

	test("seeded fuzz across 2,000 multi-chunk streams matches whole-text masking at every chunk", () => {
		let seed = 211_2026;
		const rand = (n: number) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed % n;
		};
		const atoms = [
			"Hello world.\n",
			"Done!\n",
			"ok;\n",
			"password=",
			"password:",
			"password = ",
			'"password"',
			'"key"',
			'"key":',
			"Authorization:",
			"Authorization: ",
			"Bearer ",
			"Basic ",
			"Token ",
			'"abc\\\n',
			'"abc"\n',
			"'xyz\\\n",
			"supersecret123456\n",
			`${"$"}{FOO:-`,
			`${"$"}{password:-`,
			`${"$"}{BAR}\n`,
			"}\n",
			"<",
			"my-secret-val>\n",
			"os.getenv(\n",
			"process.env[\n",
			'"MY_KEY")\n',
			'"MY_KEY"]\n',
			".trim()\n",
			"-----BEGIN RSA PRIVATE KEY-----\n",
			"-----END RSA PRIVATE KEY-----\n",
			"MIIEpAIBAAKCAQEA1234567890abcdef\n",
			"   \n",
			"\n",
			": supersecret123456\n",
			"= supersecret123456\n",
			"sk-ant-api03-1234567890abcdefghij\n",
			"https://user:pass123@example.com/path\n",
			"c2stYW50LTEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU=\n",
		];

		for (let i = 0; i < 2000; i++) {
			const chunkCount = 2 + rand(6);
			const chunks: string[] = [];
			for (let j = 0; j < chunkCount; j++) {
				let chunk = "";
				const pieces = 1 + rand(3);
				for (let k = 0; k < pieces; k++) chunk += atoms[rand(atoms.length)];
				chunks.push(chunk);
			}
			const masker = new VinciIncrementalMasker();
			const appender = new VinciIncrementalMasker();
			let acc = "";
			for (const chunk of chunks) {
				acc += chunk;
				const whole = vinciMaskSecrets(acc);
				expect(masker.mask(acc)).toBe(whole);
				expect(appender.append(chunk)).toBe(whole);
			}
			const cut = vinciMaskCutPoint(acc);
			expect(cut).toBeGreaterThanOrEqual(0);
			expect(cut).toBeLessThanOrEqual(acc.length);
		}
	});

	test("achieves O(N) total masked characters over 800 streamed chunks (~56 KB)", () => {
		const line = "Here is a normal explanation line with code foo(bar) and punctuation.\n";
		const chunks = 800;
		const expectedText = line.repeat(chunks);

		const cumMasker = new VinciIncrementalMasker();
		const appendMasker = new VinciIncrementalMasker();
		let acc = "";
		for (let i = 0; i < chunks; i++) {
			acc += line;
			cumMasker.mask(acc);
			appendMasker.append(line);
		}
		expect(cumMasker.mask(acc)).toBe(vinciMaskSecrets(expectedText));
		expect(appendMasker.append("")).toBe(vinciMaskSecrets(expectedText));
		expect(cumMasker.maskedChars).toBeLessThan(2.5 * expectedText.length);
		expect(appendMasker.maskedChars).toBeLessThan(2.5 * expectedText.length);
	});

	test("AssistantMessageComponent incremental rendering matches single-shot rendering under VINCI_CODE=1", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.resetModules();
		try {
			const { AssistantMessageComponent } = await import(
				"../../../src/modes/interactive/components/assistant-message.ts"
			);
			const chunks = [
				"Intro sentence with punctuation.\n\n",
				"Here is a key split across chunks:\npassword:\n",
				"supersecret123456\n\n",
				...Array.from({ length: 197 }, (_v, idx) => `Line ${idx}: explanation with foo(bar).\n`),
			];
			const streamingComp = new AssistantMessageComponent(undefined, false);
			let text = "";
			for (const chunk of chunks) {
				text += chunk;
				const msg: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text }],
					api: "openai-completions",
					provider: "vinci",
					model: "vinci-fort",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 0,
				};
				streamingComp.updateContent(msg);
			}
			const finalMsg: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text }],
				api: "openai-completions",
				provider: "vinci",
				model: "vinci-fort",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 0,
			};
			const singleShotComp = new AssistantMessageComponent(finalMsg, false);
			expect(streamingComp.render(100)).toEqual(singleShotComp.render(100));
			expect(streamingComp.render(100).join("\n")).not.toContain("supersecret123456");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("JSON/RPC VinciStreamMask memoizes released blocks for O(1) snapshot reuse while preserving secret parent masking", () => {
		const line = "Safe reasoning line with punctuation.\n";
		const thinking = `${line.repeat(300)}password=think_secret_123456\n`;
		const sm = new VinciStreamMask();
		const message: Record<string, unknown> = {
			role: "assistant",
			content: [{ type: "thinking", thinking }],
		};

		const endThinking = sm.process({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: thinking, partial: message },
		});
		for (const out of endThinking) {
			const fresh = structuredClone(out);
			expect(vinciMaskStreamJson(out)).toEqual(vinciMaskStreamJson(fresh));
		}

		(message.content as Array<Record<string, unknown>>).push({ type: "text", text: "" });
		const t0 = performance.now();
		for (let i = 0; i < 400; i++) {
			const textBlock = (message.content as Array<Record<string, unknown>>)[1];
			textBlock.text = `${textBlock.text}${line}`;
			const outs = sm.process({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: line, partial: message },
			});
			for (const out of outs) {
				const masked = vinciMaskStreamJson(out) as Record<string, unknown>;
				if (i === 399) {
					const fresh = JSON.parse(JSON.stringify(out));
					expect(masked).toEqual(vinciMaskStreamJson(fresh));
				}
			}
		}
		const elapsedMs = performance.now() - t0;
		expect(elapsedMs).toBeLessThan(1000);

		// Secret ancestor context must still mask cached block objects if nested under a secret property
		const secretParent = vinciMaskStreamJson({ apiKey: (sm as unknown as { snapshot: unknown }).snapshot }) as {
			apiKey: { content: Array<{ thinking?: string }> };
		};
		expect(secretParent.apiKey.content[0].thinking).not.toContain("Safe reasoning line");
	});
});
