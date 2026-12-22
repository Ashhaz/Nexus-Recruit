import { google } from "googleapis";
import fs from "fs";
import path from "path";
import { detectApplicantPath } from "./dimensions.ts";

/**
 * Extracts a Google Spreadsheet ID from various Google Sheets / Drive URLs or raw ID strings.
 * Handles standard URLs, multi-account URLs (/u/0/, /u/1/), Drive URLs, query parameters,
 * hash fragments, trailing edit/view paths, and raw IDs with extraneous whitespace.
 */
export function extractSpreadsheetId(input: string): string {
  if (!input) return "";
  let trimmed = input.trim();

  // Strip surrounding quotes if present
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }

  // 1. Matches /spreadsheets/.../d/<ID> or /file/d/<ID> or /d/<ID>
  const dMatch = trimmed.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (dMatch && dMatch[1]) {
    return dMatch[1];
  }

  // 2. Matches ?id=<ID> or &id=<ID> (Google Drive open links)
  const idParamMatch = trimmed.match(/[?&]id=([a-zA-Z0-9-_]+)/);
  if (idParamMatch && idParamMatch[1]) {
    return idParamMatch[1];
  }

  // 3. Strip URL scheme and domain if any
  trimmed = trimmed.replace(/^https?:\/\/[^/]+/i, "");

  // 4. Strip query parameters (?...) and hash fragments (#...)
  trimmed = trimmed.split("?")[0].split("#")[0];

  // 5. Strip common path suffixes like /edit, /view, /preview, /pubhtml, /htmlview, /copy, etc.
  trimmed = trimmed.replace(/\/(?:edit|view|preview|pubhtml|pub|htmlview|copy|export).*$/i, "");

  // 6. Strip leading and trailing slashes
  trimmed = trimmed.replace(/^\/+|\/+$/g, "").trim();

  // 7. Direct ID check: Must be alphanumeric + hyphens/underscores, not a numeric gid
  const directMatch = trimmed.match(/^([a-zA-Z0-9-_]+)$/);
  if (directMatch && directMatch[1]) {
    const val = directMatch[1];
    // Reject pure numbers < 20 chars (common for gid=1107616443)
    if (/^\d+$/.test(val) && val.length < 20) {
      return "";
    }
    return val;
  }

  return trimmed;
}

/**
 * Safely masks a spreadsheet ID for display in diagnostics and logs (e.g. 1Gt1Ud...AvJA).
 */
export function maskSpreadsheetId(id: string): string {
  if (!id) return "";
  const clean = id.trim();
  if (clean.length <= 10) return clean;
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
}

/**
 * Safely formats a worksheet name and range in standard Google Sheets A1 notation.
 * Properly wraps worksheet names containing spaces or special characters in single quotes
 * and escapes any embedded single quotes.
 */
export function formatSheetRange(sheetName: string, range?: string): string {
  const cleanSheet = sheetName.replace(/^'|'$/g, "").replace(/''/g, "'");
  const safeSheet = `'${cleanSheet.replace(/'/g, "''")}'`;
  if (!range || !range.trim()) {
    return safeSheet;
  }
  return `${safeSheet}!${range.trim()}`;
}

/**
 * Service account credential structure.
 */
export interface ServiceAccountCredentials {
  type?: string;
  project_id?: string;
  private_key_id?: string;
  private_key?: string;
  client_email?: string;
  client_id?: string;
  auth_uri?: string;
  token_uri?: string;
  auth_provider_x509_cert_url?: string;
  client_x509_cert_url?: string;
  [key: string]: unknown;
}

export type CredentialFormatType =
  | "raw_json"
  | "quoted_json"
  | "base64"
  | "file_path"
  | "unrecognized"
  | "missing";

export interface ServiceAccountDetails {
  email: string;
  projectId: string;
  configured: boolean;
  formatRecognized: CredentialFormatType;
  isVercel: boolean;
  error?: string;
}

/**
 * Detects whether the code is executing within a Vercel deployment environment.
 */
export function isVercelEnvironment(env: Partial<NodeJS.ProcessEnv> = process.env): boolean {
  return env.VERCEL === "1" || Boolean(env.VERCEL_ENV);
}

