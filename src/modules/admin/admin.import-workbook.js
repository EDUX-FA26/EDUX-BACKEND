"use strict";

const AdmZip = require("adm-zip");
const ExcelJS = require("exceljs");
const { Readable } = require("node:stream");

const SPREADSHEET_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

function importError(message, code = "INVALID_IMPORT_FILE") {
  return Object.assign(new Error(message), { status: 400, code });
}

function isZip(buffer) {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
}

function normalizeSpreadsheetTags(xml) {
  const root = xml.match(/<(\w[\w.-]*):[\w.-]+\b[^>]*>/);
  if (!root) return xml;
  const namespaces = [...root[0].matchAll(/\bxmlns:([\w.-]+)\s*=\s*(['"])(.*?)\2/g)];
  if (!namespaces.some(([, prefix, , uri]) => prefix === root[1] && uri === SPREADSHEET_NS)) return xml;

  // ExcelJS matches tag names literally, so it expects SpreadsheetML in the default namespace.
  const withDefaultNamespace = /\sxmlns\s*=/.test(root[0])
    ? xml
    : xml.slice(0, root.index) + root[0].replace(/(\/?>)$/, ` xmlns="${SPREADSHEET_NS}"$1`) + xml.slice(root.index + root[0].length);
  return withDefaultNamespace.replace(
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|(<\/?)([\w.-]+):(?=[\w.-])/g,
    (tag, opening, prefix) => prefix === root[1] ? opening : tag
  );
}

async function readImportXlsx(buffer) {
  if (!isZip(buffer)) throw importError("Vui lòng lưu file dưới dạng Excel Workbook (.xlsx) rồi nhập lại.");
  try {
    const archive = new AdmZip(buffer);
    const entries = archive.getEntries();
    if (!archive.getEntry("xl/workbook.xml") ||
        entries.reduce((size, entry) => size + entry.header.size, 0) > MAX_UNCOMPRESSED_BYTES) {
      throw importError("File Excel không hợp lệ hoặc chứa quá nhiều dữ liệu. Vui lòng kiểm tra file rồi nhập lại.");
    }

    let repaired = false;
    for (const entry of entries) {
      if (!/^xl\/(?:workbook|styles|sharedStrings|worksheets\/sheet\d+)\.xml$/.test(entry.entryName)) continue;
      const xml = entry.getData().toString("utf8");
      const normalized = normalizeSpreadsheetTags(xml);
      if (xml === normalized) continue;
      archive.updateFile(entry.entryName, Buffer.from(normalized, "utf8"));
      repaired = true;
    }
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(repaired ? archive.toBuffer() : buffer);
    return workbook;
  } catch (error) {
    if (error.code === "INVALID_IMPORT_FILE") throw error;
    throw importError("Không đọc được file Excel. Hãy mở file, lưu lại dưới dạng .xlsx và thử lại.");
  }
}

async function readUserImportSheet(buffer, filename) {
  if (isZip(buffer)) return (await readImportXlsx(buffer)).worksheets[0];
  if (!/\.csv$/i.test(filename)) {
    throw importError("Chọn file Excel Workbook (.xlsx) hoặc CSV UTF-8 (.csv). Với file .xls, hãy dùng Save As để chuyển định dạng.");
  }
  try {
    const csv = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    if (csv.includes("\0")) throw importError("File CSV phải được lưu với mã hóa UTF-8.");
    const header = csv.split(/\r?\n/, 1)[0].replace(/"(?:[^"]|"")*"/g, "");
    const delimiter = header.includes(";") && !header.includes(",") ? ";" : ",";
    const workbook = new ExcelJS.Workbook();
    return await workbook.csv.read(Readable.from([csv]), { map: value => value, parserOptions: { delimiter } });
  } catch (error) {
    if (error.code === "INVALID_IMPORT_FILE") throw error;
    throw importError("Không đọc được file CSV. Hãy lưu lại dưới dạng CSV UTF-8 và thử lại.");
  }
}

module.exports = { importError, readImportXlsx, readUserImportSheet };
