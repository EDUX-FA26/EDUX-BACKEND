"use strict";

const { randomBytes } = require("node:crypto");
const bcrypt = require("bcryptjs");
const { withSchoolWrite } = require("./admin.school-write");
const { assertStudentQuotaAvailable } = require("../schools/schoolSubscription.helper");
const { requireSchoolAdminForWrite } = require("./admin.school-classes.repository");
const { buildImportedSchedule, validateScheduleConflicts, MAX_STUDENTS } = require("./admin.class-import");

function conflict(message) {
  return Object.assign(new Error(message), { status: 409, code: "CLASS_IMPORT_CONFLICT" });
}

function byCode(rows) {
  return new Map(rows.map(row => [row.code.toUpperCase(), row]));
}

function localDay(timestamp) {
  return new Date(Date.parse(timestamp) + 7 * 60 * 60_000).toISOString().slice(0, 10);
}

async function prepareSemesters(client, schoolId, classes) {
  const codes = [...new Set(classes.map(group => group.semesterCode))];
  const { rows } = await client.query(`
    SELECT id, code, is_active, is_locked,
           (start_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS start_date,
           (end_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS end_date
    FROM public.semesters WHERE school_id = $1 AND upper(code) = ANY($2::text[])
    FOR UPDATE`, [schoolId, codes]);
  const semesters = byCode(rows);
  const existingCount = semesters.size;
  const dates = new Map();
  for (const group of classes) {
    const start = group.startDate || group.explicitSlots.get(1)?.date;
    if (start && (!dates.has(group.semesterCode) || start < dates.get(group.semesterCode))) {
      dates.set(group.semesterCode, start);
    }
  }

  const plannedClasses = classes.map(group => {
    const semester = semesters.get(group.semesterCode);
    if (semester && (semester.is_locked || !semester.is_active)) {
      throw conflict(`Học kỳ ${group.semesterCode} đã đóng hoặc bị khóa.`);
    }
    return { ...group, ...buildImportedSchedule(group, semester?.start_date || dates.get(group.semesterCode)) };
  });
  validateScheduleConflicts(plannedClasses);

  for (const code of codes) {
    const termClasses = plannedClasses.filter(group => group.semesterCode === code);
    const classDays = termClasses.flatMap(group => [
      localDay(group.sessions[0].learning_date), localDay(group.sessions.at(-1).learning_date),
    ]).sort();
    const start = classDays[0];
    const end = classDays.at(-1);
    const semester = semesters.get(code);
    if (semester) {
      if (start < semester.start_date || end > semester.end_date) {
        throw conflict(`Lịch học vượt ngoài thời gian của học kỳ ${code} (${semester.start_date} – ${semester.end_date}).`);
      }
      continue;
    }
    const academicYear = Number(start.slice(0, 4)) - (start.slice(5, 7) < "08" ? 1 : 0);
    const created = await client.query(`
      INSERT INTO public.semesters (school_id, code, name, academic_year, start_date, end_date)
      VALUES ($1, $2, $2, $3, $4::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh',
              (GREATEST($5::date, $4::date + 1) + TIME '23:59:59') AT TIME ZONE 'Asia/Ho_Chi_Minh') RETURNING id`,
    [schoolId, code, `${academicYear}-${academicYear + 1}`, start, end]);
    semesters.set(code, created.rows[0]);
  }
  return { semesters, plannedClasses, importedSemesters: semesters.size - existingCount };
}

