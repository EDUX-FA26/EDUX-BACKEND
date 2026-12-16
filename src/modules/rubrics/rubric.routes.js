const express = require('express');
const { authenticate } = require('../../middlewares/auth.middleware');
const { requireSchoolContext } = require('../../middlewares/requireSchoolContext');
const { authorizeSchoolRoles } = require('../../middlewares/authorizeSchoolRoles');
const RubricController = require('./rubric.controller');

const router = express.Router();

router.use(authenticate, requireSchoolContext);

router.post(
  '/suggest-description',
  authorizeSchoolRoles('lecturer', 'school_admin'),
  RubricController.suggestDescription
);

module.exports = router;
