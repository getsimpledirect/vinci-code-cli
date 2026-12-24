// CLI-148: other spellings of a write into .git still ask (F6), "This is not correct" is not a pass (F9),
// and a declined chain names the step the user declined (F11).
import { afterEach, describe, expect, it } from "vitest";
import {
	proposalConcernsDeclinedAction,
	recordVinciDeclinedAction,
	resetVinciDeclinedActions,
	vinciDeclinedActions,
	vinciDeclinedNotice,
} from "../../../../../vinci/extensions/lib/control.ts";
import { gitInternalsWrite } from "../../../../../vinci/extensions/lib/git-internals.ts";
import { parseVerdict } from "../../../../../vinci/extensions/vinci-orchestrate.ts";

const DELETE = "delete a file in the .git folder";
const COPY = "copy over a file in the .git folder";
const WRITE = "write into the .git folder";

describe("CLI-148 F6: spellings of a write into .git", () => {
	it.each([
		["rm .GIT/index", DELETE],
		["(rm .git/index)", DELETE],
		["(cd .git && rm index)", DELETE],
		["if true; then rm .git/index; fi", DELETE],
		["\\rm .git/index", DELETE],
		["! rm .git/index", DELETE],
		["{ rm .git/index; }", DELETE],
		["command -p rm .git/index", DELETE],
		["timeout 5 rm .git/index", DELETE],
		["timeout -k 1 5 rm .git/index", DELETE],
		["sudo -u root rm .git/index", DELETE],
		["cd .git && cd refs && rm heads/main", DELETE],
		["cd src && rm ../.git/index", DELETE],
		["dd if=/dev/null of=.git/index", WRITE],
		["ln -sf /tmp/x .git/index", COPY],
		["install /tmp/x .git/index", COPY],
		["cp --target-directory=.git x", COPY],
		["eval 'rm .git/index'", DELETE],
		["echo $(rm .git/index)", DELETE],
		['echo "$(rm .git/index)"', DELETE],
		["echo `rm .git/index`", DELETE],
		["rm .g?t/index", DELETE],
		["rm .gi[t]/index", DELETE],
		["D=.git; rm $D/index", DELETE],
		['export D=.git && rm "$' + '{D}/index"', DELETE],
		["for f in .git/index; do rm $f; done", DELETE],
		["rm \\\n.git/index", DELETE],
	])("asks: %s", (command, expected) => {
		expect(gitInternalsWrite(command)).toBe(expected);
	});

	it.each([
		"(cd .git && ls); rm index",
		"cd .git && cat HEAD; cd .. && rm notes.txt",
		"rm *.tmp",
		"rsync -a . ../backup --exclude .git",
		"rm .gitignore",
		"rm .git[ab]",
		"command -v rm",
		"timeout 5 npm test",
		"D=dist; rm -r $D/old",
		"for f in a.tmp b.tmp; do rm $f; done",
		"git commit -m '(rm .git/index) explained'",
		'git commit -m "drop \\"rm .git/index\\" from the docs"',
		'echo "$(cat .git/HEAD)"',
		"ln -s .git/hooks hooks-link",
		"dd if=.git/index of=/tmp/index",
		"find . \\( -name .git -prune \\) -o -name '*.tmp' -delete",
	])("stays quiet: %s", (command) => {
		expect(gitInternalsWrite(command)).toBeNull();
	});
});

describe("CLI-148 F9: the split-task reviewer's first line", () => {
	it.each([
		["PASS\nok", "pass"],
		["**PASS** the missing helpers are called out", "pass"],
		["Passes. Nothing is missing.", "pass"],
		["The result is correct.", "pass"],
		["Correct, no issues.", "pass"],
		["No errors are handled, otherwise correct.", "unclear"],
		["NEEDS WORK\nadd a test", "needs-work"],
		["This is not correct.", "needs-work"],
		["This isn't correct", "needs-work"],
		["It does not pass.", "needs-work"],
		["The total is incorrect.", "needs-work"],
		["Mostly correct, but the total is off by one.", "unclear"],
		["No part of this is correct.", "unclear"],
		["Passing this on would be a mistake.", "unclear"],
	])("%j is %s", (text, verdict) => {
		expect(parseVerdict(text).verdict).toBe(verdict);
	});
});

describe("CLI-148 F11: the declined step of a chain", () => {
	afterEach(() => resetVinciDeclinedActions());
	const declined = (action: string, command: string) => {
		resetVinciDeclinedActions();
		recordVinciDeclinedAction(action, command);
		return vinciDeclinedActions().map((d) => [d.detail, d.match])[0];
	};
	const DELETES = "a step that would delete files";

	it("names the delete, with the preparation it needs, not the first command", () => {
		expect(declined(DELETES, "cd sub && rm .git/index")).toEqual(["cd sub && rm .git/index", "rm .git/index"]);
		expect(vinciDeclinedNotice()).toContain("they can run `cd sub && rm .git/index` themselves");
		expect(declined(DELETES, "export X=1; rm .git/index")).toEqual(["export X=1 && rm .git/index", "rm .git/index"]);
		expect(declined(DELETES, "npm test; rm a.js")).toEqual(["rm a.js", "rm a.js"]);
		expect(declined(DELETES, "git commit -m 'remove a; rm b' && rm c")).toEqual(["rm c", "rm c"]);
		expect(declined(DELETES, "(cd sub && rm a.js)")).toEqual(["cd sub && rm a.js", "rm a.js"]);
	});

	it("keeps the first command when that is the one declined", () => {
		expect(declined(DELETES, "rm .git/index && git reset")).toEqual(["rm .git/index", "rm .git/index"]);
	});

	it("shows the whole command when the step cannot be told apart, and does not split quoted text", () => {
		const chain = "npm test && git reset --hard";
		expect(declined("running this command", chain)).toEqual([chain, chain]);
		expect(proposalConcernsDeclinedAction("I will run npm test again.")).toBe(false);
		const quoted = "node -e 'a(); b()'";
		expect(declined("running this command", quoted)).toEqual([quoted, quoted]);
	});
});
