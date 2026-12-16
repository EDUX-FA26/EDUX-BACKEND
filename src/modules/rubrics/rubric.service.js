const { askGemini } = require('../../config/gemini.config');

const RubricService = {
  async suggestDescription({ assignmentTitle = '', assignmentDescription = '', criterionName = '' }) {
    const cleanCriterion = String(criterionName || '').trim();
    if (!cleanCriterion) {
      const err = new Error('Vui lòng nhập tên tiêu chí trước khi dùng AI gợi ý.');
      err.status = 400;
      throw err;
    }

    const prompt = [
      'Bạn là giảng viên chuyên ngành Kỹ thuật Phần mềm / CNTT (SE/IT).',
      'Hãy viết ĐÚNG 1 đến 2 câu tiếng Việt súc tích, mang tính kỹ thuật SE/IT mô tả tiêu chuẩn để sinh viên đạt điểm tối đa cho tiêu chí đánh giá dưới đây, bám sát trực tiếp vào đề bài.',
      'Chỉ trả về nội dung mô tả thuần túy, không thêm tiêu đề, không gạch đầu dòng, không dấu ngoặc kép.',
      '',
      `Tên bài tập: ${String(assignmentTitle || 'Bài tập lập trình').trim()}`,
      `Đề bài / Mô tả: ${String(assignmentDescription || 'Xây dựng giải pháp phần mềm theo yêu cầu đề bài.').trim()}`,
      `Tên tiêu chí: ${cleanCriterion}`,
    ].join('\n');

    const raw = await askGemini(prompt);
    const cleaned = String(raw || '')
      .trim()
      .replace(/^["'“”`]+|["'“”`]+$/g, '')
      .replace(/\s+/g, ' ');

    return {
      suggestedDescription: cleaned,
    };
  },
};

module.exports = RubricService;
