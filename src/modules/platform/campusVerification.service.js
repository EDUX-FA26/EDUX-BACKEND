"use strict";

const { randomBytes, createHash } = require("node:crypto");
const { pool, withTransaction } = require("../../config/db.config");
const EmailService = require("../../config/email.config");
const { issueSchoolAdminInvitation, sendSchoolAdminInvitation } = require("./campusAdminInvitation");
const { audit, failure, lockCampus } = require("./campus.service");
const { emitCreatedNotifications } = require("../notifications/notifications.realtime");

const agreement = {
  version: "2026-12-campus-v2",
  vi: [
    "Đại diện cơ sở xác nhận mã, tên, địa chỉ, email liên hệ và quy mô sinh viên dự kiến trong hồ sơ là chính xác.",
    "Cơ sở đồng ý để EDUX tiếp tục triển khai. EDUX gửi lời mời School Admin đến chính email đại diện. School Admin hoàn tất hồ sơ và chọn gói theo số lượng sinh viên. Superadmin có thể phân công Manager hỗ trợ cơ sở.",
    "Xác nhận triển khai không tạo tài khoản, không phát sinh thanh toán và không kích hoạt dịch vụ. School Admin xem và chấp thuận điều khoản dịch vụ riêng khi chọn gói.",
  ],
  en: [
    "The campus representative confirms that the campus code, name, address, representative email and projected student count are accurate.",
    "The campus agrees to proceed with deployment. EDUX sends the School Admin invitation to the same representative email. The School Admin completes setup and selects a plan based on student capacity. A Superadmin can assign a Manager to support the campus.",
    "Deployment confirmation does not create an account, initiate payment or activate the service. The School Admin reviews and accepts separate service terms when choosing a plan.",
  ],
};

function verificationError(code, status) {
  const messages = {
    VERIFICATION_INVALID: "Campus verification link is invalid",
    VERIFICATION_EXPIRED: "Campus verification link has expired",
    VERIFICATION_REVOKED: "Campus verification link was revoked",
    VERIFICATION_ALREADY_CONFIRMED: "Campus deployment has already been confirmed",
    VERIFICATION_CONSENT_REQUIRED: "Confirm the details and accept the displayed agreement",
  };
  return Object.assign(failure(status, messages[code]), { code });
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function requireToken(token) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
    throw verificationError("VERIFICATION_INVALID", 404);
  }
  return hashToken(token);
}

function publicDetails(row) {
  if (!row) throw verificationError("VERIFICATION_INVALID", 404);
  if (row.revoked_at || (row.deleted_at && !row.confirmed_at)) {
    throw verificationError("VERIFICATION_REVOKED", 410);
  }
  if (row.expired && !row.confirmed_at) {
    throw verificationError("VERIFICATION_EXPIRED", 410);
  }
  return {
    status: row.confirmed_at ? "confirmed" : "pending",
    campus: row.campus_snapshot,
    agreement: { version: row.agreement_version, ...row.agreement_content },
    expiresAt: row.expires_at,
    confirmedAt: row.confirmed_at,
  };
}

async function readVerification(db, tokenHash) {
  const { rows } = await db.query(
    `SELECT v.*, s.deleted_at, v.expires_at <= statement_timestamp() AS expired
     FROM public.campus_verifications v JOIN public.schools s ON s.id = v.school_id
     WHERE v.token_hash = $1`, [tokenHash]
  );
  return rows[0];
}

