const express = require('express');
const multer = require('multer');
const { authenticate } = require('../../middlewares/auth.middleware');
const { requireSchoolContext } = require('../../middlewares/requireSchoolContext');
const { authorizeSchoolRoles } = require('../../middlewares/authorizeSchoolRoles');
const VersionSmashController = require('./versionSmash.controller');

const router = express.Router();

const zipUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 100 * 1024 * 1024, // 100 MB
  },
});

router.use(authenticate, requireSchoolContext);

router.post(
  '/upload',
  authorizeSchoolRoles('student'),
  zipUpload.single('file'),
  VersionSmashController.uploadZip
);

router.get(
  '/assignment/:assignmentId/my',
  authorizeSchoolRoles('student'),
  VersionSmashController.getMyByAssignment
);

router.get(
  '/submission/:submissionId',
  authorizeSchoolRoles('student', 'lecturer', 'school_admin'),
  VersionSmashController.getBySubmission
);

router.patch(
  '/:versionId/activate',
  authorizeSchoolRoles('student'),
  VersionSmashController.activateVersion
);

router.get(
  '/diff',
  authorizeSchoolRoles('student', 'lecturer', 'school_admin'),
  VersionSmashController.getDiffOverview
);

router.get(
  '/diff/file',
  authorizeSchoolRoles('student', 'lecturer', 'school_admin'),
  VersionSmashController.getSideBySideFileDiff
);

router.get(
  '/:versionId/similarity',
  authorizeSchoolRoles('lecturer', 'school_admin'),
  VersionSmashController.getSimilarityReport
);

module.exports = router;
