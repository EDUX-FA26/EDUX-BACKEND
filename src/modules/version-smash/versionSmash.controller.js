const VersionSmashService = require('./versionSmash.service');

const VersionSmashController = {
  async uploadZip(req, res, next) {
    try {
      const assignmentId = req.body.assignmentId || req.body.assignment_id;
      const releaseNote = req.body.releaseNote || req.body.release_note || '';
      const file = req.file;

      const result = await VersionSmashService.ingestZipUpload({
        assignmentId,
        releaseNote,
        file,
        tenant: req.tenant,
      });

      res.status(202).json({
        success: true,
        data: result,
        message: 'Đã tiếp nhận gói nộp .zip và đang xử lý trong hàng đợi nền.',
      });
    } catch (error) {
      next(error);
    }
  },

  async getBySubmission(req, res, next) {
    try {
      const { submissionId } = req.params;
      const result = await VersionSmashService.getVersionsBySubmission(submissionId, req.tenant);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  },

  async getMyByAssignment(req, res, next) {
    try {
      const { assignmentId } = req.params;
      const result = await VersionSmashService.getMyVersionsByAssignment(assignmentId, req.tenant);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  },

  async activateVersion(req, res, next) {
    try {
      const { versionId } = req.params;
      const result = await VersionSmashService.setActiveVersion(versionId, req.tenant);
      res.status(200).json({
        success: true,
        data: result,
        message: 'Đã đặt phiên bản làm bản nộp chính thức (Active).',
      });
    } catch (error) {
      next(error);
    }
  },

  async getDiffOverview(req, res, next) {
    try {
      const { baseId, targetId } = req.query;
      const result = await VersionSmashService.getVersionDiffOverview(baseId, targetId, req.tenant);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  },

  async getSideBySideFileDiff(req, res, next) {
    try {
      const { baseId, targetId, filePath, previousPath } = req.query;
      const result = await VersionSmashService.getSideBySideFileDiff(baseId, targetId, filePath, req.tenant, previousPath);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      console.error('[VersionSmashController] getSideBySideFileDiff error:', {
        baseId: req.query?.baseId || null,
        targetId: req.query?.targetId || null,
        filePath: req.query?.filePath || null,
        status: error?.status || 500,
        code: error?.code || 'INTERNAL_ERROR',
        message: error?.message,
      });
      next(error);
    }
  },

  async getSimilarityReport(req, res, next) {
    try {
      const { versionId } = req.params;
      const result = await VersionSmashService.getSimilarityReport(versionId, req.tenant);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  },
};

module.exports = VersionSmashController;
