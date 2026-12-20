"use strict";

const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { pool, withTransaction } = require("../../config/db.config");
const campusService = require("./campus.service");
const EmailService = require("../../config/email.config");
const { issueSchoolAdminInvitation, sendSchoolAdminInvitation } = require("./campusAdminInvitation");
const platformRepository = require("./platform.repository");
const platformAuditService = require("./platformAudit.service");
const notificationsRepository = require("../notifications/notifications.repository");
const { emitCreatedNotifications } = require("../notifications/notifications.realtime");

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // Remove Vietnamese accents
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const PlatformService = {
  // =========================================================================
  // MANAGERS
  // =========================================================================

  async listManagers(query = {}) {
    return await platformRepository.listManagers(query);
  },

  async createManager({ email, username, password, fullName, actorId, ipAddress }) {
    if (!email || !password || !username) {
      const err = new Error("Email, username and password are required");
      err.status = 400;
      throw err;
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const manager = await platformRepository.createManagerAccount({
      email: email.toLowerCase().trim(),
      username: username.trim(),
      passwordHash,
      fullName: fullName ? fullName.trim() : null,
      grantedBy: actorId,
    });

    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: "CREATE_MANAGER",
      targetType: "user",
      targetId: manager.id,
      metadata: { email: manager.email, username: manager.username },
      ipAddress,
    });

    return manager;
  },

  async toggleManagerStatus({ userId, isActive, actorId, ipAddress }) {
    const updated = await platformRepository.toggleManagerStatus(userId, isActive);
    if (!updated) {
      const err = new Error("Manager not found");
      err.status = 404;
      throw err;
    }

    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: isActive ? "ACTIVATE_MANAGER" : "DEACTIVATE_MANAGER",
      targetType: "platform_admin",
      targetId: userId,
      metadata: { is_active: isActive },
      ipAddress,
    });

    return updated;
  },

  async updateManager({ userId, email, username, fullName, password, actorId, ipAddress }) {
    if (userId === actorId) {
      const error = new Error("Cannot change your own platform identity from this endpoint");
      error.status = 400;
      throw error;
    }
    if (email !== undefined) {
      const error = new Error("Manager email changes require the verified-email workflow and are not available yet");
      error.status = 409;
      throw error;
    }
    let passwordHash = null;
    if (password && typeof password === "string" && password.trim().length > 0) {
      passwordHash = await bcrypt.hash(password.trim(), 10);
    }
    const updated = await platformRepository.updateManager(userId, {
      username: username?.trim(),
      fullName: fullName?.trim(),
      passwordHash,
    });
    if (!updated) { const error = new Error("Manager not found"); error.status = 404; throw error; }
    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: "UPDATE_MANAGER",
      targetType: "platform_admin",
      targetId: userId,
      metadata: { email: updated.email, username: updated.username, password_updated: !!passwordHash },
      ipAddress
    });
    return updated;
  },

  async deleteManager({ userId, actorId, ipAddress }) {
    if (userId === actorId) {
      const err = new Error("Cannot delete your own platform account");
      err.status = 400;
      throw err;
    }

    const deleted = await platformRepository.deleteManager(userId);
    if (!deleted) {
      const err = new Error("Manager not found or cannot be deleted");
      err.status = 404;
      throw err;
    }

    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: "DELETE_MANAGER",
      targetType: "platform_admin",
      targetId: userId,
      ipAddress,
    });

    return { success: true };
  },

  // =========================================================================
  // PLANS
  // =========================================================================

  async listPlans(includeInactive = false) {
    return await platformRepository.listPlans(includeInactive);
  },

  async createPlan(data, { actorId, ipAddress } = {}) {
    if (!data.id || !data.name || data.price_monthly === undefined || data.price_yearly === undefined) {
      const err = new Error("Plan id, name, price_monthly, and price_yearly are required");
      err.status = 400;
      throw err;
    }

    const studentLimit = Number(data.student_limit);
    if (!Number.isInteger(studentLimit) || studentLimit < 1) {
      const err = new Error("Hạn mức sinh viên tối đa phải là số nguyên lớn hơn 0");
      err.status = 400;
      throw err;
    }

    if (Number(data.price_monthly) < 0 || Number(data.price_yearly) < 0) {
      const err = new Error("Giá thuê gói không được âm");
      err.status = 400;
      throw err;
    }

    const plan = await platformRepository.createPlan({
      ...data,
      student_limit: studentLimit,
    });

    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: "CREATE_SUBSCRIPTION_PLAN",
      targetType: "subscription_plan",
      targetId: plan.id,
      metadata: { name: plan.name, price_monthly: plan.price_monthly, student_limit: plan.student_limit },
      ipAddress,
    });

    return plan;
  },

  async updatePlan(id, data, { actorId, ipAddress } = {}) {
    if (data.student_limit !== undefined) {
      const studentLimit = Number(data.student_limit);
      if (!Number.isInteger(studentLimit) || studentLimit < 1) {
        const err = new Error("Hạn mức sinh viên tối đa phải là số nguyên lớn hơn 0");
        err.status = 400;
        throw err;
      }
    }

    if (
      (data.price_monthly !== undefined && Number(data.price_monthly) < 0) ||
      (data.price_yearly !== undefined && Number(data.price_yearly) < 0)
    ) {
      const err = new Error("Giá thuê gói không được âm");
      err.status = 400;
      throw err;
    }

    const updated = await platformRepository.updatePlan(id, data);
    if (!updated) {
      const err = new Error("Subscription plan not found");
      err.status = 404;
      throw err;
    }

    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: "UPDATE_SUBSCRIPTION_PLAN",
      targetType: "subscription_plan",
      targetId: id,
      metadata: data,
      ipAddress,
    });

    return updated;
  },

  async deletePlan(id, { actorId, ipAddress } = {}) {
    const result = await platformRepository.deletePlan(id);
    if (!result?.plan) {
      const err = new Error("Subscription plan not found");
      err.status = 404;
      throw err;
    }

    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: result.action === "deactivated" ? "DEACTIVATE_SUBSCRIPTION_PLAN" : "DELETE_SUBSCRIPTION_PLAN",
      targetType: "subscription_plan",
      targetId: id,
      metadata: { action: result.action, planId: id },
      ipAddress,
    });

    return result;
  },

  // =========================================================================
  // SCHOOLS / TENANTS
  // =========================================================================

  async listSchools(filter) {
    return await platformRepository.listSchools(filter);
  },


  async lockSchool(schoolId, reason, { actorId, actorRole, ipAddress } = {}) {
    const locked = await platformRepository.lockSchool(schoolId, reason);
    if (!locked) {
      const err = new Error("School not found or already deleted");
      err.status = 404;
      throw err;
    }

    await platformAuditService.log({
      actorId,
      actorRole,
      action: "LOCK_SCHOOL",
      targetType: "school",
      targetId: schoolId,
      metadata: { reason },
      ipAddress,
    });

    return locked;
  },

  async unlockSchool(schoolId, { actorId, actorRole, ipAddress } = {}) {
    const unlocked = await platformRepository.unlockSchool(schoolId);
    if (!unlocked) {
      const err = new Error("School not found or already deleted");
      err.status = 404;
      throw err;
    }

    await platformAuditService.log({
      actorId,
      actorRole,
      action: "UNLOCK_SCHOOL",
      targetType: "school",
      targetId: schoolId,
      ipAddress,
    });

    return unlocked;
  },

  async suspendSchool(schoolId, reason, { actorId, actorRole, ipAddress } = {}) {
    const suspended = await platformRepository.suspendSchool(schoolId, reason);
    if (!suspended) {
      const err = new Error("School not found or already deleted");
      err.status = 404;
      throw err;
    }

    await platformAuditService.log({
      actorId,
      actorRole,
      action: "SUSPEND_SCHOOL",
      targetType: "school",
      targetId: schoolId,
      metadata: { reason },
      ipAddress,
    });

    return suspended;
  },

  async unsuspendSchool(schoolId, { actorId, actorRole, ipAddress } = {}) {
    const unsuspended = await platformRepository.unsuspendSchool(schoolId);
    if (!unsuspended) {
      const err = new Error("School not found or already deleted");
      err.status = 404;
      throw err;
    }

    await platformAuditService.log({
      actorId,
      actorRole,
      action: "UNSUSPEND_SCHOOL",
      targetType: "school",
      targetId: schoolId,
      ipAddress,
    });

    return unsuspended;
  },

  async softDeleteSchool(schoolId, { actorId, actorRole, ipAddress } = {}) {
    const deleted = await platformRepository.softDeleteSchool(schoolId);
    if (!deleted) {
      const err = new Error("School not found or already deleted");
      err.status = 404;
      throw err;
    }

    await platformAuditService.log({
      actorId,
      actorRole,
      action: "SOFT_DELETE_SCHOOL",
      targetType: "school",
      targetId: schoolId,
      ipAddress,
    });

    return deleted;
  },

  // =========================================================================
  // HANDOVER & INVITATION
  // =========================================================================

  async inviteSchoolAdmin({ schoolId, email }, actor) {
    const issued = await withTransaction(async (client) => {
      const school = await campusService.lockCampus(client, schoolId, actor);
      const primaryEmail = school.deployment_representative_email;
      if (primaryEmail && actor.actorRole !== "manager") {
        throw campusService.failure(403, "The assigned Manager can resend the School Admin invitation");
      }
      const enteredEmail = String(email || "").trim().toLowerCase();
      if (primaryEmail && enteredEmail && enteredEmail !== primaryEmail) {
        throw campusService.failure(400, "Use the campus's verified School Admin email");
      }
      const recipient = primaryEmail || enteredEmail || school.onboarding_admin_email || "";
      const invitation = await issueSchoolAdminInvitation(client, school, actor, recipient);
      if (!invitation) throw campusService.failure(409, "The main School Admin already has access");
      return invitation;
    });
    return sendSchoolAdminInvitation(issued);
  },

  async verifyInvitation(rawToken) {
    if (!rawToken) {
      const err = new Error("Token is required");
      err.status = 400;
      throw err;
    }

    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const invitation = await platformRepository.findInvitationByToken(tokenHash);

    if (!invitation) {
      const err = new Error("Lời mời không hợp lệ hoặc không tồn tại");
      err.status = 404;
      throw err;
    }

    if (invitation.status !== "pending") {
      const err = new Error(`Lời mời này đã ở trạng thái: ${invitation.status}`);
      err.status = 400;
      throw err;
    }

    if (new Date(invitation.expires_at) < new Date()) {
      const err = new Error("Lời mời đã hết hạn");
      err.status = 400;
      throw err;
    }

    return invitation;
  },

  async acceptInvitation({ rawToken, userId, fullName }) {
    if (typeof rawToken !== "string" || !/^[a-f0-9]{64}$/.test(rawToken)) {
      const err = new Error("Token is required");
      err.status = 400;
      throw err;
    }

    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    let passwordHash;
    if (!userId) {
      if (typeof fullName !== "string" || !fullName.trim() || fullName.length > 150) {
        throw campusService.failure(400, "Enter your name (maximum 150 characters)");
      }
      await this.verifyInvitation(rawToken);
      // The invitation proves email ownership for a newly created account only.
      passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 12);
    }
    const invitation = await platformRepository.acceptInvitation({ tokenHash, userId, fullName, passwordHash });

    // Membership is already committed. A session outage must not prompt a token replay.
    let session;
    if (invitation.createdUser) {
      try {
        session = await require("../auth/auth.service").createSession(invitation.createdUser);
      } catch (error) {
        console.warn("[Campus] Sign-in unavailable", error.code || error.name);
      }
    }
    return {
      session,
      schoolId: invitation.school_id,
      schoolName: invitation.school_name,
      schoolCode: invitation.school_code,
    };
  },

  // =========================================================================
  // CONTRACTS & TRANSACTIONS
  // =========================================================================

  async listContracts(query) {
    return await platformRepository.listContracts(query);
  },

  async remindSubscriptionRenewal(subscriptionId, { actorId, actorRole, ipAddress } = {}) {
    const { sub, adminRows, endDateStr, created } = await withTransaction(async (client) => {
      if (!/^[a-f0-9-]{36}$/i.test(subscriptionId)) throw campusService.failure(400, "Invalid subscription ID");
      const { rows } = await client.query(
        `SELECT ss.*, s.name AS school_name, sp.name AS plan_name
         FROM public.school_subscriptions ss JOIN public.schools s ON s.id = ss.school_id
         LEFT JOIN public.subscription_plans sp ON sp.id = ss.plan_id WHERE ss.id = $1`, [subscriptionId]
      );
      const sub = rows[0];
      if (!sub) throw campusService.failure(404, "Hợp đồng thuê không tồn tại");
      await campusService.lockCampus(client, sub.school_id, { actorId, actorRole });
      const { rows: adminRows } = await client.query(
        `SELECT sm.user_id, u.email, up.full_name
         FROM public.school_memberships sm
         JOIN public.users u ON u.id = sm.user_id AND u.is_active
         LEFT JOIN public.user_profiles up ON up.user_id = u.id
         WHERE sm.school_id = $1 AND sm.role = 'school_admin' AND sm.status = 'active'`, [sub.school_id]
      );
      if (!adminRows.length) throw campusService.failure(400, "Không tìm thấy School Admin đang hoạt động.");
      const endDateStr = new Date(sub.end_date).toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
      const created = await notificationsRepository.bulkCreate(adminRows.map(({ user_id }) => ({
        userId: user_id,
        title: "Nhắc nhở gia hạn hợp đồng EDUX",
        message: `Gói dịch vụ "${sub.plan_name || "EDUX"}" của cơ sở có ngày hết hạn ${endDateStr}. Vui lòng kiểm tra và gia hạn tại Hồ sơ trường.`,
        type: "renewal_reminder",
        related_entity_type: "school_subscription",
        related_entity_id: sub.id,
        notification_scope: "school",
        school_id: sub.school_id,
      })), client);
      return { sub, adminRows, endDateStr, created };
    });
    emitCreatedNotifications(created);

    // Send renewal reminder emails
    setImmediate(async () => {
      for (const admin of adminRows) {
        if (admin.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(admin.email)) {
          try {
            await EmailService.sendEmail({
              to: admin.email,
              subject: `[EDUX] Nhắc nhở gia hạn hợp đồng cơ sở "${sub.school_name}"`,
              message: `Kính gửi ${admin.full_name || 'Quản trị viên'},\n\nGói dịch vụ "${sub.plan_name || 'EDUX'}" của trường "${sub.school_name}" sẽ hết hạn vào ngày ${endDateStr}.\n\nVui lòng truy cập trang Cài đặt trường / Billing để tiến hành gia hạn dịch vụ nhằm tránh gián đoạn truy cập của giảng viên và sinh viên.\n\nTrân trọng,\nBan Quản trị EDUX`,
              html: `
                <div style="max-width: 600px; margin: 0 auto; font-family: 'Segoe UI', Arial, sans-serif; background-color: #ffffff; border: 1px solid #fde68a; border-radius: 12px; overflow: hidden;">
                  <div style="background: linear-gradient(135deg, #d97706, #f59e0b); padding: 24px; text-align: center; color: #ffffff;">
                    <h1 style="margin: 0; font-size: 22px; font-weight: 700;">EDUX PLATFORM</h1>
                    <p style="margin: 6px 0 0; font-size: 13px; opacity: 0.9;">Thông báo thời hạn dịch vụ hợp đồng</p>
                  </div>
                  <div style="padding: 28px 24px;">
                    <h2 style="margin: 0 0 16px; font-size: 18px; color: #92400e;">Nhắc nhở gia hạn hợp đồng trường học</h2>
                    <p style="font-size: 14px; color: #334155; line-height: 1.6;">
                      Kính gửi <strong>${admin.full_name || admin.email}</strong>,<br/><br/>
                      Gói dịch vụ bản quyền của cơ sở <strong>${sub.school_name}</strong> chuẩn bị đến hạn gia hạn:
                    </p>
                    <div style="background-color: #fffbeb; border: 1px solid #fef3c7; border-radius: 8px; padding: 16px; margin: 16px 0;">
                      <p style="margin: 0 0 6px; font-size: 14px;"><strong>Gói dịch vụ:</strong> ${sub.plan_name || 'EDUX Standard'}</p>
                      <p style="margin: 0; font-size: 14px; color: #b45309;"><strong>Ngày hết hạn:</strong> ${endDateStr}</p>
                    </div>
                    <p style="font-size: 13px; color: #475569; line-height: 1.5;">
                      Để đảm bảo các hoạt động học tập, giảng dạy và kiểm tra không bị gián đoạn, quý trường vui lòng đăng nhập tài khoản Quản trị trường và thực hiện gia hạn hợp đồng.
                    </p>
                  </div>
                  <div style="background-color: #f1f5f9; padding: 14px 20px; text-align: center; font-size: 12px; color: #94a3b8; border-top: 1px solid #e2e8f0;">
                    © 2026 EDUX System. All rights reserved.
                  </div>
                </div>
              `,
            });
            console.log(`[Renewal Email] Sent successfully to ${admin.email}`);
          } catch (mErr) {
            console.warn(`[Renewal Email] Failed to send to ${admin.email}:`, mErr.message);
          }
        }
      }
    });

    await platformAuditService.log({
      actorId,
      actorRole,
      action: "REMIND_SUBSCRIPTION_RENEWAL",
      targetType: "school_subscription",
      targetId: subscriptionId,
      metadata: { school_id: sub.school_id, notified_admins: adminRows.length },
      ipAddress,
    });

    return { success: true, count: created.length, school_name: sub.school_name };
  },

  async listTransactions(query) {
    return await platformRepository.listTransactions(query);
  },

  async getRevenueReports() {
    return await platformRepository.getRevenueReports();
  },

  async listAuditLogs(query) {
    return await platformAuditService.listLogs(query);
  },

  // =========================================================================
  // REFUNDS
  // =========================================================================

  async listRefunds(query) {
    return await platformRepository.listRefunds(query);
  },

  async approveRefund(id, { actorId, ipAddress } = {}) {
    const refund = await platformRepository.findRefundById(id);
    if (!refund) {
      const err = new Error("Refund request not found");
      err.status = 404;
      throw err;
    }
    if (refund.status !== "requested") {
      const err = new Error(`Cannot approve refund in status: ${refund.status}`);
      err.status = 400;
      throw err;
    }

    const updated = await platformRepository.approveRefund(id, actorId);

    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: "APPROVE_REFUND",
      targetType: "payment_refund",
      targetId: id,
      metadata: { schoolId: refund.school_id, amount: refund.amount },
      ipAddress,
    });

    return updated;
  },

  async rejectRefund(id, reason, { actorId, ipAddress } = {}) {
    const refund = await platformRepository.findRefundById(id);
    if (!refund) {
      const err = new Error("Refund request not found");
      err.status = 404;
      throw err;
    }
    if (refund.status !== "requested" && refund.status !== "approved") {
      const err = new Error(`Cannot reject refund in status: ${refund.status}`);
      err.status = 400;
      throw err;
    }

    const updated = await platformRepository.rejectRefund(id, actorId, reason);

    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: "REJECT_REFUND",
      targetType: "payment_refund",
      targetId: id,
      metadata: { schoolId: refund.school_id, amount: refund.amount, reason },
      ipAddress,
    });

    return updated;
  },

  async executeRefund(id, payload = {}, { actorId, ipAddress } = {}) {
    const refund = await platformRepository.findRefundById(id);
    if (!refund) {
      const err = new Error("Refund request not found");
      err.status = 404;
      throw err;
    }

    const result = await platformRepository.executeRefund(id, {
      payoutReference: payload.payoutReference,
      notes: payload.notes,
      actorId,
    });

    await platformAuditService.log({
      actorId,
      actorRole: "superadmin",
      action: "EXECUTE_REFUND",
      targetType: "payment_refund",
      targetId: id,
      metadata: { schoolId: refund.school_id, amount: refund.amount, payoutReference: payload.payoutReference },
      ipAddress,
    });

    return result;
  },
};

module.exports = PlatformService;
