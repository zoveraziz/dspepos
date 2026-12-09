import { google, sheets_v4 } from "googleapis";

// Two ways to supply the service account credential, so the same code works both
// in local dev (a key file on disk, referenced by GOOGLE_APPLICATION_CREDENTIALS —
// the standard Google Application Default Credentials convention) and in Vercel
// (no durable filesystem to put a key file on, so the key's JSON lives directly in
// a GOOGLE_SERVICE_ACCOUNT_KEY env var instead).
let cachedClient: sheets_v4.Sheets | null = null;

function loadInlineCredentials(): { client_email: string; private_key: string } | null {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_KEY is missing client_email/private_key");
  }
  return { client_email: parsed.client_email, private_key: parsed.private_key };
}

export async function getSheetsClient(): Promise<sheets_v4.Sheets> {
  if (cachedClient) return cachedClient;

  const inline = loadInlineCredentials();
  const auth = new google.auth.GoogleAuth({
    credentials: inline || undefined,
    // Falls back to GOOGLE_APPLICATION_CREDENTIALS (a file path) via Application
    // Default Credentials when GOOGLE_SERVICE_ACCOUNT_KEY isn't set.
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });

  const authClient = await auth.getClient();
  cachedClient = google.sheets({ version: "v4", auth: authClient as never });
  return cachedClient;
}

// Exposed for tests only — resets the module-level singleton between test cases.
export function _resetSheetsClientForTests() {
  cachedClient = null;
}

export class SheetAccessError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "SheetAccessError";
  }
}

export function isPermissionError(err: unknown): boolean {
  const code = (err as { code?: number })?.code;
  return code === 403 || code === 404;
}