async function prepareCatalog(client, schoolId, classes, catalog) {
  const usedSubjects = new Map(classes.map(group => [group.subjectCode, group.departmentCode]));
  const departmentNames = new Map();
  for (const [code, departmentCode] of usedSubjects) {
    const name = catalog.get(code)?.departmentName;
    if (!departmentNames.has(departmentCode) || name) departmentNames.set(departmentCode, name || departmentCode);
  }
  const departments = byCode((await client.query(`
    SELECT id, code, is_active FROM public.departments
    WHERE school_id = $1 AND upper(code) = ANY($2::text[])`,
  [schoolId, [...departmentNames.keys()]])).rows);
  for (const [code, name] of departmentNames) {
    const existing = departments.get(code);
    if (existing?.is_active === false) throw conflict(`Khoa ${code} đang ngừng hoạt động.`);
    if (existing) continue;
    const { rows } = await client.query(`
      INSERT INTO public.departments (school_id, code, name, is_active)
      VALUES ($1, $2, $3, TRUE) RETURNING id`, [schoolId, code, name]);
    departments.set(code, rows[0]);
  }

  const subjects = byCode((await client.query(`
    SELECT id, code, department_id, is_active FROM public.subjects
    WHERE school_id = $1 AND upper(code) = ANY($2::text[]) FOR UPDATE`,
  [schoolId, [...usedSubjects.keys()]])).rows);
  const existingCount = subjects.size;
  for (const [code, departmentCode] of usedSubjects) {
    const departmentId = departments.get(departmentCode).id;
    const existing = subjects.get(code);
    if (existing && (!existing.is_active || (existing.department_id && existing.department_id !== departmentId))) {
      throw conflict(`Môn ${code} đã có nhưng khác khoa ${departmentCode} hoặc đang ngừng hoạt động.`);
    }
    if (existing) {
      if (!existing.department_id) {
        await client.query(`UPDATE public.subjects SET department_id = $3, updated_at = NOW()
          WHERE school_id = $1 AND id = $2`, [schoolId, existing.id, departmentId]);
      }
      continue;
    }
    const { rows } = await client.query(`
      INSERT INTO public.subjects (school_id, code, name, department_id, credits)
      VALUES ($1, $2, $3, $4, 0) RETURNING id`, [schoolId, code, catalog.get(code)?.name || code, departmentId]);
    subjects.set(code, rows[0]);
  }
  return { departments, subjects, importedSubjects: subjects.size - existingCount };
}

