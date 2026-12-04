"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const AdmZip = require("adm-zip");
const ExcelJS = require("exceljs");
const { pool } = require("../src/config/db.config");
const adminService = require("../src/modules/admin/admin.service");
const schoolUsersRepository = require("../src/modules/admin/admin.school-users.repository");

const tenant = { schoolId: "test-school", userId: "test-admin" };

function mockImport(t) {
  return t.mock.method(schoolUsersRepository, "importSchoolUsers", async ({ schoolId, actorUserId, records }) => {
    assert.equal(schoolId, tenant.schoolId);
    assert.equal(actorUserId, tenant.userId);
    return {
      importedUsers: records.length,
      skippedUsers: 0,
      results: records.map(record => ({ row: record.rowNumber, email: record.email, status: "created" })),
      credentials: [],
    };
  });
}

async function makeWorkbook(rows) {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Users").addRows(rows);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function prefixSpreadsheetXml(buffer) {
  const archive = new AdmZip(buffer);
  for (const name of ["xl/workbook.xml", "xl/worksheets/sheet1.xml", "xl/sharedStrings.xml", "xl/styles.xml"]) {
    const xml = archive.getEntry(name).getData().toString("utf8")
      .replace('xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"',
        'xmlns:s="http://schemas.openxmlformats.org/spreadsheetml/2006/main"')
      .replace(/(<\/?)([a-zA-Z][\w.-]*)(?=[ >\/])/g, "$1s:$2");
    archive.updateFile(name, Buffer.from(xml));
  }
  return archive.toBuffer();
}

test("imports ordinary XLSX and XLSX with prefixed SpreadsheetML tags", async t => {
  const write = mockImport(t);
  const normal = await makeWorkbook([
    ["Full Name", "Email", "Role", "Student Code"],
    ["Nguyễn Văn A", { text: "a@example.test", hyperlink: "mailto:a@example.test" }, "student", "DE27001"],
  ]);
  for (const file of [normal, prefixSpreadsheetXml(normal)]) {
    const result = await adminService.importUsersData(file, "users.xlsx", tenant);
    assert.equal(result.importedUsers, 1);
  }
  assert.deepEqual(write.mock.calls[1].arguments[0].records.map(record => (
    [record.full_name, record.email, record.role, record.student_code]
  )), [["Nguyễn Văn A", "a@example.test", "student", "DE27001"]]);
});

test("reads CSV UTF-8 headers in Vietnamese, preserves codes and reports invalid rows", async t => {
  const write = mockImport(t);
  const csv = Buffer.from("\uFEFFEmail;Họ và tên;MSSV;Vai trò\r\na@example.test;Nguyễn Văn A;00017;Sinh viên\r\ninvalid;Trần Văn B;00018;Giảng viên\r\nb@example.test;Lê Văn B;;Giảng viên\r\n");
  const result = await adminService.importUsersData(csv, "users.csv", tenant);
  assert.equal(result.importedUsers, 2);
  assert.equal(result.skippedUsers, 1);
  assert.deepEqual(result.results.map(row => row.status), ["created", "skipped", "created"]);
  const { records } = write.mock.calls[0].arguments[0];
  assert.equal(records[0].student_code, "00017");
  assert.equal(records[1].role, "lecturer");
});

test("returns a validation error for a corrupt workbook, XLS or the wrong template", async t => {
  const write = mockImport(t);
  await assert.rejects(adminService.importUsersData(Buffer.from("PK\x03\x04broken"), "bad.xlsx", tenant),
    { status: 400, code: "INVALID_IMPORT_FILE" });
  await assert.rejects(adminService.importUsersData(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), "old.xls", tenant),
    { status: 400, code: "INVALID_IMPORT_FILE" });
  const classes = await makeWorkbook([["Mã SV", "Tên SV", "Email SV", "Mã Khoa", "Kỳ học", "Mã lớp"]]);
  await assert.rejects(adminService.importUsersData(classes, "classes.xlsx", tenant),
    { status: 400, code: "INVALID_IMPORT_HEADER" });
  assert.equal(write.mock.callCount(), 0);
});

test("create and import roll back and report a retryable error if the school is busy", async t => {
  const commands = [];
  let released = 0;
  t.mock.method(pool, "connect", async () => ({
    async query(sql) {
      if (sql.includes("FOR UPDATE")) throw Object.assign(new Error("lock timeout"), { code: "55P03" });
      commands.push(sql);
    },
    release() { released++; },
  }));
  const context = { schoolId: tenant.schoolId, actorUserId: tenant.userId };
  for (const operation of [schoolUsersRepository.createSchoolUser, schoolUsersRepository.importSchoolUsers]) {
    await assert.rejects(operation(context), { status: 409, code: "SCHOOL_WRITE_BUSY" });
  }
  assert.deepEqual(commands, ["BEGIN", "SET LOCAL lock_timeout = '5s'", "ROLLBACK",
    "BEGIN", "SET LOCAL lock_timeout = '5s'", "ROLLBACK"]);
  assert.equal(released, 2);
});
