/** Resolve the retired class without changing any other provider/model identifier. */
export function canonicalVinciClass(id: string): string {
  return /^(?:vinci\/)?fortissimo$/i.test(id.trim()) ? "forte" : id;
}

/**
 * The Vinci model `id`, for a call that is sent with the CURRENT model's key; undefined when the current model belongs
 * to another provider (CLI-155). Model ids are not unique: OpenRouter has an "auto" too, and matching on the id alone
 * sent the customer's OpenRouter key and the reviewed text to Vinci. A key goes only to its own provider (PRIVACY.md),
 * so look up a Vinci class here and nowhere else.
 */
export function vinciClassForCurrentKey<M extends { provider: string }>(
  registry: { find(provider: string, id: string): M | undefined },
  current: { provider: string },
  id: string,
): M | undefined {
  const model = registry.find("vinci", id);
  return model?.provider === current.provider ? model : undefined;
}

/** The class exists, but the current model's key belongs to another provider, so it cannot be asked with it. */
export function vinciClassNeedsOtherKey(
  registry: { find(provider: string, id: string): { provider: string } | undefined },
  current: { provider: string },
  id: string,
): boolean {
  const model = registry.find("vinci", id);
  return model !== undefined && model.provider !== current.provider;
}