async function sendVerification(schoolId, actor) {
  const token = randomBytes(32).toString("hex");
  const link = new URL(`${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/verify-campus`);
  if (!["https:", "http:"].includes(link.protocol)) throw failure(500, "Invalid verification site configuration");
  link.hash = new URLSearchParams({ token }).toString();
  const { campus, expiresAt } = await withTransaction(async (client) => {
    const school = await lockCampus(client, schoolId, actor);
    if (school.deployment_verified_at) throw verificationError("VERIFICATION_ALREADY_CONFIRMED", 409);
    if (!school.deployment_representative_email || school.status !== "pending_setup") {
      throw failure(409, "Campus is not awaiting deployment verification");
    }
    const { rows: [settings] } = await client.query(
      "SELECT address FROM public.school_settings WHERE school_id = $1", [schoolId]
    );
    const campus = {
      code: school.code, name: school.name, address: settings?.address ?? null,
      representativeEmail: school.deployment_representative_email,
      projectedStudentCount: school.projected_student_count,
    };
    await client.query(
      `UPDATE public.campus_verifications SET revoked_at = now()
       WHERE school_id = $1 AND revoked_at IS NULL AND confirmed_at IS NULL`, [schoolId]
    );
    const { rows: [verification] } = await client.query(
      `INSERT INTO public.campus_verifications
         (school_id, token_hash, campus_snapshot, agreement_version, agreement_content, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + interval '7 days') RETURNING id, expires_at`,
      [schoolId, hashToken(token), campus, agreement.version, { vi: agreement.vi, en: agreement.en }]
    );
    await audit(client, actor, "CAMPUS_VERIFICATION_ISSUED", "school", schoolId, { verificationId: verification.id });
    return { campus, expiresAt: verification.expires_at };
  });
  let emailSent = false;
  try {
    await EmailService.sendEmail({
      to: campus.representativeEmail,
      subject: `[EDUX] Xác nhận triển khai cơ sở ${campus.name}`,
      message: [
        "Kính gửi đại diện cơ sở,",
        "",
        `Tên cơ sở: ${campus.name}`,
        `Mã cơ sở: ${campus.code}`,
        `Địa chỉ: ${campus.address || "—"}`,
        `Email đại diện: ${campus.representativeEmail}`,
        `Quy mô sinh viên dự kiến: ${campus.projectedStudentCount}`,
        "",
        `Thỏa thuận triển khai · ${agreement.version}`,
        ...agreement.vi.map((paragraph, index) => `${index + 1}. ${paragraph}`),
        "",
        "Mở liên kết để kiểm tra hồ sơ và xác nhận. Bạn có thể hoàn tất bước này mà không cần đăng nhập EDUX.",
        link.toString(),
        "Liên kết có hiệu lực 7 ngày và chỉ dành cho người nhận.",
        "Sau khi xác nhận, kiểm tra email này để nhận liên kết tiếp nhận quyền School Admin. Dịch vụ được kích hoạt sau khi chọn gói và thanh toán qua PayOS.",
        "",
        "Trân trọng,",
        "Đội ngũ EDUX",
      ].join("\n"),
      attachments: [{
        filename: `EDUX-thoa-thuan-trien-khai-${campus.code}.txt`,
        content: Buffer.from([
          `DỰ THẢO THỎA THUẬN TRIỂN KHAI • ${agreement.version}`, "",
          `Cơ sở: ${campus.name} (${campus.code})`, `Địa chỉ: ${campus.address || "—"}`,
          `Email School Admin: ${campus.representativeEmail}`, `Số sinh viên dự kiến: ${campus.projectedStudentCount}`, "",
          ...agreement.vi.map((paragraph, index) => `${index + 1}. ${paragraph}`),
          "", "Hạn mức, giá, chu kỳ và điều khoản dịch vụ được xác nhận trên EDUX tại bước chọn gói; thanh toán qua PayOS.",
        ].join("\r\n"), "utf8").toString("base64"),
      }],
    });
    emailSent = true;
  } catch (error) {
    console.warn("[Campus verification] Email dispatch failed:", error.code || error.name);
  }
  return { emailSent, recipientEmail: campus.representativeEmail, expiresAt };
}

async function deliverConfirmation({ campus, agreement: acceptedAgreement, confirmedAt }, issued) {
  const recipientEmail = campus.representativeEmail;
  const confirmedTime = new Intl.DateTimeFormat("vi-VN", {
    dateStyle: "long", timeStyle: "short", timeZone: "Asia/Ho_Chi_Minh",
  }).format(new Date(confirmedAt));
  if (issued) return sendSchoolAdminInvitation(issued, { time: confirmedTime, version: acceptedAgreement.version });
  try {
    await EmailService.sendEmail({
      to: recipientEmail,
      subject: `[EDUX] Đã xác nhận triển khai cơ sở ${campus.name}`,
      message: [
        "Kính gửi đại diện cơ sở,",
        "",
        `EDUX đã ghi nhận xác nhận triển khai của ${campus.name} (${campus.code}).`,
        `Thời điểm xác nhận: ${confirmedTime} (giờ Việt Nam)`,
        `Phiên bản thỏa thuận đã chấp thuận: ${acceptedAgreement.version}`,
        "",
        "Bước tiếp theo dành cho School Admin",
        `Đăng nhập bằng ${recipientEmail}: ${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/login`,
        "Nếu bạn quản trị nhiều cơ sở, hãy chọn đúng cơ sở ghi ở đầu thư.",
        "Sau khi tiếp nhận, chọn đúng cơ sở trên EDUX để hoàn tất hồ sơ và chọn gói dịch vụ phù hợp.",
        "",
        "Trân trọng,",
        "Đội ngũ EDUX",
      ].join("\n"),
    });
    return { emailSent: true, recipientEmail };
  } catch (error) {
    console.warn("[Campus verification] Confirmation email dispatch failed:", error.code || error.name);
    return { emailSent: false, recipientEmail };
  }
}