/**
 * Safely inspects the input string to classify its format for diagnostics.
 * Never inspects or exposes secret values.
 */
export function detectCredentialFormat(rawValue?: string): CredentialFormatType {
  if (!rawValue || !rawValue.trim()) return "missing";
  let cleaned = rawValue.replace(/^\uFEFF/, "").trim();

  let unwrapped = false;
  let iterations = 0;
  while (iterations < 5) {
    iterations++;
    if (
      (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'"))
    ) {
      unwrapped = true;
      try {
        const parsed = JSON.parse(cleaned);
        if (typeof parsed === "string") {
          cleaned = parsed.trim();
          continue;
        }
      } catch {
        // ignore
      }
      cleaned = cleaned.slice(1, -1).trim();
    } else {
      break;
    }
  }

  if (unwrapped && cleaned.startsWith("{")) {
    return "quoted_json";
  }

  if (cleaned.startsWith("{")) {
    return "raw_json";
  }

  try {
    const decoded = Buffer.from(cleaned, "base64").toString("utf-8").trim().replace(/^\uFEFF/, "");
    if (decoded.startsWith("{") && decoded.endsWith("}")) {
      return "base64";
    }
  } catch {
    // not base64
  }

  if (cleaned.includes("/") || cleaned.includes("\\") || cleaned.endsWith(".json")) {
    return "file_path";
  }

  return "unrecognized";
}

/**
 * Loads service account credentials from GOOGLE_APPLICATION_CREDENTIALS.
 * Supports:
 *   1. Raw service-account JSON string
 *   2. JSON string with escaped newlines (\\n -> \n)
 *   3. JSON string wrapped in quotes (single, double, or double-stringified)
 *   4. UTF-8 BOM prefix (\uFEFF)
 *   5. Base64-encoded service-account JSON
 *   6. Local filesystem path (development environment ONLY)
 *
 * In Vercel environments (VERCEL === "1" or VERCEL_ENV defined):
 *   Filesystem paths are strictly forbidden. If credentials are not valid JSON or Base64,
 *   a clear, descriptive error is raised explaining that GOOGLE_APPLICATION_CREDENTIALS
 *   must contain the JSON content in Vercel. fs.readFileSync or fs.existsSync is NEVER
 *   called on Vercel.
 */
export function getServiceAccountCredentials(
  env: Partial<NodeJS.ProcessEnv> = process.env
): ServiceAccountCredentials {
  const rawValue = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  const isVercel = isVercelEnvironment(env);

  if (!rawValue) {
    const instructions = isVercel
      ? "In Vercel Project Settings > Environment Variables, configure GOOGLE_APPLICATION_CREDENTIALS with the full service account JSON content."
      : "Please configure GOOGLE_APPLICATION_CREDENTIALS in .env.local with your service account JSON or credentials file path.";
    throw new Error(
      `GOOGLE_APPLICATION_CREDENTIALS is not defined in environment variables. ${instructions}`
    );
  }

  // 1. Strip UTF-8 BOM if present
  let cleanedValue = rawValue.replace(/^\uFEFF/, "").trim();

  // 2. Unwrap outer single or double quotes (including nested or JSON-stringified quotes)
  let iterations = 0;
  while (iterations < 5) {
    iterations++;
    if (
      (cleanedValue.startsWith('"') && cleanedValue.endsWith('"')) ||
      (cleanedValue.startsWith("'") && cleanedValue.endsWith("'"))
    ) {
      try {
        const parsed = JSON.parse(cleanedValue);
        if (typeof parsed === "string") {
          cleanedValue = parsed.trim();
          continue;
        }
      } catch {
        // not valid JSON string literal, strip boundary quotes manually
      }
      cleanedValue = cleanedValue.slice(1, -1).trim();
    } else {
      break;
    }
  }

  // 3. Handle Base64-encoded JSON (commonly used in CI/CD and Vercel to preserve newlines)
  if (!cleanedValue.startsWith("{")) {
    try {
      const decoded = Buffer.from(cleanedValue, "base64").toString("utf-8").trim().replace(/^\uFEFF/, "");
      if (decoded.startsWith("{") && decoded.endsWith("}")) {
        cleanedValue = decoded;
      }
    } catch {
      // not base64 encoded
    }
  }

  // 4. Format: JSON string beginning with '{' or '['
  if (cleanedValue.startsWith("{") || cleanedValue.startsWith("[")) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(cleanedValue);
      // Handle double-encoded JSON
      if (typeof parsed === "string") {
        parsed = JSON.parse(parsed);
      }
    } catch (parseErr: unknown) {
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      throw new Error(
        `Failed to parse GOOGLE_APPLICATION_CREDENTIALS: Content begins with '${cleanedValue[0]}' but is not valid JSON (${msg}).`
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        "Invalid GOOGLE_APPLICATION_CREDENTIALS JSON: Root must be a JSON object, not an array."
      );
    }

    const clientEmail = typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
    let privateKey = typeof parsed.private_key === "string" ? parsed.private_key : "";

    if (!clientEmail || !privateKey) {
      throw new Error(
        "Invalid GOOGLE_APPLICATION_CREDENTIALS JSON: Missing required 'client_email' or 'private_key'."
      );
    }

    // Convert literal \n to real newlines
    if (privateKey.includes("\\n")) {
      privateKey = privateKey.replace(/\\n/g, "\n");
    }

    parsed.client_email = clientEmail;
    parsed.private_key = privateKey;

    return parsed as ServiceAccountCredentials;
  }

  // 5. If running on Vercel and the value did not parse as JSON:
  // Strictly disallow filesystem access. Throw immediately with actionable instructions.
  if (isVercel) {
    const looksLikePath = cleanedValue.includes("/") || cleanedValue.includes("\\") || cleanedValue.endsWith(".json");
    if (looksLikePath) {
      throw new Error(
        `Credentials Error on Vercel: A file path ("${cleanedValue}") was provided in GOOGLE_APPLICATION_CREDENTIALS instead of the service account JSON content. Vercel serverless environments do not have local file access to repository credentials. Please open your service account JSON file, copy its entire contents, and paste it directly into GOOGLE_APPLICATION_CREDENTIALS in Vercel Project Settings > Environment Variables.`
      );
    }

    throw new Error(
      "Credentials Error on Vercel: GOOGLE_APPLICATION_CREDENTIALS is not valid JSON or Base64-encoded JSON. On Vercel, this variable must contain the raw service account JSON string beginning with '{' or a Base64-encoded JSON string."
    );
  }

  // 6. Format: Local development (filesystem path) - only when NOT on Vercel
  const resolvedPath = path.isAbsolute(rawValue)
    ? rawValue
    : path.resolve(/*turbopackIgnore: true*/ process.cwd(), rawValue);

  if (!fs.existsSync(resolvedPath)) {
    throw new Error(
      `Credentials Error: Service account credentials file does not exist at path "${rawValue}" (resolved to: "${resolvedPath}"). In local development, verify the path or paste the JSON directly into GOOGLE_APPLICATION_CREDENTIALS in .env.local.`
    );
  }

  try {
    const fileContent = fs.readFileSync(resolvedPath, "utf-8").replace(/^\uFEFF/, "").trim();
    const parsed = JSON.parse(fileContent);

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `Invalid credentials file at "${rawValue}": Root must be a JSON object.`
      );
    }

    const clientEmail = typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
    let privateKey = typeof parsed.private_key === "string" ? parsed.private_key : "";

    if (!clientEmail || !privateKey) {
      throw new Error(
        `Invalid credentials file at "${rawValue}": Missing required 'client_email' or 'private_key'.`
      );
    }

    if (privateKey.includes("\\n")) {
      privateKey = privateKey.replace(/\\n/g, "\n");
    }

    parsed.client_email = clientEmail;
    parsed.private_key = privateKey;

    return parsed as ServiceAccountCredentials;
  } catch (err: unknown) {
    const errMessage = err instanceof Error ? err.message : String(err);
    if (errMessage.includes("Invalid credentials file")) {
      throw err;
    }
    throw new Error(
      `Failed to read or parse Google service account file at "${rawValue}": ${errMessage}`
    );
  }
}

