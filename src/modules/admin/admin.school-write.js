const { withTransaction } = require('../../config/db.config');

async function withSchoolWrite(callback) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withTransaction(async client => {
        await client.query("SET LOCAL lock_timeout = '5s'");
        return callback(client);
      });
    } catch (error) {
      if (error.code === '23505' && error.constraint === 'users_email_key' && attempt === 0) continue;
      if (error.code === '55P03') {
        throw Object.assign(new Error('Trường đang xử lý một thay đổi khác. Vui lòng thử lại sau ít giây.'), {
          status: 409,
          code: 'SCHOOL_WRITE_BUSY',
        });
      }
      throw error;
    }
  }
}

module.exports = { withSchoolWrite };
