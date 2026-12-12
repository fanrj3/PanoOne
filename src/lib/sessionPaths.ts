export function relocateSessionPath<T extends string | null | undefined>(value: T, previous: string, next: string): T {
  if (typeof value !== "string") return value;
  const path = value.replace(/\\/g, "/");
  const root = previous.replace(/\\/g, "/").replace(/\/$/, "");
  const matches = /^[a-z]:/i.test(root) ? path.toLowerCase() : path;
  const prefix = /^[a-z]:/i.test(root) ? root.toLowerCase() : root;
  return (matches === prefix || matches.startsWith(`${prefix}/`) ? next + value.slice(root.length) : value) as T;
}