/**
 * Reads the client_email from the configured service account credentials.
 */
export function getServiceAccountEmail(env: Partial<NodeJS.ProcessEnv> = process.env): string {
  try {
    const credentials = getServiceAccountCredentials(env);
    return credentials.client_email || "";
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    console.warn("Could not read service account email:", message);
    return "";
  }
}

/**
 * Reads the project_id from the configured service account credentials.
 */
export function getServiceAccountProjectId(env: Partial<NodeJS.ProcessEnv> = process.env): string {
  try {
    const credentials = getServiceAccountCredentials(env);
    return credentials.project_id || "";
  } catch {
    return "";
  }
}

/**
 * Returns safe credential metadata (email, projectId, format diagnostics), or the credential error if invalid.
 * NEVER returns or logs private keys or secrets.
 */
export function getServiceAccountDetails(
  env: Partial<NodeJS.ProcessEnv> = process.env
): ServiceAccountDetails {
  const isVercel = isVercelEnvironment(env);
  const rawValue = env.GOOGLE_APPLICATION_CREDENTIALS;
  const formatRecognized = detectCredentialFormat(rawValue);
  const configured = Boolean(rawValue && rawValue.trim());

  try {
    const credentials = getServiceAccountCredentials(env);
    return {
      email: credentials.client_email || "",
      projectId: credentials.project_id || "",
      configured: true,
      formatRecognized,
      isVercel,
    };
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      email: "",
      projectId: "",
      configured,
      formatRecognized,
      isVercel,
      error: message,
    };
  }
}

