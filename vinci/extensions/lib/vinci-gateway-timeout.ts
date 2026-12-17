// [vinci] Shared by the CLI and the packaged extensions.
export const TIMEOUT_SENTENCE =
  "This step took longer than the 120-second limit, so it wasn't finished. Changes from earlier steps are kept. Type continue to go on in smaller steps.";
// CHAT-531: remove this sentence and its use below when the gateway stops charging for timed-out steps.
export const TIMEOUT_CHARGE_SENTENCE = "What was used up to that point is charged.";

export function vinciGatewayTimeoutText(): string {
  return `${TIMEOUT_SENTENCE} ${TIMEOUT_CHARGE_SENTENCE}`;
}

export function isVinciGatewayTimeout(message: { provider?: unknown; errorCode?: unknown }): boolean {
  return message.provider === "vinci" && message.errorCode === "timeout";
}
