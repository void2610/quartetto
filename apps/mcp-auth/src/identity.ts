export const readScope = "quartetto:read";
export const projectScope = "quartetto:project:oauth-sandbox";

export function ownerId(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return null;
  return String(value);
}

export function isOwner(id: string, raw: string): boolean {
  try {
    const owners: unknown = JSON.parse(raw);
    return (
      Array.isArray(owners) &&
      owners.length > 0 &&
      owners.length <= 5 &&
      owners.every((value) => ownerId(value) !== null) &&
      owners.some((value) => ownerId(value) === id)
    );
  } catch {
    return false;
  }
}

export function consentScopes(requested: string[]): string[] | null {
  // The only resource is an isolated test project, and it can never start workers.
  if (
    !requested.includes(readScope) ||
    requested.some(
      (scope) => scope !== readScope && scope !== projectScope && scope !== "offline_access",
    )
  )
    return null;
  return [
    readScope,
    projectScope,
    ...(requested.includes("offline_access") ? ["offline_access"] : []),
  ];
}