/**
 * Returns an authenticated Google Sheets API client using server-side service account credentials.
 */
export function getGoogleSheetsClient(env: Partial<NodeJS.ProcessEnv> = process.env) {
  const credentials = getServiceAccountCredentials(env);

  const auth = new google.auth.GoogleAuth({
    credentials,
    projectId: credentials.project_id,
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });

  return google.sheets({ version: "v4", auth });
}

export interface SheetMetadata {
  title: string;
  sheets: string[];
}

/**
 * Retrieves metadata for a spreadsheet (spreadsheet title and all tab/worksheet names).
 */
export async function getSpreadsheetMetadata(spreadsheetId: string): Promise<SheetMetadata> {
  const cleanId = extractSpreadsheetId(spreadsheetId);
  if (!cleanId) {
    throw new Error("Invalid Google Spreadsheet ID provided.");
  }

  const sheets = getGoogleSheetsClient();
  const res = await sheets.spreadsheets.get({ spreadsheetId: cleanId });
  const title = res.data.properties?.title || "Untitled Spreadsheet";
  const sheetTitles = (res.data.sheets || [])
    .map((s) => s.properties?.title)
    .filter((t): t is string => Boolean(t));

  return { title, sheets: sheetTitles };
}

export interface FetchSheetOptions {
  spreadsheetId: string;
  sheetName?: string;
  range?: string;
  limit?: number;
}

/**
 * Fetches headers and data rows from a specified spreadsheet and worksheet.
 */
export async function fetchSheetRows(options: FetchSheetOptions): Promise<{
  title: string;
  sheetName: string;
  headers: string[];
  rows: Record<string, string>[];
  totalRows: number;
}> {
  const { spreadsheetId, sheetName, range, limit } = options;
  const cleanSpreadsheetId = extractSpreadsheetId(spreadsheetId);
  if (!cleanSpreadsheetId) {
    throw new Error("Invalid Google Spreadsheet ID provided.");
  }

  const sheets = getGoogleSheetsClient();

  // Retrieve metadata to ensure sheet exists and identify target worksheet
  const metadata = await getSpreadsheetMetadata(cleanSpreadsheetId);
  const targetSheet = sheetName && metadata.sheets.includes(sheetName)
    ? sheetName
    : metadata.sheets[0];

  if (!targetSheet) {
    throw new Error("No worksheets found in the provided Google Spreadsheet.");
  }

  // Safely format range using single-quoted sheet name
  const fetchRange = formatSheetRange(targetSheet, range);

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: cleanSpreadsheetId,
    range: fetchRange,
  });

  const allValues = response.data.values || [];
  if (allValues.length === 0) {
    return {
      title: metadata.title,
      sheetName: targetSheet,
      headers: [],
      rows: [],
      totalRows: 0,
    };
  }

  const headers = (allValues[0] as string[]).map((h) => String(h || "").trim());
  const dataRows = allValues.slice(1);
  const totalRows = dataRows.length;

  const rowsToProcess = limit && limit > 0 ? dataRows.slice(0, limit) : dataRows;

  const rows = rowsToProcess.map((row) => {
    const rowObj: Record<string, string> = {};
    headers.forEach((header, index) => {
      rowObj[header] = row[index] !== undefined && row[index] !== null ? String(row[index]).trim() : "";
    });
    return rowObj;
  });

  return {
    title: metadata.title,
    sheetName: targetSheet,
    headers,
    rows,
    totalRows,
  };
}

