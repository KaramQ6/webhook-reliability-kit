export interface Lead {
  readonly email: string;
  readonly name: string;
  readonly message: string;
}

/** Validate untrusted JSON. Returns the reason when it is not a lead. */
export function parseLead(body: string): Lead | string {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return "body is not JSON";
  }
  if (typeof data !== "object" || data === null) return "body is not an object";
  const { email, name, message } = data as Record<string, unknown>;
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "invalid email";
  if (typeof name !== "string" || !name.trim() || name.length > 200) return "invalid name";
  if (typeof message !== "string" || message.length > 5000) return "invalid message";
  return { email: email.toLowerCase(), name: name.trim(), message };
}

/** Remove contact details before text leaves for a model provider. */
export function redact(text: string): string {
  return text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\+?[\d٠-٩][\d٠-٩ ()-]{6,}[\d٠-٩]/g, "[phone]");
}
