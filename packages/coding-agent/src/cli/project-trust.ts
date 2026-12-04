import chalk from "chalk";
import { vinciPlainPresentation } from "../../../../vinci/extensions/lib/cli-presentation.ts";
import type { ProjectTrustContext } from "../core/extensions/types.ts";
import type { AppMode } from "../core/project-trust.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { showStartupInput, showStartupSelector } from "./startup-ui.ts";
import { inputVinciPlain, selectVinciPlain } from "./vinci-lines.ts";

/** [vinci] Open project-trust and Yes/No selectors on their non-saving option so bare Enter never saves. */
export function resolveProjectTrustSelectInitialIndex(options: readonly string[]): number {
	for (const preferred of ["Do not trust (this session only)", "Do not trust", "No"]) {
		const idx = options.indexOf(preferred);
		if (idx >= 0) return idx;
	}
	return 0;
}

export function createProjectTrustContext(options: {
	cwd: string;
	mode: AppMode;
	settingsManager: SettingsManager;
	hasUI: boolean;
}): ProjectTrustContext {
	const plain = process.env.VINCI_CODE === "1" && vinciPlainPresentation();
	return {
		cwd: options.cwd,
		mode: options.mode === "interactive" ? "tui" : options.mode,
		hasUI: options.hasUI,
		ui: {
			select: async (title, selectOptions) => {
				if (!options.hasUI) {
					return undefined;
				}
				if (options.mode !== "interactive") {
					return undefined;
				}
				if (plain) return selectVinciPlain(title, selectOptions);
				return showStartupSelector(
					options.settingsManager,
					title,
					selectOptions.map((option) => ({ label: option, value: option })),
					{ initialIndex: resolveProjectTrustSelectInitialIndex(selectOptions) },
				);
			},
			confirm: async (title, message) => {
				if (!options.hasUI) {
					return false;
				}
				if (options.mode !== "interactive") {
					return false;
				}
				if (plain) return (await selectVinciPlain(`${title}\n${message}`, ["Yes", "No"])) === "Yes";
				return (
					(await showStartupSelector(
						options.settingsManager,
						`${title}\n${message}`,
						[
							{ label: "Yes", value: true },
							{ label: "No", value: false },
						],
						{ initialIndex: 1 },
					)) ?? false
				);
			},
			input: async (title, placeholder) => {
				if (!options.hasUI) {
					return undefined;
				}
				if (options.mode !== "interactive") {
					return undefined;
				}
				if (plain) return inputVinciPlain(title);
				return showStartupInput(options.settingsManager, title, placeholder);
			},
			notify: (message, type = "info") => {
				if (options.mode !== "interactive") {
					const color = type === "error" ? chalk.red : type === "warning" ? chalk.yellow : chalk.cyan;
					console.error(color(message));
				}
			},
		},
	};
}
