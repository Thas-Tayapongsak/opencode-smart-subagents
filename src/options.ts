export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** Parses "providerID/modelID" or "providerID/modelID#variant"; the model ID may itself contain slashes. */
export function parseModelRef(value: string): ModelRef | undefined {
  const [ref, variant, extra] = value.trim().split("#");
  if (extra !== undefined || !ref) return undefined;
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return undefined;
  return {
    providerID: ref.slice(0, slash),
    id: ref.slice(slash + 1),
    ...(variant ? { variant } : {}),
  };
}
