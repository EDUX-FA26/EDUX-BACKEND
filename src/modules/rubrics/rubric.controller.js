const RubricService = require('./rubric.service');

const RubricController = {
  async suggestDescription(req, res, next) {
    try {
      const { assignmentTitle, assignmentDescription, criterionName } = req.body || {};
      const result = await RubricService.suggestDescription({
        assignmentTitle,
        assignmentDescription,
        criterionName,
      });
      res.status(200).json({
        success: true,
        suggestedDescription: result.suggestedDescription,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  },
};

module.exports = RubricController;
