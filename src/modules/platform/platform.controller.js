"use strict";

const platformService = require("./platform.service");
const campusService = require("./campus.service");
const campusVerification = require("./campusVerification.service");

function scopedQuery(req) {
  const { page, limit, status, search, schoolId, includeDeleted } = req.query;
  const managerId = req.platformAdmin.role === "manager" ? req.platformAdmin.userId : null;
  return { page, limit, status, search, schoolId, includeDeleted: !managerId && includeDeleted === "true", managerId };
}

function actorContext(req) {
  return {
    actorId: req.platformAdmin.userId,
    actorRole: req.platformAdmin.role,
    ipAddress: req.ip,
  };
}

function send(res, data, status = 200) {
  return res.status(status).json({ success: true, data });
}

const controller = {
  me(req, res) {
    const identity = {
      userId: req.platformAdmin.userId,
      role: req.platformAdmin.role,
    };
    // Keep the pre-existing menu component compatible while returning the
    // actual platform role needed by the new routing model.
    return res.status(200).json({
      success: true,
      data: identity,
      platformAdmin: identity,
    });
  },

  async listManagers(req, res, next) {
    try { return send(res, await platformService.listManagers(req.query)); } catch (error) { return next(error); }
  },

  async createManager(req, res, next) {
    try { return send(res, await platformService.createManager({ ...req.body, ...actorContext(req) }, actorContext(req)), 201); } catch (error) { return next(error); }
  },

  async setManagerStatus(req, res, next) {
    try {
      return send(res, await platformService.toggleManagerStatus({
        userId: req.params.userId,
        isActive: req.body.is_active,
        ...actorContext(req),
      }));
    } catch (error) { return next(error); }
  },

  async updateManager(req, res, next) {
    try { return send(res, await platformService.updateManager({ userId: req.params.userId, ...req.body, ...actorContext(req) })); } catch (error) { return next(error); }
  },

  async deactivateManager(req, res, next) {
    try { return send(res, await platformService.deleteManager({ userId: req.params.userId, ...actorContext(req) })); } catch (error) { return next(error); }
  },

  async listPlans(req, res, next) {
    try { return send(res, await platformService.listPlans(req.platformAdmin.role === "superadmin" && req.query.include_inactive === "true")); } catch (error) { return next(error); }
  },

  async createPlan(req, res, next) {
    try { return send(res, await platformService.createPlan(req.body, actorContext(req)), 201); } catch (error) { return next(error); }
  },

  async updatePlan(req, res, next) {
    try { return send(res, await platformService.updatePlan(req.params.planId, req.body, actorContext(req))); } catch (error) { return next(error); }
  },

  async deletePlan(req, res, next) {
    try { return send(res, await platformService.deletePlan(req.params.planId, actorContext(req))); } catch (error) { return next(error); }
  },

  async listSchools(req, res, next) {
    try {
      const query = scopedQuery(req);
      const page = Number(query.page ?? 1);
      const limit = Number(query.limit ?? 20);
      if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 1000 ||
          (query.search !== undefined && (typeof query.search !== "string" || query.search.length > 255)) ||
          (query.status !== undefined && !["active", "new", "pending_setup", "suspended", "locked", "archived", "deleted"].includes(query.status))) {
        return next(campusService.failure(400, "Invalid campus list filters"));
      }
      return send(res, await platformService.listSchools({ ...query, page, limit }));
    } catch (error) { return next(error); }
  },

  async createSchool(req, res, next) {
    try {
      const actor = actorContext(req);
      const school = await campusService.createCampus(req.body, actor);
      let verification = { emailSent: false, recipientEmail: school.deployment_representative_email };
      try {
        verification = await campusVerification.sendVerification(school.id, actor);
      } catch (error) {
        console.error("[Campus] Deployment verification could not be issued:", error.code || error.name);
      }
      return send(res, { ...school, verification }, 201);
    } catch (error) { return next(error); }
  },

  async resendCampusVerification(req, res, next) {
    try {
      return send(res, await campusVerification.sendVerification(req.params.schoolId, actorContext(req)));
    } catch (error) { return next(error); }
  },

  async resendCampusConfirmationEmail(req, res, next) {
    try {
      return send(res, await campusVerification.resendConfirmationEmail(req.params.schoolId, actorContext(req)));
    } catch (error) { return next(error); }
  },

  async editCampus(req, res, next) {
    try { return send(res, await campusService.editCampus(req.params.schoolId, req.body, actorContext(req))); } catch (error) { return next(error); }
  },

  async assignManager(req, res, next) {
    try { return send(res, await campusService.assignManager(req.params.schoolId, req.body, actorContext(req))); } catch (error) { return next(error); }
  },

  async listAssignments(req, res, next) {
    try { return send(res, await campusService.listAssignments(req.params.schoolId, actorContext(req))); } catch (error) { return next(error); }
  },

  async listSupport(req, res, next) {
    try { return send(res, await campusService.listSupport(req.params.schoolId, actorContext(req))); } catch (error) { return next(error); }
  },

  async updateSupport(req, res, next) {
    if (req.platformAdmin.role !== "manager") return next(campusService.failure(403, "Manager access required"));
    try {
      return send(res, await campusService.updateSupport(
        req.params.schoolId, req.params.requestId, req.body, actorContext(req)
      ));
    } catch (error) { return next(error); }
  },

  async initializeCampus(req, res, next) {
    if (req.platformAdmin.role !== "manager") return next(campusService.failure(403, "Manager access required"));
    try { return send(res, await campusService.updateDeployment(req.params.schoolId, req.body, actorContext(req), true)); } catch (error) { return next(error); }
  },

  async proposePlan(req, res, next) {
    if (req.platformAdmin.role !== "manager") return next(campusService.failure(403, "Manager access required"));
    try { return send(res, await campusService.updateDeployment(req.params.schoolId, req.body, actorContext(req), false)); } catch (error) { return next(error); }
  },

  async updateContact(req, res, next) {
    if (req.platformAdmin.role !== "manager") return next(campusService.failure(403, "Manager access required"));
    try { return send(res, await campusService.updateContact(req.params.schoolId, req.body, actorContext(req))); } catch (error) { return next(error); }
  },

  async listTerms(req, res, next) {
    try { return send(res, await campusService.listTerms(req.params.planId)); } catch (error) { return next(error); }
  },

  async publishTerms(req, res, next) {
    try { return send(res, await campusService.publishTerms(req.params.planId, req.body, actorContext(req)), 201); } catch (error) { return next(error); }
  },

  async changeSchoolStatus(req, res, next) {
    try {
      const action = req.params.action || req.path.split("/").filter(Boolean).pop();
      const service = { lock: "lockSchool", unlock: "unlockSchool", suspend: "suspendSchool", restore: "unsuspendSchool", delete: "softDeleteSchool" }[action];
      if (!service) return res.status(404).json({ success: false, message: "Unsupported school action" });
      const args = [req.params.schoolId];
      if (action === "lock" || action === "suspend") args.push(req.body.reason);
      args.push(actorContext(req));
      return send(res, await platformService[service](...args));
    } catch (error) { return next(error); }
  },

  async inviteSchoolAdmin(req, res, next) {
    try { return send(res, await platformService.inviteSchoolAdmin({ schoolId: req.params.schoolId, email: req.body?.email }, actorContext(req)), 201); } catch (error) { return next(error); }
  },

  async listContracts(req, res, next) {
    try { return send(res, await platformService.listContracts(scopedQuery(req))); } catch (error) { return next(error); }
  },

  async remindSubscriptionRenewal(req, res, next) {
    try { return send(res, await platformService.remindSubscriptionRenewal(req.params.subscriptionId, actorContext(req))); } catch (error) { return next(error); }
  },

  async listTransactions(req, res, next) {
    try { return send(res, await platformService.listTransactions(scopedQuery(req))); } catch (error) { return next(error); }
  },

  async revenue(req, res, next) {
    try { return send(res, await platformService.getRevenueReports()); } catch (error) { return next(error); }
  },

  async auditLogs(req, res, next) {
    try { return send(res, await platformService.listAuditLogs(req.query)); } catch (error) { return next(error); }
  },

  async listRefunds(req, res, next) {
    try { return send(res, await platformService.listRefunds(scopedQuery(req))); } catch (error) { return next(error); }
  },

  async approveRefund(req, res, next) {
    try { return send(res, await platformService.approveRefund(req.params.id, actorContext(req))); } catch (error) { return next(error); }
  },

  async rejectRefund(req, res, next) {
    try { return send(res, await platformService.rejectRefund(req.params.id, req.body?.reason, actorContext(req))); } catch (error) { return next(error); }
  },

  async executeRefund(req, res, next) {
    try { return send(res, await platformService.executeRefund(req.params.id, req.body, actorContext(req))); } catch (error) { return next(error); }
  },
};

module.exports = controller;
