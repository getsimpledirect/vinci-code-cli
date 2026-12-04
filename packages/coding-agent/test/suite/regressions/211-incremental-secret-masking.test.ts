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
		["trailing dotted password before equals across newline", ["password.\n", "=secret123456\n"]],
		["trailing dotted Authorization before colon across newline", ["Authorization.\n", ": secret123456\n"]],
		["trailing dotted Token before equals across newline", ["Token.\n", "=secret123456\n"]],
		["trailing dotted api-key before colon across newline", ["api-key.\n", ": secret123456\n"]],
		["trailing dotted pwd before equals across newline", ["pwd.\n", "=secret123456\n"]],
		["trailing nested dotted secret before equals across newline", ["x.secret.\n", "=secret123456\n"]],
		["trailing dotted key followed by ordinary prose settles", ["password.\n", "ok.\n", "next=1\n"]],
		[
			"long delimited env lookup exceeding 256-char bound does not stay locked as interp",
			[`password=os.getenv("${"$"}{FOO:-${"x".repeat(120)}`, `${"y".repeat(200)}\nHello world after 256 limit!`],
		],
		[
			"long quoted assignment containing ${ before newline does not stay locked as interp",
			[`password="abc ${"$"}{FOO:-${"x".repeat(120)}`, "\nHello world!"],
		],
		[
			"long unquoted word containing ${ before newline does not stay locked as interp",
			[`password=abc${"$"}{FOO:-${"x".repeat(120)}`, "\nHello world!"],
		],
		[
			"long unclosed angle containing ${ before newline does not stay locked as interp",
			[`password=<${"$"}{FOO:-${"x".repeat(120)}`, "\nHello world!"],
		],
		[
			"open angle followed by later ${ and => closes cleanly without stale interp cache",
			[
				`short\n\npassword=<abc\nshort\nc2stYW50LTEyMzQ1Njc4OTAxMjM0NTY3\npassword=${"$"}{A:-\n736b2d616e742d31323334\npassword=${"$"}{A:-\n"password"\n736b2d616e742d31323334\n`,
				"secret_ => secret123456\n",
			],
		],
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
			"password.",
			"password.\n",
			"password = ",
			"  const item_0 = computeValue_0\n",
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

	test("achieves O(N) work across code lines, repeated password keys, unclosed PEM, unclosed angle, and unclosed interpolation", () => {
		// 1. 800 code lines ending in identifier characters
		const codeMasker = new VinciIncrementalMasker();
		let codeAcc = "";
		for (let i = 0; i < 800; i++) {
			const chunk = `  const item_${i} = computeValue_${i}\n`;
			codeAcc += chunk;
			codeMasker.mask(codeAcc);
		}
		expect(codeMasker.mask(codeAcc)).toBe(vinciMaskSecrets(codeAcc));
		expect(codeMasker.maskedChars).toBeLessThan(2.5 * codeAcc.length);

		// 2. 800 repeated `password"\n` lines (both single cutPoint and streamed)
		const pwdMasker = new VinciIncrementalMasker();
		let pwdAcc = "";
		for (let i = 0; i < 800; i++) {
			pwdAcc += 'password"\n';
			pwdMasker.mask(pwdAcc);
		}
		expect(vinciMaskCutPoint(pwdAcc)).toBe(pwdAcc.length - 'password"\n'.length);
		expect(pwdMasker.mask(pwdAcc)).toBe(vinciMaskSecrets(pwdAcc));
		expect(pwdMasker.maskedChars).toBeLessThan(2.5 * pwdAcc.length);

		// 3. 800 chunks inside unclosed PEM, then closed
		const pemMasker = new VinciIncrementalMasker();
		let pemAcc = "Header.\n-----BEGIN RSA PRIVATE KEY-----\n";
		pemMasker.mask(pemAcc);
		for (let i = 0; i < 800; i++) {
			pemAcc += `MIIEpAIBAAKCAQEA${String(i).padStart(4, "0")}abcdef1234567890abcdef1234567890\n`;
			pemMasker.mask(pemAcc);
		}
		expect(pemMasker.mask(pemAcc)).toBe(vinciMaskSecrets(pemAcc));
		expect(pemMasker.maskedChars).toBeLessThan(0.2 * pemAcc.length);
		const pemClosed = `${pemAcc}-----END RSA PRIVATE KEY-----\nDone.\n`;
		expect(pemMasker.mask(pemClosed)).toBe(vinciMaskSecrets(pemClosed));

		// 4. 800 chunks inside unclosed angle value, then closed
		const angleMasker = new VinciIncrementalMasker();
		let angleAcc = "password=<start\n";
		angleMasker.mask(angleAcc);
		for (let i = 0; i < 800; i++) {
			angleAcc += `Line ${i}: normal explanation text with punctuation.\n`;
			angleMasker.mask(angleAcc);
		}
		expect(angleMasker.mask(angleAcc)).toBe(vinciMaskSecrets(angleAcc));
		expect(angleMasker.maskedChars).toBeLessThan(2.5 * angleAcc.length);
		const angleClosed = `${angleAcc}>\nDone.\n`;
		expect(angleMasker.mask(angleClosed)).toBe(vinciMaskSecrets(angleClosed));

		// 5. 800 chunks inside unclosed `${...}` interpolation, then closed
		const interpMasker = new VinciIncrementalMasker();
		let interpAcc = `password=${"$"}{FOO:-\n`;
		interpMasker.mask(interpAcc);
		for (let i = 0; i < 800; i++) {
			interpAcc += `line_${i}_payload_still_inside_interp\n`;
			interpMasker.mask(interpAcc);
		}
		expect(interpMasker.mask(interpAcc)).toBe(vinciMaskSecrets(interpAcc));
		expect(interpMasker.maskedChars).toBeLessThan(0.2 * interpAcc.length);
		const interpClosed = `${interpAcc}}\nDone.\n`;
		expect(interpMasker.mask(interpClosed)).toBe(vinciMaskSecrets(interpClosed));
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
