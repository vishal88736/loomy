/** Provider requests and receipt checks for file actions. */
import { ProviderError } from "./store.js";
import { type AdapterProxy, encodeDraft, ID_RE, normalizeRecipientEmail, RANGE_RE, assertMatch, asText } from "./adapter-input.js";

/** Run only after account and capability checks in invokeAdapter. */
export async function fileActions(
  capability: "gmail.draft.update" | "drive.create" | "drive.update" | "docs.update" | "sheets.update" | "slides.update",
  args: Record<string, unknown>,
  isLive: boolean,
  proxy: AdapterProxy,
) {
  switch (capability) {
    case "gmail.draft.update": {
      const draftId = assertMatch(args.draftId, ID_RE, "draft ID");
      const to = normalizeRecipientEmail(args.to);
      if (typeof args.subject === "string" && /[\x00-\x1F\x7F]/.test(args.subject)) {
        throw new ProviderError(400, "Invalid subject");
      }
      const subject = asText(args.subject, "subject", 500);
      if (typeof args.body === "string" && args.body.includes("\0")) {
        throw new ProviderError(400, "Invalid body");
      }
      const body = asText(args.body, "body", 10000);
      if (!isLive) {
        return {
          demo: true,
          draftId,
          messageId: `demo-msg-${draftId}`,
          to,
          subject,
          status: "draft",
          updated: true,
        };
      }
      const raw = encodeDraft({ to, subject, body });
      const res = await proxy<{
        id?: unknown;
        message?: { id?: unknown; threadId?: unknown; labelIds?: unknown } | null;
      } | null>(
        "gmail",
        `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}`,
        "PUT",
        { id: draftId, message: { raw } },
      );
      if (
        !res ||
        typeof res.id !== "string" ||
        res.id !== draftId ||
        !res.message ||
        typeof res.message !== "object" ||
        Array.isArray(res.message) ||
        typeof res.message.id !== "string" ||
        !res.message.id.trim() ||
        (res.message.labelIds !== undefined &&
          (!Array.isArray(res.message.labelIds) ||
            res.message.labelIds.includes("SENT") ||
            !res.message.labelIds.includes("DRAFT")))
      ) {
        throw new ProviderError(502, "Gmail did not confirm the updated draft");
      }
      return {
        draftId: res.id,
        messageId: res.message.id,
        ...(typeof res.message.threadId === "string" ? { threadId: res.message.threadId } : {}),
        to,
        subject,
        status: "draft",
        updated: true,
      };
    }

    case "drive.create": {
      if (typeof args.name === "string" && /[\x00-\x1F\x7F]/.test(args.name)) {
        throw new ProviderError(400, "Invalid file name");
      }
      const name = asText(args.name, "file name", 255);
      if (!isLive) {
        return {
          demo: true,
          id: "demo-drive-file",
          name,
          mimeType: "application/octet-stream",
          created: true,
        };
      }
      const res = await proxy<{
        id?: unknown;
        name?: unknown;
        mimeType?: unknown;
        webViewLink?: unknown;
      } | null>(
        "google-drive",
        "https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType,webViewLink",
        "POST",
        { name },
      );
      if (
        !res ||
        typeof res.id !== "string" ||
        !res.id.trim() ||
        typeof res.name !== "string" ||
        res.name !== name
      ) {
        throw new ProviderError(502, "Google Drive did not confirm the created file");
      }
      return {
        id: res.id,
        name: res.name,
        ...(typeof res.mimeType === "string" ? { mimeType: res.mimeType } : {}),
        ...(typeof res.webViewLink === "string" ? { webViewLink: res.webViewLink } : {}),
        created: true,
      };
    }

    case "drive.update": {
      const fileId = assertMatch(args.fileId, ID_RE, "file ID");
      if (typeof args.name === "string" && /[\x00-\x1F\x7F]/.test(args.name)) {
        throw new ProviderError(400, "Invalid file name");
      }
      const name = asText(args.name, "file name", 255);
      if (!isLive) {
        return {
          demo: true,
          id: fileId,
          name,
          updated: true,
        };
      }
      const res = await proxy<{
        id?: unknown;
        name?: unknown;
        mimeType?: unknown;
        webViewLink?: unknown;
      } | null>(
        "google-drive",
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,webViewLink`,
        "PATCH",
        { name },
      );
      if (
        !res ||
        typeof res.id !== "string" ||
        res.id !== fileId ||
        typeof res.name !== "string" ||
        res.name !== name
      ) {
        throw new ProviderError(502, "Google Drive did not confirm the renamed file");
      }
      return {
        id: res.id,
        name: res.name,
        ...(typeof res.mimeType === "string" ? { mimeType: res.mimeType } : {}),
        ...(typeof res.webViewLink === "string" ? { webViewLink: res.webViewLink } : {}),
        updated: true,
      };
    }

    case "docs.update": {
      const documentId = assertMatch(args.documentId, ID_RE, "document ID");
      if (typeof args.text === "string" && args.text.includes("\0")) {
        throw new ProviderError(400, "Invalid text");
      }
      const text = asText(args.text, "text", 10000);
      if (!isLive) {
        return {
          demo: true,
          documentId,
          appendedLength: text.length,
          text,
          updated: true,
        };
      }
      // Check whether the document already has non-empty content so appended text starts on a new line.
      type DocParagraph = { elements?: { textRun?: { content?: string } }[] };
      const existing = await proxy<{ body?: { content?: { paragraph?: DocParagraph }[] } } | null>(
        "google-docs",
        `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}`,
        "GET",
      );
      const existingText = (existing?.body?.content ?? [])
        .flatMap((el) => el.paragraph?.elements?.map((run) => run.textRun?.content ?? "") ?? [])
        .join("")
        .replace(/\n$/, "");
      const insertText = existingText.trim().length > 0 && !existingText.endsWith("\n") && !text.startsWith("\n")
        ? "\n" + text
        : text;
      const res = await proxy<{
        documentId?: unknown;
        replies?: unknown;
        writeControl?: { requiredRevisionId?: unknown } | null;
      } | null>(
        "google-docs",
        `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}:batchUpdate`,
        "POST",
        {
          requests: [
            {
              insertText: {
                endOfSegmentLocation: {},
                text: insertText,
              },
            },
          ],
        },
      );
      if (
        !res ||
        typeof res.documentId !== "string" ||
        res.documentId !== documentId ||
        !Array.isArray(res.replies) ||
        res.replies.length !== 1 ||
        !res.replies[0] ||
        typeof res.replies[0] !== "object" ||
        Array.isArray(res.replies[0])
      ) {
        throw new ProviderError(502, "Google Docs did not confirm the document update");
      }
      return {
        documentId: res.documentId,
        appendedLength: text.length,
        text,
        ...(typeof res.writeControl?.requiredRevisionId === "string"
          ? { revisionId: res.writeControl.requiredRevisionId }
          : {}),
        updated: true,
      };
    }

    case "sheets.update": {
      const spreadsheetId = assertMatch(args.spreadsheetId, ID_RE, "spreadsheet ID");
      const range = assertMatch(args.range, RANGE_RE, "cell range");
      const bangIndex = range.lastIndexOf("!");
      const cellRef = bangIndex > 0 ? range.slice(bangIndex + 1) : "";
      if (!/^[A-Za-z]{1,3}[1-9][0-9]{0,6}$/.test(cellRef)) {
        throw new ProviderError(400, "Range must target a single cell");
      }
      const value = asText(args.value, "value");
      if (!isLive) {
        return {
          demo: true,
          spreadsheetId,
          updatedRange: range,
          updatedCells: 1,
          value,
          updated: true,
        };
      }
      const res = await proxy<{
        spreadsheetId?: unknown;
        totalUpdatedRows?: unknown;
        totalUpdatedColumns?: unknown;
        totalUpdatedCells?: unknown;
        responses?: {
          spreadsheetId?: unknown;
          updatedRange?: unknown;
          updatedRows?: unknown;
          updatedColumns?: unknown;
          updatedCells?: unknown;
          updatedData?: { values?: unknown[][] } | null;
        }[];
      } | null>(
        "google-sheets",
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
        "POST",
        {
          valueInputOption: "RAW",
          includeValuesInResponse: true,
          data: [
            {
              range,
              values: [[value]],
            },
          ],
        },
      );
      if (
        !res ||
        typeof res.spreadsheetId !== "string" ||
        res.spreadsheetId !== spreadsheetId ||
        res.totalUpdatedCells !== 1 ||
        (res.totalUpdatedRows !== undefined && res.totalUpdatedRows !== 1) ||
        (res.totalUpdatedColumns !== undefined && res.totalUpdatedColumns !== 1) ||
        !Array.isArray(res.responses) ||
        res.responses.length !== 1
      ) {
        throw new ProviderError(502, "Google Sheets did not confirm the cell update");
      }
      const first = res.responses[0];
      if (
        !first ||
        typeof first !== "object" ||
        (first.spreadsheetId !== undefined && first.spreadsheetId !== spreadsheetId) ||
        first.updatedCells !== 1 ||
        (first.updatedRows !== undefined && first.updatedRows !== 1) ||
        (first.updatedColumns !== undefined && first.updatedColumns !== 1) ||
        typeof first.updatedRange !== "string"
      ) {
        throw new ProviderError(502, "Google Sheets did not confirm the cell update");
      }
      const updatedBang = first.updatedRange.lastIndexOf("!");
      if (updatedBang <= 0) {
        throw new ProviderError(502, "Google Sheets did not confirm the updated cell range");
      }
      const rawTargetSheet = range.slice(0, bangIndex);
      const normTargetSheet = (
        rawTargetSheet.startsWith("'") && rawTargetSheet.endsWith("'") && rawTargetSheet.length >= 2
          ? rawTargetSheet.slice(1, -1).replace(/''/g, "'")
          : rawTargetSheet
      ).toLowerCase();
      const rawUpdatedSheet = first.updatedRange.slice(0, updatedBang);
      const normUpdatedSheet = (
        rawUpdatedSheet.startsWith("'") && rawUpdatedSheet.endsWith("'") && rawUpdatedSheet.length >= 2
          ? rawUpdatedSheet.slice(1, -1).replace(/''/g, "'")
          : rawUpdatedSheet
      ).toLowerCase();
      const updatedCell = first.updatedRange.slice(updatedBang + 1).toUpperCase();
      if (normUpdatedSheet !== normTargetSheet || updatedCell !== cellRef.toUpperCase()) {
        throw new ProviderError(502, "Google Sheets updated a different cell than requested");
      }
      const values = first.updatedData?.values;
      if (!Array.isArray(values) || values.length !== 1 || !Array.isArray(values[0]) ||
          values[0].length !== 1 || values[0][0] !== value) {
        throw new ProviderError(502, "Google Sheets did not confirm the updated cell value");
      }
      return {
        spreadsheetId: res.spreadsheetId,
        updatedRange: first.updatedRange,
        updatedCells: first.updatedCells,
        value,
        updated: true,
      };
    }

    case "slides.update": {
      const presentationId = assertMatch(args.presentationId, ID_RE, "presentation ID");
      if (typeof args.find === "string" && args.find.includes("\0")) {
        throw new ProviderError(400, "Invalid find text");
      }
      const find = asText(args.find, "find text", 1000);
      if (typeof args.replacement === "string" && args.replacement.includes("\0")) {
        throw new ProviderError(400, "Invalid replacement text");
      }
      const replacement = asText(args.replacement, "replacement text", 1000);
      if (!isLive) {
        return {
          demo: true,
          presentationId,
          find,
          replacement,
          occurrencesChanged: 1,
          updated: true,
        };
      }
      const res = await proxy<{
        presentationId?: unknown;
        replies?: { replaceAllText?: { occurrencesChanged?: unknown } | null }[];
        writeControl?: { requiredRevisionId?: unknown } | null;
      } | null>(
        "google-slides",
        `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(presentationId)}:batchUpdate`,
        "POST",
        {
          requests: [
            {
              replaceAllText: {
                containsText: {
                  text: find,
                  matchCase: true,
                },
                replaceText: replacement,
              },
            },
          ],
        },
      );
      const first =
        res && Array.isArray(res.replies) && res.replies.length === 1 ? res.replies[0] : undefined;
      const replaceReceipt = first && typeof first === "object" ? first.replaceAllText : undefined;
      const rawOccurrences =
        replaceReceipt && typeof replaceReceipt === "object" && !Array.isArray(replaceReceipt)
          ? replaceReceipt.occurrencesChanged
          : undefined;
      if (
        !res ||
        typeof res.presentationId !== "string" ||
        res.presentationId !== presentationId ||
        !replaceReceipt ||
        typeof replaceReceipt !== "object" ||
        Array.isArray(replaceReceipt) ||
        (rawOccurrences !== undefined &&
          (typeof rawOccurrences !== "number" || !Number.isInteger(rawOccurrences) || rawOccurrences < 0))
      ) {
        throw new ProviderError(502, "Google Slides did not confirm the text replacement");
      }
      // Google Slides omits occurrencesChanged when replaceAllText matches 0 occurrences.
      const occurrencesChanged = rawOccurrences ?? 0;
      return {
        presentationId: res.presentationId,
        find,
        replacement,
        occurrencesChanged,
        ...(typeof res.writeControl?.requiredRevisionId === "string"
          ? { revisionId: res.writeControl.requiredRevisionId }
          : {}),
        updated: occurrencesChanged > 0,
      };
    }
  }
}

/** Google creates a blank document first. Fill and verify only that newly issued ID, under the same approval. */
export async function createDocument(args: Record<string, unknown>, isLive: boolean, proxy: AdapterProxy) {
  const title = asText(args.title, "document title", 200);
  if (args.text !== undefined && typeof args.text !== "string") throw new ProviderError(400, "Invalid document body");
  const trimmedSource = typeof args.text === "string" ? args.text.trim() : "";
  const source = trimmedSource ? asText(args.text, "document body", 4000).replace(/\r\n?/g, "\n") : "";
  const headings: { startIndex: number; endIndex: number; style: string; line: number }[] = [];
  // Docs ranges count UTF-16 code units, starting immediately after the initial section break.
  let offset = 1;
  const text = source ? source.split("\n").map((line, index) => {
    const match = /^(#{1,6})[ \t]+(.+)$/.exec(line);
    const content = match?.[2] ?? line;
    if (match) headings.push({ startIndex: offset, endIndex: offset + content.length, style: "HEADING_" + match[1].length, line: index });
    offset += content.length + 1;
    return content;
  }).join("\n") : "";
  if (!isLive) return { documentId: "demo-doc-created", url: "https://example.invalid/document/d/demo-doc-created/edit", title, ...(text ? { text } : {}), demo: true };
  const base = "https://docs.googleapis.com/v1/documents";
  const created = await proxy<{ documentId?: string; title?: string }>("google-docs", base, "POST", { title });
  if (!created?.documentId || !ID_RE.test(created.documentId)) throw new ProviderError(503, "Google Docs did not confirm creation");
  const { documentId } = created;
  const receipt = { documentId, title: created.title ?? title, url: "https://docs.google.com/document/d/" + documentId + "/edit" };
  if (!text) return receipt;

  const url = base + "/" + documentId;
  const requests = [
    { insertText: { location: { index: 1 }, text } },
    ...headings.map(({ startIndex, endIndex, style }) => ({
      updateParagraphStyle: { range: { startIndex, endIndex }, paragraphStyle: { namedStyleType: style }, fields: "namedStyleType" },
    })),
  ];
  let result: { documentId?: string; replies?: unknown[] };
  try {
    result = await proxy<{ documentId?: string; replies?: unknown[] }>("google-docs", url + ":batchUpdate", "POST", { requests });
  } catch {
    throw new ProviderError(503, `Google Docs created blank document ${documentId} (${receipt.url}), but writing content failed.`);
  }
  if (result?.documentId !== documentId || result.replies?.length !== requests.length) {
    throw new ProviderError(503, `Google Docs created document ${documentId} (${receipt.url}), but did not confirm the document content.`);
  }
  type Paragraph = { elements?: { textRun?: { content?: string } }[]; paragraphStyle?: { namedStyleType?: string } };
  const saved = await proxy<{ documentId?: string; body?: { content?: { paragraph?: Paragraph }[] } }>("google-docs", url, "GET");
  const paragraphs = saved?.body?.content?.flatMap(row => row.paragraph ? [row.paragraph] : []) ?? [];
  const actual = paragraphs.flatMap(p => p.elements?.map(e => e.textRun?.content ?? "") ?? []).join("");
  if (saved?.documentId !== documentId || actual.replace(/\n$/, "") !== text ||
      headings.some(h => paragraphs[h.line]?.paragraphStyle?.namedStyleType !== h.style)) {
    throw new ProviderError(503, "Could not verify the document text and headings.");
  }
  return { ...receipt, verified: true };
}
