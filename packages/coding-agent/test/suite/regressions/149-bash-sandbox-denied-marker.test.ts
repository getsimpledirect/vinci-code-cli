import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	BashExecutionError,
	type BashOperations,
	createBashTool,
	createLocalBashOperations,
} from "../../../src/core/tools/bash.ts";
import { vinciSandboxPlan, vinciSandboxWrap } from "../../../src/core/vinci-sandbox.ts";

describe("issue #149: bash tool structured sandboxDenied marker", () => {
	let root = "";
	let projectDir = "";
	let outsideDir = "";
	let prevVinciCode: string | undefined;
	let prevNoSandbox: string | undefined;

	beforeAll(() => {
		prevVinciCode = process.env.VINCI_CODE;
		prevNoSandbox = process.env.VINCI_NO_SANDBOX;
		root = realpathSync(mkdtempSync(join(tmpdir(), "vinci-149-")));
		projectDir = join(root, "project");
		outsideDir = join(root, "outside");
		mkdirSync(projectDir);
		mkdirSync(outsideDir);
	});

	afterAll(() => {
		if (prevVinciCode === undefined) delete process.env.VINCI_CODE;
		else process.env.VINCI_CODE = prevVinciCode;
		if (prevNoSandbox === undefined) delete process.env.VINCI_NO_SANDBOX;
		else process.env.VINCI_NO_SANDBOX = prevNoSandbox;
		if (root) rmSync(root, { recursive: true, force: true });
	});

	test("BashExecutionError preserves structured details via custom BashOperations", async () => {
		const startupOps: BashOperations = {
			exec: async () => ({ exitCode: 71, sandboxDenied: true, sandboxDenialReason: "startup" }),
		};
		const startupBash = createBashTool(projectDir, { operations: startupOps });
		let startupErr: unknown;
		try {
			await startupBash.execute("t1", { command: "echo hi" });
		} catch (error) {
			startupErr = error;
		}
		expect(startupErr).toBeInstanceOf(BashExecutionError);
		expect((startupErr as BashExecutionError).details).toEqual({
			sandboxDenied: true,
			sandboxDenialReason: "startup",
		});

		const ordinaryOps: BashOperations = {
			exec: async (_cmd, _cwd, { onData }) => {
				onData(Buffer.from("/bin/bash: fake.txt: Operation not permitted\n"));
				return { exitCode: 1, sandboxDenied: false };
			},
		};
		const ordinaryBash = createBashTool(projectDir, { operations: ordinaryOps });
		let ordinaryErr: unknown;
		try {
			await ordinaryBash.execute("t2", { command: "exit 1" });
		} catch (error) {
			ordinaryErr = error;
		}
		expect(ordinaryErr).toBeInstanceOf(BashExecutionError);
		expect((ordinaryErr as BashExecutionError).details).toEqual({
			sandboxDenied: false,
		});
	});

	test("vinciSandboxPlan emits startup token and Seatbelt denial marker when requested while vinciSandboxWrap stays unchanged", () => {
		process.env.VINCI_CODE = "1";
		delete process.env.VINCI_NO_SANDBOX;
		const plain = vinciSandboxWrap("printf ok", projectDir);
		const planned = vinciSandboxPlan("printf ok", projectDir, undefined, {
			trackStartup: true,
			trackDenials: true,
		});
		expect(planned.startupToken).toMatch(/^[a-f0-9]{32}$/);
		expect(planned.command).toContain(planned.startupToken!);
		if (process.platform === "darwin") {
			expect(planned.backend).toBe("seatbelt");
			expect(planned.denialMarker).toMatch(/^vinci-deny-[a-f0-9]{32}$/);
			expect(planned.command).toContain(`(with message "${planned.denialMarker}")`);
			expect(plain).not.toContain("(with message ");
		}
	});

	test.skipIf(process.platform !== "darwin")(
		"real macOS Seatbelt sandbox sets sandboxDenied=true on kernel policy denial and false on ordinary/spoofed exit",
		async () => {
			process.env.VINCI_CODE = "1";
			delete process.env.VINCI_NO_SANDBOX;
			const bash = createBashTool(projectDir);

			// 1. Real policy denial writing outside workspace -> sandboxDenied: true, reason: "policy"
			let deniedErr: unknown;
			try {
				await bash.execute("real-deny", { command: `echo blocked > '${join(outsideDir, "denied.txt")}'` });
			} catch (error) {
				deniedErr = error;
			}
			expect(deniedErr).toBeInstanceOf(BashExecutionError);
			expect((deniedErr as BashExecutionError).details?.sandboxDenied).toBe(true);
			expect((deniedErr as BashExecutionError).details?.sandboxDenialReason).toBe("policy");

			// 2. Ordinary exit 1 -> sandboxDenied: false
			let ordinaryErr: unknown;
			try {
				await bash.execute("ordinary-exit", { command: "exit 1" });
			} catch (error) {
				ordinaryErr = error;
			}
			expect(ordinaryErr).toBeInstanceOf(BashExecutionError);
			expect((ordinaryErr as BashExecutionError).details?.sandboxDenied).toBe(false);
			expect((ordinaryErr as BashExecutionError).details?.sandboxDenialReason).toBeUndefined();

			// 3. Spoofed stderr line + exit 1 -> sandboxDenied: false (not fooled by output text!)
			let spoofErr: unknown;
			try {
				await bash.execute("spoof-exit", {
					command: 'echo "/bin/bash: requested.txt: Operation not permitted" >&2; exit 1',
				});
			} catch (error) {
				spoofErr = error;
			}
			expect(spoofErr).toBeInstanceOf(BashExecutionError);
			expect((spoofErr as BashExecutionError).details?.sandboxDenied).toBe(false);

			// 4. Non-bash custom shell (zsh) outside-workspace write -> sandboxDenied: true, reason: "policy"
			if (existsSync("/bin/zsh")) {
				const zshBash = createBashTool(projectDir, { shellPath: "/bin/zsh" });
				let zshErr: unknown;
				try {
					await zshBash.execute("zsh-deny", { command: `echo blocked > '${join(outsideDir, "zsh-denied.txt")}'` });
				} catch (error) {
					zshErr = error;
				}
				expect(zshErr).toBeInstanceOf(BashExecutionError);
				expect((zshErr as BashExecutionError).details?.sandboxDenied).toBe(true);
				expect((zshErr as BashExecutionError).details?.sandboxDenialReason).toBe("policy");
			}
		},
	);

	test("createLocalBashOperations detects real FD 3 startup failures vs started non-zero exits", async () => {
		delete process.env.VINCI_CODE;
		delete process.env.VINCI_NO_SANDBOX;
		const localOps = createLocalBashOperations();

		const missingTokenResult = await localOps.exec("exit 71", projectDir, {
			onData() {},
			sandbox: { command: "exit 71", backend: "seatbelt", startupToken: "vinci-start-expected" },
		});
		expect(missingTokenResult).toEqual({
			exitCode: 71,
			sandboxDenied: true,
			sandboxDenialReason: "startup",
		});

		const startedResult = await localOps.exec(
			'printf "%s\\n" "vinci-start-expected" >&3 2>/dev/null; exec 3>&-; exit 1',
			projectDir,
			{
				onData() {},
				sandbox: { command: "started", backend: "seatbelt", startupToken: "vinci-start-expected" },
			},
		);
		expect(startedResult).toEqual({ exitCode: 1 });
	});

	test.skipIf(process.platform !== "darwin")(
		"real macOS Seatbelt monitor handles denial storms, startup failure, and rapid sequential checks",
		async () => {
			process.env.VINCI_CODE = "1";
			delete process.env.VINCI_NO_SANDBOX;
			const bash = createBashTool(projectDir);
			const localOps = createLocalBashOperations();

			// 1. Real Seatbelt startup failure (invalid profile causes sandbox-exec to exit before FD 3 write)
			const startupRes = await localOps.exec(
				'/usr/bin/sandbox-exec -p "(invalid-profile" /bin/sh -c \'printf "%s\\n" "tok-start" >&3; exit 0\'',
				projectDir,
				{
					onData() {},
					sandbox: {
						command: "invalid-sandbox-exec",
						backend: "seatbelt",
						startupToken: "tok-start",
						denialMarker: `vinci-deny-${"0".repeat(32)}`,
					},
				},
			);
			expect(startupRes.sandboxDenied).toBe(true);
			expect(startupRes.sandboxDenialReason).toBe("startup");
			expect(startupRes.exitCode).not.toBe(0);

			// 2. Denial storm (>1,500 denied writes) must not overflow log buffers
			let stormErr: unknown;
			try {
				await bash.execute("storm", {
					command: `i=0; while [ $i -lt 1500 ]; do : > '${join(outsideDir, "storm.txt")}' 2>/dev/null; i=$((i+1)); done; exit 1`,
				});
			} catch (error) {
				stormErr = error;
			}
			expect(stormErr).toBeInstanceOf(BashExecutionError);
			expect((stormErr as BashExecutionError).details?.sandboxDenied).toBe(true);
			expect((stormErr as BashExecutionError).details?.sandboxDenialReason).toBe("policy");

			// 3. Rapid sequential denied + ordinary exit checks must never race
			for (let i = 0; i < 5; i++) {
				let dErr: unknown;
				try {
					await bash.execute(`seq-deny-${i}`, {
						command: `echo x > '${join(outsideDir, `seq-${i}.txt`)}'`,
					});
				} catch (error) {
					dErr = error;
				}
				expect((dErr as BashExecutionError).details?.sandboxDenied).toBe(true);
				expect((dErr as BashExecutionError).details?.sandboxDenialReason).toBe("policy");

				let oErr: unknown;
				try {
					await bash.execute(`seq-ok-${i}`, { command: "exit 1" });
				} catch (error) {
					oErr = error;
				}
				expect((oErr as BashExecutionError).details?.sandboxDenied).toBe(false);
			}
		},
		30_000,
	);
});
