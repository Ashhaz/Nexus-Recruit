import { NextResponse } from "next/server";
import { getAuthSession } from "@/lib/auth";
import connectToDatabase from "@/lib/mongodb";
import SheetSource from "@/models/SheetSource";
import {
  extractSpreadsheetId,
  maskSpreadsheetId,
  getSpreadsheetMetadata,
  getServiceAccountDetails,
  fetchSheetRows,
} from "@/lib/googleSheets";

export async function POST(request: Request) {
  try {
    const session = await getAuthSession();
    if (session.role !== "admin") {
      return NextResponse.json(
        { success: false, error: "Unauthorized: Administrator access required." },
        { status: 403 }
      );
    }

    const body = await request.json();
    const { id, url, sheetName } = body;

    await connectToDatabase();

    let targetSpreadsheetId = "";
    let rawInput = "";
    let sourceDoc: any = null;

    if (id) {
      sourceDoc = await SheetSource.findById(id);
      if (!sourceDoc) {
        return NextResponse.json(
          { success: false, error: "Spreadsheet source not found." },
          { status: 404 }
        );
      }
      rawInput = sourceDoc.spreadsheetId || sourceDoc.url || "";
      targetSpreadsheetId = extractSpreadsheetId(rawInput);
    } else if (url) {
      rawInput = String(url).trim();
      targetSpreadsheetId = extractSpreadsheetId(rawInput);
    }

    if (!targetSpreadsheetId) {
      return NextResponse.json(
        {
          success: false,
          error: "A valid Google Sheets URL or Spreadsheet ID is required.",
          providedInput: rawInput,
        },
        { status: 400 }
      );
    }

    const maskedSpreadsheetId = maskSpreadsheetId(targetSpreadsheetId);

    // 1. Inspect Service Account Authentication Configuration
    const {
      email: serviceAccountEmail,
      projectId,
      error: authConfigError,
      configured,
      formatRecognized,
      isVercel,
    } = getServiceAccountDetails();

    if (authConfigError) {
      const guidance = isVercel
        ? "On Vercel, GOOGLE_APPLICATION_CREDENTIALS must contain the complete service account JSON string. Go to Vercel Project Settings > Environment Variables, update GOOGLE_APPLICATION_CREDENTIALS with the raw JSON content (starting with '{' or base64 encoded), and redeploy."
        : "In local development, ensure GOOGLE_APPLICATION_CREDENTIALS in .env.local points to a valid credentials file or contains the service account JSON.";

      const authErrorMessage = `[Authentication Configuration Error] ${authConfigError}`;

      if (sourceDoc) {
        sourceDoc.status = "Error";
        sourceDoc.lastError = authErrorMessage;
        sourceDoc.lastTestedAt = new Date();
        await sourceDoc.save();
      }

      return NextResponse.json(
        {
          success: false,
          error: authErrorMessage,
          status: 400,
          exactReason: authConfigError,
          formatRecognized,
          isConfigured: configured,
          isVercel,
          maskedSpreadsheetId,
          serviceAccountEmail: "Unauthenticated",
          projectId: "Unknown",
          guidance,
        },
        { status: 400 }
      );
    }

    try {
      // 2. Query Google Sheets API for spreadsheet metadata
      const metadata = await getSpreadsheetMetadata(targetSpreadsheetId);
      const targetSheet = sheetName || sourceDoc?.sheetName || metadata.sheets[0];

      // 3. Query sample data row
      const sample = await fetchSheetRows({
        spreadsheetId: targetSpreadsheetId,
        sheetName: targetSheet,
        limit: 1,
      });

      if (sourceDoc) {
        sourceDoc.status = "Connected";
        sourceDoc.lastError = null;
        sourceDoc.lastTestedAt = new Date();
        // If stored spreadsheetId was not normalized, update it to clean ID
        if (sourceDoc.spreadsheetId !== targetSpreadsheetId) {
          sourceDoc.spreadsheetId = targetSpreadsheetId;
        }
        await sourceDoc.save();
      }

      return NextResponse.json({
        success: true,
        title: metadata.title,
        sheets: metadata.sheets,
        activeWorksheet: sample.sheetName,
        totalDataRows: sample.totalRows,
        columnCount: sample.headers.length,
        serviceAccountEmail,
        projectId,
        maskedSpreadsheetId,
        spreadsheetId: targetSpreadsheetId,
        formatRecognized,
        isConfigured: configured,
        isVercel,
      });
    } catch (testErr: any) {
      const isGoogleApiCall = Boolean(testErr.response);
      const googleError = testErr.response?.data?.error;
      const exactReason =
        googleError?.message ||
        testErr.message ||
        "Failed to connect to Google Sheets";
      const googleStatusText = googleError?.status || "";
      const httpStatus =
        typeof testErr.response?.status === "number"
          ? testErr.response.status
          : typeof testErr.status === "number"
          ? testErr.status
          : 500;

      // Ensure that an ENOENT or local credential failure is NEVER reported as a Google HTTP 404
      const is404 = isGoogleApiCall && (httpStatus === 404 || googleStatusText === "NOT_FOUND");
      const is403 = isGoogleApiCall && (httpStatus === 403 || googleStatusText === "PERMISSION_DENIED");
      const isLocalOrCredentialError =
        !isGoogleApiCall ||
        testErr.code === "ENOENT" ||
        exactReason.includes("Credentials") ||
        exactReason.includes("GOOGLE_APPLICATION_CREDENTIALS") ||
        exactReason.includes("ENOENT");

      let guidance = "";
      let fullErrorMessage = "";

      if (is404) {
        guidance = `Verify that spreadsheet [${maskedSpreadsheetId}] exists AND is shared with service account "${serviceAccountEmail}" as Viewer. Google Sheets returns 404 when access is not shared or when the spreadsheet does not exist. Also verify Google Sheets API is enabled in Google Cloud project "${projectId}".`;
        fullErrorMessage = `[Google Sheets API 404: Not Found] Spreadsheet [${maskedSpreadsheetId}] not found or access not granted for service account "${serviceAccountEmail}". ${guidance}`;
      } else if (is403) {
        guidance = `Please share the Google Sheet with "${serviceAccountEmail}" as Viewer.`;
        fullErrorMessage = `[Google Sheets API 403: Permission Denied] ${exactReason}. ${guidance}`;
      } else if (isLocalOrCredentialError) {
        guidance = isVercel
          ? `On Vercel, GOOGLE_APPLICATION_CREDENTIALS must contain the complete service account JSON string, not a local file path. Update GOOGLE_APPLICATION_CREDENTIALS in Vercel Project Settings > Environment Variables.`
          : `Verify that your local credentials file exists and contains valid service account JSON.`;
        fullErrorMessage = `[Configuration / Local Error] ${exactReason}`;
      } else {
        guidance = `Verify service account permissions and Google Cloud project configuration.`;
        fullErrorMessage = `[Google Sheets API Error ${httpStatus}: ${exactReason}] Service Account: "${serviceAccountEmail}" (Project: "${projectId}").`;
      }

      if (sourceDoc) {
        sourceDoc.status = "Error";
        sourceDoc.lastError = fullErrorMessage;
        sourceDoc.lastTestedAt = new Date();
        await sourceDoc.save();
      }

      return NextResponse.json(
        {
          success: false,
          error: fullErrorMessage,
          status: isGoogleApiCall ? httpStatus : 400,
          exactReason,
          googleStatusText: isGoogleApiCall ? googleStatusText : undefined,
          maskedSpreadsheetId,
          serviceAccountEmail,
          projectId,
          guidance,
          formatRecognized,
          isConfigured: configured,
          isVercel,
        },
        { status: 400 }
      );
    }
  } catch (error: any) {
    console.error("POST /api/admin/sheets/test Error:", error);
    return NextResponse.json(
      { success: false, error: error.message || "Internal server error" },
      { status: 500 }
    );
  }
}

