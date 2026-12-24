// CLI-148 F5: key formats and positions the masker did not know. Every key here is made up.
import { describe, expect, it } from "vitest";
import { vinciMaskSecrets } from "../../../src/core/vinci-mask-secrets.ts";

const HEX = "0123456789abcdef";
const TAIL = "Zq7Wm2Rt9Lx4";

describe("CLI-148 F5: masker formats", () => {
	it.each([
		["Shopify", `token is shpat_${HEX}${HEX} now`, HEX],
		["DigitalOcean", `dop_v1_${HEX.repeat(4)}`, HEX],
		["Slack app", `xapp-1-A0123456789-1234567890123-${HEX.repeat(4)}`, HEX],
		["Slack webhook", `https://hooks.slack.com/services/T01234567/B01234567/${TAIL}${TAIL}`, TAIL],
		["Linear", `lin_api_${TAIL}${TAIL}${TAIL}${TAIL}`, TAIL],
		["age", `AGE-SECRET-KEY-1${"QPZRY9X8GF".repeat(6)}`, "QPZRY9X8GFQPZRY9X8GF"],
		["curl -u", `curl -s -u admin:${TAIL} https://host.test/x`, TAIL],
		["--password value", `tool login --password ${TAIL} --verbose`, TAIL],
		["mysql -p", `mysql -u root -p${TAIL} shop`, TAIL],
		["PASSPHRASE=", `GPG_PASSPHRASE=${TAIL}`, TAIL],
		["Cookie", `Cookie: session=${TAIL}; theme=dark`, TAIL],
		["AWS secret, spaced", `aws_secret_access_key ${TAIL}${TAIL}${TAIL}abcd`, TAIL],
		["URL password with @ and /", `postgres://app:p@ss/${TAIL}@db.test:5432/shop`, TAIL],
	])("hides %s", (_name, text, secret) => {
		const masked = vinciMaskSecrets(text);
		expect(masked).toContain("‹redacted›");
		expect(masked).not.toContain(secret);
	});

	// Hidden before CLI-148 and it must stay so: "my" and "your" mark a placeholder only next to `_` or `-`.
	it.each([
		"my.dog.rex",
		"my.secret.value",
		"your/horse/battery",
		"my:secret:value",
		"horse,my,staple",
		"horse|your|staple",
		"correct my horse battery",
	])("hides a password with my or your beside a sign: %s", (value) => {
		expect(vinciMaskSecrets(`password = "${value}"`)).not.toContain(value);
		expect(vinciMaskSecrets(`{"apiKey": "${value}"}`)).not.toContain(value);
	});

	it.each(["TodoMilkBread", "Todo2024!", "my-Rex2019-dog", "Sample!pass"])(
		"hides a password with a placeholder word in it: %s",
		(value) => {
			expect(vinciMaskSecrets(`DB_PASSWORD=${value}`)).not.toContain(value);
		},
	);

	it.each([
		"DB_PASSWORD=your-password-here",
		"DB_PASSWORD=my-secret",
		"DB_PASSWORD=example",
		"DB_PASSWORD=changeme",
		"DB_PASSWORD=TODO",
		"docker build --secret id=npmrc,src=.npmrc .",
		'tool --password "$(cat pw.txt)"',
		"Pass the --token flag to log in.",
		"Use --password $DB_PASSWORD here.",
		"tool --password --verbose",
		"mysql -u root -p shop",
		"curl -u $USER https://host.test/x",
		"http://localhost:8080/users/@me",
		"https://registry.test:4873/@scope/name@1.2.3",
		"Cookie: a=b",
	])("leaves readable: %s", (text) => {
		expect(vinciMaskSecrets(text)).toBe(text);
	});
});
