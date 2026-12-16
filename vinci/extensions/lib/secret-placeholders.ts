export const MODEL_SECRET = "<vinci-secret>";
export const MODEL_PRIVATE_KEY = "<vinci-private-key>";

export const renderSecretPlaceholder = (_value: string, kind: "secret" | "private-key"): string =>
  kind === "private-key" ? MODEL_PRIVATE_KEY : MODEL_SECRET;
