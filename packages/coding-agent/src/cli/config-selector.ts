/**
 * TUI config selector for `pi config` command
 */

import { stripVTControlCharacters } from "node:util";
import { ProcessTerminal, TUI } from "@earendil-works/pi-tui";
import { vinciPlainPresentation } from "../../../../vinci/extensions/lib/cli-presentation.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import {
	ConfigSelectorComponent,
	type PlainConfigItem,
	type ScopedResolvedPaths,
} from "../modes/interactive/components/config-selector.ts";
import { initTheme, stopThemeWatcher } from "../modes/interactive/theme/theme.ts";
import { VinciLines } from "./vinci-lines.ts";

export interface ConfigSelectorOptions {
	resolvedPaths: ScopedResolvedPaths;
	settingsManager: SettingsManager;
	cwd: string;
	agentDir: string;
	writeScope: "global" | "project";
	projectModeAvailable: boolean;
}

function sanitizePlainText(text: string): string {
	return stripVTControlCharacters(text).replace(/[\r\n\t]/g, " ");
}

// [vinci] Append-only config selector without TUI repaints or bracketed paste (#204).
export async function selectPlainConfig(options: ConfigSelectorOptions): Promise<void> {
	const selector = new ConfigSelectorComponent(
		options.resolvedPaths,
		options.settingsManager,
		options.cwd,
		options.agentDir,
		() => {},
		() => {},
		() => {},
		24,
		options.writeScope,
		options.projectModeAvailable,
	);
	const lines = new VinciLines();
	try {
		while (!lines.signal.aborted) {
			const scope = selector.getWriteScope();
			const title = scope === "project" ? "Project Local Resources" : "Global Resources";
			const items = selector.getPlainItems();
			lines.write(title);
			if (items.length === 0 && !options.projectModeAvailable) {
				lines.write("No resources found");
				return;
			}
			type ConfigChoice =
				| { kind: "item"; item: PlainConfigItem; cleanName: string; label: string }
				| { kind: "switch"; label: string };
			const entries: ConfigChoice[] = items.map((item) => {
				const cleanName = sanitizePlainText(item.displayName);
				const readOnlySuffix = item.editable ? "" : " (read-only)";
				const label = sanitizePlainText(
					`[${item.stateLabel}] ${item.groupLabel} / ${item.resourceTypeLabel}: ${item.displayName}${readOnlySuffix}`,
				);
				return { kind: "item", item, cleanName, label };
			});
			if (options.projectModeAvailable) {
				entries.push({
					kind: "switch",
					label: scope === "project" ? "Switch to Global Resources" : "Switch to Project Local Resources",
				});
			}
			lines.write(entries.map((entry, index) => `  ${index + 1}. ${entry.label}`).join("\n"));

			while (!lines.signal.aborted) {
				const answer = await lines.ask("Choice (Enter closes): ");
				const trimmed = answer?.trim();
				if (answer === undefined || !trimmed) return;
				const choice = /^\d+$/.test(trimmed) ? entries[Number(trimmed) - 1] : undefined;
				if (!choice) {
					lines.write("Enter one of the displayed choice numbers.");
					continue;
				}
				if (choice.kind === "switch") {
					selector.toggleWriteScope();
					break;
				}
				if (!choice.item.editable) {
					lines.write("This item is read-only in Global Resources.");
					continue;
				}
				const updated = choice.item.toggle();
				if (updated) {
					await options.settingsManager.flush();
					lines.write(`${choice.cleanName}: ${updated.stateLabel}`);
				}
			}
		}
	} finally {
		lines.close();
	}
}

/** Show TUI config selector and return when closed */
export async function selectConfig(options: ConfigSelectorOptions): Promise<void> {
	// [vinci] Use append-only numbered lines under plain / screen-reader presentation (#204).
	if (process.env.VINCI_CODE === "1" && vinciPlainPresentation()) {
		await selectPlainConfig(options);
		return;
	}

	// Initialize theme before showing TUI
	initTheme(options.settingsManager.getTheme(), true);

	return new Promise((resolve) => {
		const ui = new TUI(new ProcessTerminal());
		let resolved = false;

		const selector = new ConfigSelectorComponent(
			options.resolvedPaths,
			options.settingsManager,
			options.cwd,
			options.agentDir,
			() => {
				if (!resolved) {
					resolved = true;
					ui.stop();
					stopThemeWatcher();
					resolve();
				}
			},
			() => {
				ui.stop();
				stopThemeWatcher();
				process.exit(0);
			},
			() => ui.requestRender(),
			ui.terminal.rows,
			options.writeScope,
			options.projectModeAvailable,
		);

		ui.addChild(selector);
		ui.setFocus(selector.getResourceList());
		ui.start();
	});
}
