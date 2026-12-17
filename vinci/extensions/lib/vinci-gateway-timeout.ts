// [vinci] Shared by the CLI and the packaged extensions.
const TIMEOUT_LEAD =
  "This step took longer than the 120-second limit, so it wasn't finished. Changes from earlier steps are kept.";
const TIMEOUT_CONTINUE = "Type continue to go on in smaller steps.";
export const TIMEOUT_SENTENCE = `${TIMEOUT_LEAD} ${TIMEOUT_CONTINUE}`;
const PRINT_CONTINUE_COMMAND = 'To go on in smaller steps, run: vinci -c -p "continue"';
const PRINT_RERUN = "Run the task again in smaller steps.";
export const WRAP_UP_TIMEOUT_SENTENCE =
  "The final summary was cut off by the 120-second limit, but the verified work is complete.";
// CHAT-531: remove this sentence and its use below when the gateway stops charging for timed-out steps.
export const TIMEOUT_CHARGE_SENTENCE = "What was used up to that point is charged.";

export function vinciGatewayTimeoutText(): string {
  return `${TIMEOUT_SENTENCE} ${TIMEOUT_CHARGE_SENTENCE}`;
}

export function vinciGatewayTimeoutPrintText(continueCommand: boolean): string {
  return continueCommand
    ? `${TIMEOUT_LEAD} ${TIMEOUT_CHARGE_SENTENCE} ${PRINT_CONTINUE_COMMAND}`
    : `${TIMEOUT_LEAD} ${PRINT_RERUN} ${TIMEOUT_CHARGE_SENTENCE}`;
}

/** Print mode when the outcome is DONE because the work was verified before the wrap-up timed out. */
export function vinciWrapUpTimeoutPrintText(): string {
  return `${WRAP_UP_TIMEOUT_SENTENCE} ${TIMEOUT_CHARGE_SENTENCE}`;
}

export function isVinciGatewayTimeout(message: { provider?: unknown; errorCode?: unknown }): boolean {
  return message.provider === "vinci" && message.errorCode === "timeout";
}