async function resolvePeople(client, schoolId, people, departments) {
  const { rows } = await client.query(`
    SELECT u.id, lower(u.email) AS email, u.is_active, sm.role, sm.status,
           mp.student_code, mp.staff_code, mp.department_id
    FROM public.users u
    LEFT JOIN public.school_memberships sm ON sm.school_id = $1 AND sm.user_id = u.id
    LEFT JOIN public.school_member_profiles mp ON mp.school_id = $1 AND mp.user_id = u.id
    WHERE lower(u.email) = ANY($2::text[])`, [schoolId, people.map(person => person.email)]);
  const accounts = new Map(rows.map(account => [account.email, account]));
  const added = [];
  const profiles = [];
  for (const person of people) {
    const account = accounts.get(person.email);
    if (account && (!account.is_active || (account.role && (account.role !== person.role || account.status !== "active")))) {
      throw conflict(`Tài khoản ${person.email} bị khóa hoặc có vai trò khác trong trường.`);
    }
    const code = person.role === "student" ? account?.student_code : account?.staff_code;
    if (code && code.toUpperCase() !== person.code) {
      throw conflict(`Mã ${person.code} trong file khác hồ sơ của ${person.email}.`);
    }
    const departmentId = departments.get(person.departmentCode).id;
    if (person.role === "student" && account?.department_id && account.department_id !== departmentId) {
      throw conflict(`Sinh viên ${person.email} đã thuộc một khoa khác trong trường.`);
    }
    if (!account?.role) added.push(person);
    if (!account?.role || !code || !account.department_id) {
      profiles.push({
        email: person.email, department_id: departmentId,
        student_code: person.role === "student" ? person.code : null,
        staff_code: person.role === "lecturer" ? person.code : null,
      });
    }
  }

  const duplicated = await client.query(`
    SELECT COALESCE(existing.student_code, existing.staff_code) AS code, incoming.email
    FROM jsonb_to_recordset($2::jsonb) AS incoming(email text, student_code text, staff_code text)
    JOIN public.school_member_profiles existing ON existing.school_id = $1
      AND (upper(existing.student_code) = incoming.student_code OR upper(existing.staff_code) = incoming.staff_code)
    JOIN public.users owner ON owner.id = existing.user_id
    WHERE lower(owner.email) <> incoming.email LIMIT 1`, [schoolId, JSON.stringify(profiles)]);
  if (duplicated.rowCount) {
    const { code, email } = duplicated.rows[0];
    throw conflict(`Mã ${code} của ${email} đã thuộc tài khoản khác trong trường.`);
  }
  await assertStudentQuotaAvailable(client, schoolId, added.filter(person => person.role === "student").length);

  const newAccounts = added.filter(person => !accounts.has(person.email));
  if (newAccounts.length > 250) {
    throw conflict("Tối đa 250 tài khoản mới mỗi lần nhập khung đào tạo. Hãy nhập trước danh sách người dùng rồi thử lại.");
  }
  const credentials = [];
  const newUsers = [];
  for (const person of newAccounts) {
    const password = randomBytes(18).toString("base64url");
    const usernamePrefix = person.email.split("@")[0].replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 60) || "user";
    credentials.push({ email: person.email, role: person.role, password });
    newUsers.push({
      email: person.email,
      username: `${usernamePrefix}_${randomBytes(8).toString("hex")}`,
      password_hash: await bcrypt.hash(password, 10),
      full_name: person.fullName,
    });
  }
  if (newUsers.length) {
    const created = await client.query(`
      WITH input AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(email text, username text, password_hash text, full_name text)
      ), inserted AS (
        INSERT INTO public.users (email, username, password_hash, role, is_active, must_change_password)
        SELECT email, username, password_hash, 'student', TRUE, TRUE FROM input ORDER BY email
        RETURNING id, email
      ), profiles AS (
        INSERT INTO public.user_profiles (user_id, full_name)
        SELECT inserted.id, input.full_name FROM inserted JOIN input USING (email)
      )
      SELECT id, email FROM inserted`, [JSON.stringify(newUsers)]);
    for (const account of created.rows) accounts.set(account.email, account);
  }

  for (const role of ["student", "lecturer"]) {
    const ids = added.filter(person => person.role === role).map(person => accounts.get(person.email).id);
    if (ids.length) {
      await client.query(`
        INSERT INTO public.school_memberships (school_id, user_id, role, status)
        SELECT $1, id, $2, 'active' FROM unnest($3::uuid[]) AS users(id)`, [schoolId, role, ids]);
    }
  }
  if (profiles.length) {
    await client.query(`
      INSERT INTO public.school_member_profiles AS existing (school_id, user_id, student_code, staff_code, department_id)
      SELECT $1, user_id, student_code, staff_code, department_id
      FROM jsonb_to_recordset($2::jsonb) AS r(user_id uuid, student_code text, staff_code text, department_id uuid)
      ON CONFLICT (school_id, user_id) DO UPDATE SET
        student_code = COALESCE(existing.student_code, EXCLUDED.student_code),
        staff_code = COALESCE(existing.staff_code, EXCLUDED.staff_code),
        department_id = COALESCE(existing.department_id, EXCLUDED.department_id), updated_at = NOW()`,
    [schoolId, JSON.stringify(profiles.map(profile => ({ ...profile, user_id: accounts.get(profile.email).id })))]);
  }
  return { accounts, importedUsers: added.length, credentials };
}

