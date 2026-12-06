export type Role = "candidate" | "board" | "hub" | "department" | "reviewer";

export interface Session {
  token: string;
  role: Role;
  sub: string;
}

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function apiFetch<T>(
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";

  const res = await fetch(path, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { message: text };
    }
  }

  if (!res.ok) {
    throw new ApiError(
      res.status,
      typeof parsed.code === "string" ? parsed.code : `HTTP_${res.status}`,
      typeof parsed.message === "string" ? parsed.message : `Request failed (${res.status})`,
      parsed.details,
    );
  }

  return parsed as T;
}

export async function login(username: string, password: string): Promise<Session> {
  return apiFetch<Session>("/api/login", {
    method: "POST",
    body: { username, password },
  });
}