async function resendConfirmationEmail(schoolId, actor) {
  const { confirmation, issued } = await withTransaction(async (client) => {
    const school = await lockCampus(client, schoolId, actor);
    const { rows: [row] } = await client.query(
      `SELECT campus_snapshot, confirmed_at, agreement_version, agreement_content, expires_at
       FROM public.campus_verifications WHERE school_id = $1 AND confirmed_at IS NOT NULL`,
      [school.id]
    );
    if (!row) throw failure(409, "Campus deployment has not been confirmed");
    await audit(client, actor, "CAMPUS_CONFIRMATION_EMAIL_RESEND_REQUESTED", "school", school.id);
    const issued = await issueSchoolAdminInvitation(client, school, actor, school.deployment_representative_email);
    return { confirmation: publicDetails(row), issued };
  });
  return deliverConfirmation(confirmation, issued);
}

async function previewVerification(token) {
  return publicDetails(await readVerification(pool, requireToken(token)));
}

async function confirmVerification({ token, detailsConfirmed, deploymentAccepted, agreementVersion } = {}) {
  const tokenHash = requireToken(token);
  const { result, notifications, newlyConfirmed, issued } = await withTransaction(async (client) => {
    // Serialize verification and resend under the same campus lock.
    const { rows: [match] } = await client.query(
      `SELECT s.id FROM public.schools s JOIN public.campus_verifications v ON v.school_id = s.id
       WHERE v.token_hash = $1 FOR UPDATE OF s`, [tokenHash]
    );
    if (!match) throw verificationError("VERIFICATION_INVALID", 404);
    const row = await readVerification(client, tokenHash);
    const current = publicDetails(row);
    if (current.status === "confirmed") return { result: current, notifications: [], newlyConfirmed: false };
    if (detailsConfirmed !== true || deploymentAccepted !== true || agreementVersion !== row.agreement_version) {
      throw verificationError("VERIFICATION_CONSENT_REQUIRED", 400);
    }

    const { rows: [confirmed] } = await client.query(
      "UPDATE public.campus_verifications SET confirmed_at = statement_timestamp() WHERE id = $1 RETURNING confirmed_at",
      [row.id]
    );
    await client.query("UPDATE public.schools SET deployment_verified_at = $2, updated_at = now() WHERE id = $1",
      [match.id, confirmed.confirmed_at]);
    await audit(client, { actorId: null, actorRole: "campus_representative" }, "CAMPUS_DEPLOYMENT_CONFIRMED", "school", match.id,
      { verificationId: row.id, agreementVersion: row.agreement_version });
    const school = await lockCampus(client, match.id, { actorRole: "campus_representative" });
    const issued = await issueSchoolAdminInvitation(client, school, { actorId: null, actorRole: "campus_representative" }, current.campus.representativeEmail);
    const { rows: notifications } = await client.query(
      `INSERT INTO public.notifications
         (user_id, title, message, type, related_entity_type, related_entity_id, notification_scope, school_id)
       SELECT pa.user_id, 'Cơ sở đã xác nhận triển khai', $1, 'system_announcement',
              'campus_verification', $2, 'platform', NULL
       FROM public.platform_admins pa JOIN public.users u ON u.id = pa.user_id AND u.is_active
       WHERE pa.role = 'superadmin' AND pa.is_active RETURNING *`,
      [`${current.campus.name} (${current.campus.code}) đã xác nhận. Hãy phân công Manager tại Cơ sở FPT.`, match.id]
    );
    return { result: { ...current, status: "confirmed", confirmedAt: confirmed.confirmed_at }, notifications, issued, newlyConfirmed: true };
  });
  emitCreatedNotifications(notifications);
  if (newlyConfirmed) await deliverConfirmation(result, issued);
  return result;
}

module.exports = { sendVerification, previewVerification, confirmVerification, resendConfirmationEmail };