async function writeClass(client, schoolId, group, semesterId, subjectId, accounts) {
  const lecturerId = accounts.get(group.lecturerEmail).id;
  const existing = await client.query(`
    SELECT id, lecturer_id, subject_id, max_students, is_active FROM public.classes
    WHERE school_id = $1 AND semester_id = $2 AND upper(class_code) = $3
    FOR UPDATE`, [schoolId, semesterId, group.classCode]);
  let classRow = existing.rows[0];
  if (classRow && (existing.rowCount !== 1 || !classRow.is_active ||
      classRow.lecturer_id !== lecturerId || classRow.subject_id !== subjectId)) {
    throw conflict(`Lớp ${group.classCode} đã tồn tại với thông tin môn hoặc giảng viên khác, hoặc đang ngừng hoạt động.`);
  }
  if (!classRow) {
    const { rows } = await client.query(`
      INSERT INTO public.classes (school_id, class_code, semester_id, subject_id, lecturer_id, max_students, schedule_text)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, max_students`,
    [schoolId, group.classCode, semesterId, subjectId, lecturerId, MAX_STUDENTS, group.scheduleText]);
    classRow = rows[0];
  }
  const classId = classRow.id;
  const previous = existing.rowCount ? (await client.query(`
    SELECT session_no, learning_date, slot_time FROM public.sessions
    WHERE school_id = $1 AND class_id = $2 ORDER BY session_no`, [schoolId, classId])).rows : [];
  if (previous.length && (previous.length !== group.sessions.length || previous.some((slot, index) => {
    const imported = group.sessions[index];
    return slot.session_no !== imported.session_no || Date.parse(slot.learning_date) !== Date.parse(imported.learning_date) ||
      slot.slot_time?.replace(/\s/g, "") !== imported.slot_time;
  }))) {
    throw conflict(`Lịch của lớp ${group.classCode} khác lịch đã lưu. Hãy kiểm tra lịch trước khi nhập lại.`);
  }
  if (!previous.length) {
    await client.query(`
      INSERT INTO public.sessions (school_id, class_id, session_no, title, note, learning_date, slot_time, is_published)
      SELECT $1, $2, session_no, title, note, learning_date, slot_time, TRUE
      FROM jsonb_to_recordset($3::jsonb) AS r(session_no int, title text, note text, learning_date timestamptz, slot_time text)`,
    [schoolId, classId, JSON.stringify(group.sessions)]);
  }

  const students = [...group.students.keys()].map(email => accounts.get(email).id);
  const { rows: enrolled } = existing.rowCount ? await client.query(`
    SELECT student_id, status FROM public.class_members WHERE school_id = $1 AND class_id = $2`,
  [schoolId, classId]) : { rows: [] };
  const active = new Set(enrolled.filter(row => row.status == null || row.status === "active").map(row => row.student_id));
  const additions = students.filter(id => !active.has(id));
  if (classRow.max_students != null && active.size + additions.length > classRow.max_students) {
    throw conflict(`Lớp ${group.classCode} vượt sĩ số tối đa (${classRow.max_students}).`);
  }
  if (additions.length) {
    const saved = await client.query(`
      INSERT INTO public.class_members AS existing (school_id, class_id, student_id, status)
      SELECT $1, $2, id, 'active' FROM unnest($3::uuid[]) AS students(id)
      ON CONFLICT (class_id, student_id) DO UPDATE SET status = 'active', updated_at = NOW()
      WHERE existing.school_id = EXCLUDED.school_id`, [schoolId, classId, additions]);
    if (saved.rowCount !== additions.length) throw conflict(`Lớp ${group.classCode} có dữ liệu thành viên không nhất quán.`);
  }
  return { created: !existing.rowCount, members: additions.length, sessions: previous.length ? 0 : group.sessions.length };
}

async function importSchoolClasses({ schoolId, actorUserId, classes, catalog, people }) {
  try {
    return await withSchoolWrite(async client => {
      await requireSchoolAdminForWrite(client, schoolId, actorUserId);
      const { semesters, plannedClasses, importedSemesters } = await prepareSemesters(client, schoolId, classes);
      const { departments, subjects, importedSubjects } = await prepareCatalog(client, schoolId, classes, catalog);
      const { accounts, importedUsers, credentials } = await resolvePeople(client, schoolId, people, departments);
      const result = { importedUsers, importedSemesters, importedSubjects, importedClasses: 0, importedMembers: 0, importedSessions: 0, createdClassesInfo: [], credentials };
      for (const group of plannedClasses) {
        const saved = await writeClass(client, schoolId, group, semesters.get(group.semesterCode).id,
          subjects.get(group.subjectCode).id, accounts);
        result.importedClasses += Number(saved.created);
        result.importedMembers += saved.members;
        result.importedSessions += saved.sessions;
        if (saved.created) {
          const { classCode, subjectCode, lecturerName, students } = group;
          result.createdClassesInfo.push({ classCode, subjectCode, lecturerName, studentsCount: students.size });
        }
      }
      return result;
    });
  } catch (error) {
    if (error.code === "23505") throw conflict("Trùng mã hoặc email với dữ liệu trong hệ thống. Hãy kiểm tra dữ liệu rồi nhập lại.");
    throw error;
  }
}

module.exports = { importSchoolClasses };
