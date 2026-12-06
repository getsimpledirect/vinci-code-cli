/**
 * Session selectors for the --resume flag
 */

import { stripVTControlCharacters } from "node:util";
import { setKeybindings } from "@earendil-works/pi-tui";
import { vinciPlainPresentation } from "../../../../vinci/extensions/lib/cli-presentation.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import type { SessionInfo, SessionListProgress } from "../core/session-manager.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { SessionSelectorComponent } from "../modes/interactive/components/session-selector.ts";
import { createStartupTui, startStartupTui } from "./startup-ui.ts";
import { VinciLines } from "./vinci-lines.ts";

type SessionsLoader = (onProgress?: SessionListProgress) => Promise<SessionInfo[]>;

export async function selectPlainSession(sessions: readonly SessionInfo[]): Promise<string | null> {
	if (!sessions.length) return null;
	const lines = new VinciLines();
	try {
		lines.write("Resume a session");
		const selected = await lines.select(sessions, (session) =>
			stripVTControlCharacters(`${session.name ?? session.firstMessage} (${session.cwd || session.id})`).replace(
				/[\r\n\t]/g,
				" ",
			),
		);
		return selected?.path ?? null;
	} finally {
		lines.close();
	}
}

/** Show TUI session selector and return selected session path or null if cancelled */
export async function selectSession(
	currentSessionsLoader: SessionsLoader,
	allSessionsLoader: SessionsLoader,
	settingsManager: SettingsManager,
): Promise<string | null> {
	// [vinci] Route --resume picker through append-only lines under plain/screen-reader presentation (#204).
	if (process.env.VINCI_CODE === "1" && vinciPlainPresentation()) {
		const current = await currentSessionsLoader();
		const sessions = current.length > 0 ? current : await allSessionsLoader();
		return selectPlainSession(sessions);
	}
	const ui = await createStartupTui(settingsManager);
	return new Promise((resolve) => {
		const keybindings = KeybindingsManager.create();
		setKeybindings(keybindings);
		let resolved = false;

		const selector = new SessionSelectorComponent(
			currentSessionsLoader,
			allSessionsLoader,
			(path: string) => {
				if (!resolved) {
					resolved = true;
					ui.stop();
					resolve(path);
				}
			},
			() => {
				if (!resolved) {
					resolved = true;
					ui.stop();
					resolve(null);
				}
			},
			() => {
				ui.stop();
				process.exit(0);
			},
			() => ui.requestRender(),
			{ showRenameHint: false, keybindings },
		);

		ui.addChild(selector);
		ui.setFocus(selector.getSessionList());
		startStartupTui(ui, settingsManager);
	});
}
