"use strict";

const { buildClassSessionsSchedule } = require("./admin.repository");
const { readImportXlsx } = require("./admin.import-workbook");

const MAX_ROWS = 5000;
const MAX_STUDENTS = 30;
const VIETNAM_OFFSET_MINUTES = 420;

function invalid(message) {
  return Object.assign(new Error(message), { status: 400, code: "INVALID_CLASS_IMPORT" });
}

function value(row, col) {
  return row.getCell(col).value;
}

function text(row, col, max = 100) {
  const cell = value(row, col);
  const result = typeof cell === "string" || typeof cell === "number"
    ? String(cell).trim()
    : cell?.hyperlink ? String(cell.text ?? "").trim() : "";
  if (result.length > max) throw invalid("Dòng " + row.number + ": cột " + col + " quá dài.");
  return result;
}

function isoDate(input, rowNumber) {
  if (input == null || input === "") return null;
  let day;
  if (input instanceof Date && Number.isFinite(input.getTime())) {
    day = input.toISOString().slice(0, 10);
  } else if (typeof input === "string") {
    const raw = input.trim();
    const dmy = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    day = dmy ? dmy[3] + "-" + dmy[2].padStart(2, "0") + "-" + dmy[1].padStart(2, "0") : raw;
  }
  const parsed = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(day + "T00:00:00Z") : null;
  if (!parsed || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw invalid("Dòng " + rowNumber + ": ngày học không hợp lệ (YYYY-MM-DD hoặc DD/MM/YYYY).");
  }
  return day;
}

function timeRange(raw, rowNumber) {
  const time = raw.replace(/\s/g, "");
  const match = time.match(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/);
  if (!match || time.slice(0, 5) >= time.slice(6)) {
    throw invalid("Dòng " + rowNumber + ": giờ học phải có dạng HH:mm-HH:mm, giờ kết thúc sau giờ bắt đầu.");
  }
  return time;
}

function readRows(sheet, consume, max = MAX_ROWS) {
  if (!sheet) return;
  if (sheet.rowCount > max + 1) throw invalid("Sheet " + sheet.name + " vượt giới hạn " + max + " dòng.");
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber > 1) consume(row);
  });
}

async function parseClassImport(fileBuffer) {
  const workbook = await readImportXlsx(fileBuffer);
  const [main, ...extra] = workbook.worksheets;
  const byClass = new Map();
  const people = new Map();
  const emailsByRoleAndCode = new Map();
  const subjectDepartments = new Map();
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  function addPerson(person, row) {
    const { email, code, role, fullName, departmentCode } = person;
    const key = `${role}:${code}`;
    const current = people.get(email);
    if ((current && (current.role !== role || current.code !== code ||
        current.fullName !== fullName || (role === "student" && current.departmentCode !== departmentCode))) ||
        (emailsByRoleAndCode.has(key) && emailsByRoleAndCode.get(key) !== email)) {
      throw invalid(`Dòng ${row}: mã, email hoặc thông tin của ${email} không thống nhất.`);
    }
    if (!current) people.set(email, person);
    emailsByRoleAndCode.set(key, email);
  }

  readRows(main, (row) => {
    const studentCode = text(row, 1).toUpperCase();
    const studentName = text(row, 2, 255);
    const studentEmail = text(row, 3, 254).toLowerCase();
    const departmentCode = text(row, 4).toUpperCase();
    const semesterCode = text(row, 5).toUpperCase();
    const classCode = text(row, 6).toUpperCase();
    const subjectCode = text(row, 7).toUpperCase();
    const lecturerCode = text(row, 8).toUpperCase();
    const lecturerName = text(row, 9, 255);
    const lecturerEmail = text(row, 10, 254).toLowerCase();
    if (!studentCode || !studentName || !departmentCode || !semesterCode || !classCode || !subjectCode ||
        !validEmail.test(studentEmail) || !validEmail.test(lecturerEmail) || !lecturerCode || !lecturerName) {
      throw invalid(`Dòng ${row.number}: cần đủ 10 cột, gồm mã và tên sinh viên/giảng viên, email hợp lệ, khoa, học kỳ, lớp và môn.`);
    }
    addPerson({ email: studentEmail, code: studentCode, fullName: studentName, departmentCode, role: "student" }, row.number);
    addPerson({ email: lecturerEmail, code: lecturerCode, fullName: lecturerName, departmentCode, role: "lecturer" }, row.number);
    if (subjectDepartments.has(subjectCode) && subjectDepartments.get(subjectCode) !== departmentCode) {
      throw invalid("Môn " + subjectCode + " có nhiều mã khoa trong cùng file.");
    }
    subjectDepartments.set(subjectCode, departmentCode);
    const totalSlots = value(row, 13) == null || value(row, 13) === "" ? 20 : Number(value(row, 13));
    if (!Number.isInteger(totalSlots) || totalSlots < 1 || totalSlots > 60) {
      throw invalid("Dòng " + row.number + ": số buổi phải là số nguyên từ 1 đến 60.");
    }
    const scheduleText = text(row, 11, 255);
    const startDate = isoDate(value(row, 12), row.number);
    const rowSpec = { departmentCode, semesterCode, subjectCode, lecturerEmail, scheduleText, startDate, totalSlots };
    const classKey = `${semesterCode}\u0000${classCode}`;
    const entry = byClass.get(classKey);
    if (entry && Object.keys(rowSpec).some(key => entry[key] !== rowSpec[key])) {
      throw invalid("Dòng " + row.number + ": thông tin của lớp " + classCode + " không thống nhất.");
    }
    const group = entry || {
      ...rowSpec, classCode, students: new Map(), explicitSlots: new Map(),
      lecturerName,
    };
    group.students.set(studentEmail, studentCode);
    if (group.students.size > MAX_STUDENTS) throw invalid("Lớp " + classCode + " vượt giới hạn 30 sinh viên.");
    byClass.set(classKey, group);
  });
  if (!byClass.size) throw invalid("Sheet đầu tiên không có dữ liệu lớp học.");

  const slots = extra.find(ws => /^(slots?|lịch học|lich hoc|sessions?)$/i.test(ws.name.trim()));
  const classesByCode = new Map();
  for (const group of byClass.values()) {
    classesByCode.set(group.classCode, classesByCode.has(group.classCode) ? null : group);
  }
  readRows(slots, (row) => {
    const code = text(row, 1).toUpperCase();
    const group = classesByCode.get(code);
    const number = Number(value(row, 2));
    if (!group || !Number.isInteger(number) || number < 1 || number > group.totalSlots || group.explicitSlots.has(number)) {
      throw invalid(`Sheet Slots, dòng ${row.number}: mã lớp phải xác định duy nhất một lớp và số buổi không được trùng.`);
    }
    const date = isoDate(value(row, 3), row.number);
    if (!date) throw invalid("Sheet Slots, dòng " + row.number + ": thiếu ngày học.");
    group.explicitSlots.set(number, {
      slot_number: number, date, time: timeRange(text(row, 4), row.number),
      title: text(row, 5, 255), content: text(row, 6, 5000),
    });
  }, 12000);
  for (const group of byClass.values()) {
    if (group.explicitSlots.size && group.explicitSlots.size !== group.totalSlots) {
      throw invalid("Sheet Slots chưa đủ " + group.totalSlots + " buổi cho lớp " + group.classCode + ".");
    }
  }

  const catalog = new Map();
  const catalogSheet = extra.find(ws => /^(môn học|mon hoc|subjects)$/i.test(ws.name.trim()));
  readRows(catalogSheet, (row) => {
    const code = text(row, 1).toUpperCase();
    const name = text(row, 2, 255);
    const departmentCode = text(row, 3).toUpperCase();
    const departmentName = text(row, 4, 255);
    if (!code || !name || !departmentCode || catalog.has(code) ||
        (subjectDepartments.has(code) && subjectDepartments.get(code) !== departmentCode)) {
      throw invalid("Sheet Môn học, dòng " + row.number + ": mã môn hoặc khoa không hợp lệ.");
    }
    catalog.set(code, { name, departmentName });
  });
  return { classes: [...byClass.values()], catalog, people: [...people.values()] };
}

