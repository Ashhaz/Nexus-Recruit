import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";
import {
  getServiceAccountCredentials,
  getServiceAccountDetails,
  detectCredentialFormat,
  isVercelEnvironment,
  extractSpreadsheetId,
  maskSpreadsheetId,
  formatSheetRange,
} from "../src/lib/googleSheets.ts";

const SAMPLE_CREDENTIALS = {
  type: "service_account",
  project_id: "nexus-recruitment-test",
  private_key_id: "test-key-id-12345",
  private_key: "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n",
  client_email: "nexus-recruiter@nexus-recruitment-test.iam.gserviceaccount.com",
  client_id: "123456789012345678901",
};

describe("Google Sheets Credential Parsing & Format Normalization", () => {
  test("parses raw valid JSON string correctly", () => {
    const jsonStr = JSON.stringify(SAMPLE_CREDENTIALS);
    const result = getServiceAccountCredentials({
      GOOGLE_APPLICATION_CREDENTIALS: jsonStr,
    });

    assert.equal(result.client_email, SAMPLE_CREDENTIALS.client_email);
    assert.equal(result.project_id, SAMPLE_CREDENTIALS.project_id);
    assert.equal(result.private_key, SAMPLE_CREDENTIALS.private_key);
  });

  test("handles escaped newlines (\\n) in private_key and converts to real newlines", () => {
    const rawKeyWithEscapedNewlines = "-----BEGIN PRIVATE KEY-----\\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASC\\n-----END PRIVATE KEY-----\\n";
    const credsWithEscaped = {
      ...SAMPLE_CREDENTIALS,
      private_key: rawKeyWithEscapedNewlines,
    };
    const jsonStr = JSON.stringify(credsWithEscaped);
    const result = getServiceAccountCredentials({
      GOOGLE_APPLICATION_CREDENTIALS: jsonStr,
    });

    assert.ok(!result.private_key?.includes("\\n"), "Literal \\n should be replaced with real newlines");
    assert.ok(result.private_key?.includes("\n"), "Should contain real newlines");
    assert.equal(result.client_email, SAMPLE_CREDENTIALS.client_email);
  });

  test("handles JSON string wrapped in outer double quotes (JSON-stringified)", () => {
    const jsonStr = JSON.stringify(SAMPLE_CREDENTIALS);
    const wrappedDouble = JSON.stringify(jsonStr); // e.g. "\"{\\\"type\\\":...}\""
    const result = getServiceAccountCredentials({
      GOOGLE_APPLICATION_CREDENTIALS: wrappedDouble,
    });

    assert.equal(result.client_email, SAMPLE_CREDENTIALS.client_email);
    assert.equal(result.project_id, SAMPLE_CREDENTIALS.project_id);
  });

  test("handles JSON string wrapped in outer single quotes", () => {
    const jsonStr = `'${JSON.stringify(SAMPLE_CREDENTIALS)}'`;
    const result = getServiceAccountCredentials({
      GOOGLE_APPLICATION_CREDENTIALS: jsonStr,
    });

    assert.equal(result.client_email, SAMPLE_CREDENTIALS.client_email);
    assert.equal(result.project_id, SAMPLE_CREDENTIALS.project_id);
  });

  test("strips UTF-8 BOM prefix (\\uFEFF) before parsing", () => {
    const bomJson = `\uFEFF${JSON.stringify(SAMPLE_CREDENTIALS)}`;
    const result = getServiceAccountCredentials({
      GOOGLE_APPLICATION_CREDENTIALS: bomJson,
    });

    assert.equal(result.client_email, SAMPLE_CREDENTIALS.client_email);
    assert.equal(result.project_id, SAMPLE_CREDENTIALS.project_id);
  });

  test("parses Base64-encoded JSON credentials", () => {
    const jsonStr = JSON.stringify(SAMPLE_CREDENTIALS);
    const base64Str = Buffer.from(jsonStr, "utf-8").toString("base64");
    const result = getServiceAccountCredentials({
      GOOGLE_APPLICATION_CREDENTIALS: base64Str,
    });

    assert.equal(result.client_email, SAMPLE_CREDENTIALS.client_email);
    assert.equal(result.project_id, SAMPLE_CREDENTIALS.project_id);
  });

  test("throws clear error when GOOGLE_APPLICATION_CREDENTIALS is not defined", () => {
    assert.throws(
      () => getServiceAccountCredentials({}),
      /GOOGLE_APPLICATION_CREDENTIALS is not defined in environment variables/
    );
  });

  test("throws clear error when client_email is missing", () => {
    const invalidCreds = {
      ...SAMPLE_CREDENTIALS,
      client_email: undefined,
    };
    assert.throws(
      () =>
        getServiceAccountCredentials({
          GOOGLE_APPLICATION_CREDENTIALS: JSON.stringify(invalidCreds),
        }),
      /Missing required 'client_email' or 'private_key'/
    );
  });

  test("throws clear error when private_key is missing", () => {
    const invalidCreds = {
      ...SAMPLE_CREDENTIALS,
      private_key: "",
    };
    assert.throws(
      () =>
        getServiceAccountCredentials({
          GOOGLE_APPLICATION_CREDENTIALS: JSON.stringify(invalidCreds),
        }),
      /Missing required 'client_email' or 'private_key'/
    );
  });

  test("throws clear error when JSON root is an array", () => {
    assert.throws(
      () =>
        getServiceAccountCredentials({
          GOOGLE_APPLICATION_CREDENTIALS: JSON.stringify([SAMPLE_CREDENTIALS]),
        }),
      /Root must be a JSON object/
    );
  });
});

