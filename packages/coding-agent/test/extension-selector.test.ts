import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { resolveProjectTrustSelectInitialIndex } from "../src/cli/project-trust.ts";
import { getProjectTrustOptions } from "../src/core/trust-manager.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("ExtensionSelectorComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("adds a width-safe Vinci accent gutter and moves the solid selection bar", () => {
		const previousVinciCode = process.env.VINCI_CODE;
		process.env.VINCI_CODE = "1";
		try {
			const selector = new ExtensionSelectorComponent(
				"Build this?",
				["Yes", "No"],
				() => {},
				() => {},
			);
			const initialLines = selector.render(24);
			expect(initialLines.every((line) => visibleWidth(line) <= 24)).toBe(true);
			expect(initialLines.map(stripAnsi).some((line) => line.includes("▌") && line.includes("→ Yes"))).toBe(true);
			for (const width of [0, 1, 2]) {
				expect(selector.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
			}

			selector.handleInput("j");
			const movedLines = selector.render(24).map(stripAnsi);
			expect(movedLines.some((line) => line.includes("▌") && line.includes("→ No"))).toBe(true);
			expect(movedLines.every((line) => line.startsWith("▎") || line.startsWith("▌"))).toBe(true);
		} finally {
			if (previousVinciCode === undefined) delete process.env.VINCI_CODE;
			else process.env.VINCI_CODE = previousVinciCode;
		}
	});

	it("leaves the upstream selector gutter unchanged", () => {
		const previousVinciCode = process.env.VINCI_CODE;
		delete process.env.VINCI_CODE;
		try {
			const selector = new ExtensionSelectorComponent(
				"Build this?",
				["Yes", "No"],
				() => {},
				() => {},
			);
			const output = selector.render(24).map(stripAnsi).join("\n");
			expect(output).not.toContain("▎");
			expect(output).not.toContain("▌");
			expect(output).toContain("→ Yes");
		} finally {
			if (previousVinciCode === undefined) delete process.env.VINCI_CODE;
			else process.env.VINCI_CODE = previousVinciCode;
		}
	});

	it("opens on initialIndex when provided so saving selectors default to a non-saving option (#208)", () => {
		const onSelect = vi.fn();
		const selector = new ExtensionSelectorComponent(
			"Other providers are off.",
			["Enable other providers", "Cancel"],
			onSelect,
			() => {},
			{ initialIndex: 1 },
		);

		expect(stripAnsi(selector.render(80).join("\n"))).toContain("→ Cancel");
		selector.handleInput("\n");
		expect(onSelect).toHaveBeenCalledWith("Cancel");

		onSelect.mockClear();
		selector.handleInput("k");
		selector.handleInput("\n");
		expect(onSelect).toHaveBeenCalledWith("Enable other providers");
	});

	it("opens startup project-trust and Yes/No confirm selectors on their non-saving option (#208)", () => {
		const trustOptions = getProjectTrustOptions("/tmp/project-trust-test", { includeSessionOnly: true });
		const labels = trustOptions.map((o) => o.label);
		const trustIdx = resolveProjectTrustSelectInitialIndex(labels);
		expect(trustOptions[trustIdx]?.label).toBe("Do not trust (this session only)");
		expect(trustOptions[trustIdx]?.updates).toEqual([]);
		expect(trustOptions[trustIdx]?.trusted).toBe(false);

		const trustSelected = vi.fn();
		const trustSelector = new ExtensionSelectorComponent("Trust project folder?", labels, trustSelected, () => {}, {
			initialIndex: trustIdx,
		});
		trustSelector.handleInput("\n");
		expect(trustSelected).toHaveBeenCalledWith("Do not trust (this session only)");

		const confirmSelected = vi.fn();
		const confirmSelector = new ExtensionSelectorComponent("Confirm?", ["Yes", "No"], confirmSelected, () => {}, {
			initialIndex: resolveProjectTrustSelectInitialIndex(["Yes", "No"]),
		});
		confirmSelector.handleInput("\n");
		expect(confirmSelected).toHaveBeenCalledWith("No");
	});

	it("sanitizes NaN, out-of-range initialIndex values, and empty options safely (#208)", () => {
		const onNanSelect = vi.fn();
		const nanSelector = new ExtensionSelectorComponent("Confirm?", ["Yes", "No"], onNanSelect, () => {}, {
			initialIndex: Number.NaN,
		});
		expect(stripAnsi(nanSelector.render(80).join("\n"))).toContain("→ Yes");
		nanSelector.handleInput("j");
		expect(stripAnsi(nanSelector.render(80).join("\n"))).toContain("→ No");
		nanSelector.handleInput("k");
		expect(stripAnsi(nanSelector.render(80).join("\n"))).toContain("→ Yes");
		nanSelector.handleInput("j");
		nanSelector.handleInput("\n");
		expect(onNanSelect).toHaveBeenCalledWith("No");

		const onNegSelect = vi.fn();
		const negSelector = new ExtensionSelectorComponent("Confirm?", ["Yes", "No"], onNegSelect, () => {}, {
			initialIndex: -5,
		});
		negSelector.handleInput("\n");
		expect(onNegSelect).toHaveBeenCalledWith("Yes");

		const onHighSelect = vi.fn();
		const highSelector = new ExtensionSelectorComponent("Confirm?", ["Yes", "No"], onHighSelect, () => {}, {
			initialIndex: 99,
		});
		highSelector.handleInput("\n");
		expect(onHighSelect).toHaveBeenCalledWith("No");

		const onEmptySelect = vi.fn();
		const emptySelector = new ExtensionSelectorComponent("Empty?", [], onEmptySelect, () => {}, {
			initialIndex: 1,
		});
		expect(() => emptySelector.render(80)).not.toThrow();
		expect(() => emptySelector.handleInput("\n")).not.toThrow();
		expect(onEmptySelect).not.toHaveBeenCalled();
	});
});