function buildImportedSchedule(group, semesterStart) {
  const explicitSlots = [...group.explicitSlots.values()];
  const startDateStr = group.startDate || group.explicitSlots.get(1)?.date || semesterStart;
  if (!startDateStr) {
    throw invalid("Lớp " + group.classCode + ": cần ngày bắt đầu học hoặc một học kỳ đã có ngày bắt đầu.");
  }
  const { scheduleText, sessions } = buildClassSessionsSchedule({
    scheduleText: group.scheduleText || undefined,
    startDateStr, explicitSlots, totalSlots: group.totalSlots,
    timezoneOffsetMinutes: VIETNAM_OFFSET_MINUTES,
  });
  for (const session of sessions) {
    session.slot_time = timeRange(session.slot_time.replace(/\b(\d):/g, "0$1:"), group.classCode);
  }
  const times = sessions.map(slot => slot.learning_date);
  if (new Set(times).size !== times.length || times.some((time, i) => i > 0 && time < times[i - 1])) {
    throw invalid("Lớp " + group.classCode + ": số buổi phải theo thứ tự ngày giờ và không trùng.");
  }
  return { scheduleText, sessions };
}

function validateScheduleConflicts(classes) {
  const schedules = new Map();
  for (const group of classes) {
    const times = group.sessions.map(session => {
      const [start, finish] = session.slot_time.split("-").map(clock => {
        const [hours, minutes] = clock.split(":").map(Number);
        return hours * 60 + minutes;
      });
      const timestamp = Date.parse(session.learning_date);
      return { start: timestamp, end: timestamp + (finish - start) * 60_000, code: group.classCode };
    });
    for (const email of [group.lecturerEmail, ...group.students.keys()]) {
      if (!schedules.has(email)) schedules.set(email, []);
      schedules.get(email).push(...times);
    }
  }
  for (const [email, sessions] of schedules) {
    sessions.sort((a, b) => a.start - b.start);
    for (let index = 1; index < sessions.length; index++) {
      const previous = sessions[index - 1];
      const current = sessions[index];
      if (previous.end > current.start) {
        throw invalid(`Trùng giờ học của ${email} giữa lớp ${previous.code} và ${current.code}.`);
      }
    }
  }
}

module.exports = { parseClassImport, buildImportedSchedule, validateScheduleConflicts, MAX_STUDENTS };