describe("Vercel Runtime Isolation & File Path Protection", () => {
  test("detects Vercel environment correctly", () => {
    assert.equal(isVercelEnvironment({ VERCEL: "1" }), true);
    assert.equal(isVercelEnvironment({ VERCEL_ENV: "preview" }), true);
    assert.equal(isVercelEnvironment({ VERCEL_ENV: "production" }), true);
    assert.equal(isVercelEnvironment({}), false);
    assert.equal(isVercelEnvironment({ NODE_ENV: "development" }), false);
  });

  test("on Vercel, strictly rejects file path strings without touching filesystem", () => {
    const pathValues = [
      "credentials/service-account.json",
      "./credentials/service-account.json",
      "/var/task/credentials/service-account.json",
      "C:\\var\\task\\credentials\\service-account.json",
    ];

    for (const pathVal of pathValues) {
      assert.throws(
        () =>
          getServiceAccountCredentials({
            GOOGLE_APPLICATION_CREDENTIALS: pathVal,
            VERCEL: "1",
          }),
        (err: any) => {
          assert.ok(err instanceof Error);
          assert.ok(
            err.message.includes("Credentials Error on Vercel: A file path") ||
              err.message.includes("Vercel serverless environments do not have local file access"),
            `Unexpected error message: ${err.message}`
          );
          // Verify it NEVER says "no such file or directory, open" (ENOENT)
          assert.ok(!err.message.includes("ENOENT"));
          return true;
        }
      );
    }
  });

  test("on Vercel, rejects unrecognized non-JSON string with clear instructions", () => {
    assert.throws(
      () =>
        getServiceAccountCredentials({
          GOOGLE_APPLICATION_CREDENTIALS: "random-invalid-string-not-json",
          VERCEL_ENV: "preview",
        }),
      /Credentials Error on Vercel: GOOGLE_APPLICATION_CREDENTIALS is not valid JSON/
    );
  });

  test("in local environment, loads credentials from a valid file path", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cred-test-"));
    const tempFile = path.join(tempDir, "service-account.json");
    try {
      fs.writeFileSync(tempFile, JSON.stringify(SAMPLE_CREDENTIALS), "utf-8");
      const result = getServiceAccountCredentials({
        GOOGLE_APPLICATION_CREDENTIALS: tempFile,
        // Not Vercel
      });

      assert.equal(result.client_email, SAMPLE_CREDENTIALS.client_email);
      assert.equal(result.project_id, SAMPLE_CREDENTIALS.project_id);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("in local environment, throws descriptive error when credentials file does not exist", () => {
    const nonexistentPath = path.join(os.tmpdir(), "nonexistent-cred-12345.json");
    assert.throws(
      () =>
        getServiceAccountCredentials({
          GOOGLE_APPLICATION_CREDENTIALS: nonexistentPath,
        }),
      /Service account credentials file does not exist at path/
    );
  });
});

describe("Safe Diagnostics & Format Recognition", () => {
  test("detectCredentialFormat identifies all expected formats", () => {
    assert.equal(detectCredentialFormat(""), "missing");
    assert.equal(detectCredentialFormat(undefined), "missing");
    assert.equal(detectCredentialFormat(JSON.stringify(SAMPLE_CREDENTIALS)), "raw_json");
    assert.equal(detectCredentialFormat(`'${JSON.stringify(SAMPLE_CREDENTIALS)}'`), "quoted_json");
    assert.equal(detectCredentialFormat(JSON.stringify(JSON.stringify(SAMPLE_CREDENTIALS))), "quoted_json");
    assert.equal(
      detectCredentialFormat(Buffer.from(JSON.stringify(SAMPLE_CREDENTIALS)).toString("base64")),
      "base64"
    );
    assert.equal(detectCredentialFormat("credentials/service-account.json"), "file_path");
    assert.equal(detectCredentialFormat("some-random-unformatted-string"), "unrecognized");
  });

  test("getServiceAccountDetails safely returns metadata without exposing secrets", () => {
    const details = getServiceAccountDetails({
      GOOGLE_APPLICATION_CREDENTIALS: JSON.stringify(SAMPLE_CREDENTIALS),
    });

    assert.equal(details.configured, true);
    assert.equal(details.email, SAMPLE_CREDENTIALS.client_email);
    assert.equal(details.projectId, SAMPLE_CREDENTIALS.project_id);
    assert.equal(details.formatRecognized, "raw_json");
    assert.equal(details.error, undefined);

    // Verify secrets are NOT present in details
    const keys = Object.keys(details);
    assert.ok(!keys.includes("private_key"));
    assert.ok(!keys.includes("privateKey"));
    assert.ok(!JSON.stringify(details).includes("BEGIN PRIVATE KEY"));
  });

  test("getServiceAccountDetails reports error safely when credentials are misconfigured", () => {
    const details = getServiceAccountDetails({
      GOOGLE_APPLICATION_CREDENTIALS: "credentials/service-account.json",
      VERCEL: "1",
    });

    assert.equal(details.configured, true);
    assert.equal(details.email, "");
    assert.equal(details.projectId, "");
    assert.equal(details.isVercel, true);
    assert.equal(details.formatRecognized, "file_path");
    assert.ok(details.error?.includes("Credentials Error on Vercel: A file path"));
  });
});

describe("Google API vs Local Error Classification", () => {
  test("distinguishes Google 404 from local file errors", () => {
    // Simulated Google API 404
    const google404 = {
      response: {
        status: 404,
        data: {
          error: {
            code: 404,
            message: "Requested entity was not found.",
            status: "NOT_FOUND",
          },
        },
      },
    };

    // Simulated local ENOENT error
    const localEnoent = new Error("ENOENT: no such file or directory, open '/var/task/credentials/service-account.json'");
    (localEnoent as any).code = "ENOENT";

    const isGoogleApiCall = (err: any) => Boolean(err.response);
    const isGoogle404 = (err: any) =>
      isGoogleApiCall(err) &&
      (err.response?.status === 404 || err.response?.data?.error?.status === "NOT_FOUND");

    assert.equal(isGoogle404(google404), true, "Google API 404 must be recognized as Google 404");
    assert.equal(isGoogle404(localEnoent), false, "Local ENOENT must NEVER be classified as Google 404");
  });

  test("masks spreadsheet ID safely for logs and diagnostics", () => {
    assert.equal(maskSpreadsheetId("1Gt1Ud72yO9h4lH2w7v21K62-X8A_BvJA"), "1Gt1Ud...BvJA");
    assert.equal(maskSpreadsheetId("short-id"), "short-id");
    assert.equal(maskSpreadsheetId(""), "");
  });

  test("formats worksheet names safely with single-quote escaping", () => {
    assert.equal(formatSheetRange("Form Responses 1"), "'Form Responses 1'");
    assert.equal(formatSheetRange("Form Responses 1", "A:Z"), "'Form Responses 1'!A:Z");
    assert.equal(formatSheetRange("John's Sheet", "A1:E20"), "'John''s Sheet'!A1:E20");
  });
});

