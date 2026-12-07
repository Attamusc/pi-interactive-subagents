export function id(value: unknown, kind: "block" | "session"): value is string {
  return typeof value === "string" && new RegExp(`^${kind}:[a-zA-Z0-9-]+$`).test(value);
}

export function isRexBlockId(value: unknown): value is string {
  return id(value, "block");
}