function matchesWordKeyword(header: string, kw: string): boolean {
  const escaped = kw.toLowerCase().trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!escaped) return true;
  if (escaped === "roll") {
    return /(?:^|[^a-z0-9])roll(?:$|[^a-z0-9]|no\b|num|number\b|id\b)/i.test(header);
  }
  if (escaped === "mail") {
    return /(?:^|[^a-z0-9])e?-?mail(?:$|[^a-z0-9])/i.test(header);
  }
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(header);
}

/**
 * Finds the first header key matching any of the prioritized keyword groups using word-boundary rules.
 */
export function findHeaderKey(headers: string[], keywordGroups: string[][]): string | undefined {
  for (const keywords of keywordGroups) {
    const match = headers.find((key) => keywords.every((kw) => matchesWordKeyword(key, kw)));
    if (match) return match;
  }
  return undefined;
}

/**
 * Heuristically extracts a field from a row by checking word-boundary keyword matches across headers.
 * Checks all matching columns and returns the first non-empty value.
 */
export function extractField(row: Record<string, string>, keywords: string[]): string {
  const keys = Object.keys(row);
  let fallback = "";
  for (const key of keys) {
    if (keywords.every((kw) => matchesWordKeyword(key, kw))) {
      const val = (row[key] ?? "").trim();
      if (val) return val;
      if (!fallback) fallback = val;
    }
  }
  return fallback;
}

/**
 * Maps a generic spreadsheet row object to standard Applicant attributes.
 */
export function mapRowToApplicantData(row: Record<string, string>) {
  const name = extractField(row, ["full", "name"]) || extractField(row, ["name"]) || "Unknown";
  const rollNumber = (
    extractField(row, ["roll", "number"]) ||
    extractField(row, ["roll", "no"]) ||
    extractField(row, ["roll"])
  ).trim();
  const email = extractField(row, ["mail"]);
  const phone = extractField(row, ["contact"]) || extractField(row, ["phone"]) || extractField(row, ["mobile"]);
  const branch = extractField(row, ["branch"]) || extractField(row, ["department"]);
  const year = extractField(row, ["year"]);
  const department = branch;
  const teamApplied = extractField(row, ["team"]) || extractField(row, ["domain"]);
  const appliedPath = detectApplicantPath(row) || null;

  // Sanitize Google Form question titles (MongoDB Map keys cannot contain "." or "$")
  const sanitizedResponses: Record<string, string> = {};
  for (const [key, value] of Object.entries(row)) {
    const sanitizedKey = key.replace(/\.|\$/g, "_");
    sanitizedResponses[sanitizedKey] = value;
  }

  return {
    name,
    rollNumber,
    email,
    phone,
    department,
    branch,
    year,
    teamApplied,
    appliedPath,
    sanitizedResponses,
  };
}

/**
 * Backward compatibility: Reads applicants from the default env-configured Google Sheet.
 */
export async function getApplicantsFromGoogleSheet(): Promise<Record<string, string>[]> {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  if (!spreadsheetId) {
    throw new Error("GOOGLE_SHEET_ID is not defined in environment variables.");
  }

  const { rows } = await fetchSheetRows({ spreadsheetId });
  return rows;
}
