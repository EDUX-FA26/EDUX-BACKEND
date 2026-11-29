'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'edux-test-jwt-secret-key';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'edux-test-refresh-secret';
process.env.CLIENT_URL = 'http://localhost:5173';

// Stub PostgreSQL & Redis BEFORE loading app/services so NeonDB/Redis are never touched
let mockQueryHandler = async () => ({ rows: [], rowCount: 0 });
const dbConfig = require('../src/config/db.config');
dbConfig.pool.query = async (...args) => mockQueryHandler(...args);
dbConfig.pool.connect = async () => ({
  query: async (...args) => mockQueryHandler(...args),
  release: () => {},
});
dbConfig.connectDB = async () => {};
dbConfig.withTransaction = async (cb) => cb({ query: dbConfig.pool.query });

const redisConfig = require('../src/config/redis.config');
redisConfig.connectRedis = async () => {};

const app = require('../src/app');
const flashcardsSchemas = require('../src/modules/flashcards/flashcards.validation');
const { authorizeSchoolRoles } = require('../src/middlewares/authorizeSchoolRoles');
const FlashcardsTestService = require('../src/modules/flashcards-test/flashcardsTest.service');

// ─── Test Fixtures ────────────────────────────────────────────────────────────
const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const SUBJECT_ID = '22222222-2222-4222-8222-222222222222';
const TOPIC_ID = '33333333-3333-4333-8333-333333333333';
const STUDENT_ID = '44444444-4444-4444-8444-444444444444';
const LECTURER_ID = '55555555-5555-4555-8555-555555555555';

const signToken = (userId, role) =>
  jwt.sign({ userId, role }, process.env.JWT_SECRET, { expiresIn: '1h' });

function computeQuizAverageScore(scores) {
  if (!Array.isArray(scores) || scores.length === 0) return 0;
  const sum = scores.reduce((acc, val) => acc + Number(val || 0), 0);
  return Math.round((sum / scores.length) * 100) / 100;
}

function mockMembershipRows(userId, role) {
  return [
    {
      school_id: SCHOOL_ID,
      user_id: userId,
      role,
      membership_status: 'active',
      school_code: 'FPTU',
      school_name: 'FPT University',
      school_slug: 'fptu',
      school_status: 'active',
      setup_completed: true,
      lock_reason: null,
      suspension_reason: null,
      deleted_at: null,
    },
  ];
}

// ─── Unit Tests ───────────────────────────────────────────────────────────────
test.describe('EDUX Backend Unit Tests — Validation, RBAC & Grading', () => {
  test('validates createDeck and createCard payloads with Zod schemas', () => {
    const validDeck = flashcardsSchemas.createDeck.safeParse({
      title: 'PRF192 - Con trỏ & Cấp phát động',
      description: 'Bộ thẻ ôn tập C Programming',
      subject_id: SUBJECT_ID,
      is_public: true,
    });
    assert.equal(validDeck.success, true);

    const invalidDeck = flashcardsSchemas.createDeck.safeParse({
      title: '',
      subject_id: 'not-a-uuid',
    });
    assert.equal(invalidDeck.success, false);

    const invalidCard = flashcardsSchemas.createCard.safeParse({
      type: 'multiple_choice',
      question: 'Độ phức tạp tìm kiếm nhị phân?',
      answer: 'O(log n)',
      options: ['O(log n)'], // invalid: requires >= 2 options and topicId
    });
    assert.equal(invalidCard.success, false);

    const validCard = flashcardsSchemas.createCard.safeParse({
      type: 'multiple_choice',
      question: 'Độ phức tạp tìm kiếm nhị phân?',
      answer: 'O(log n)',
      options: ['O(1)', 'O(log n)', 'O(n)', 'O(n^2)'],
      topicId: TOPIC_ID,
    });
    assert.equal(validCard.success, true);
  });

  test('enforces STUDENT vs LECTURER authorization via authorizeSchoolRoles', () => {
    const middleware = authorizeSchoolRoles('lecturer', 'school_admin');
    const createRes = () => ({
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    });

    // Student attempting lecturer action -> 403 Forbidden
    const studentRes = createRes();
    let studentNextCalled = false;
    middleware(
      {
        user: { id: STUDENT_ID },
        tenant: { schoolId: SCHOOL_ID, userId: STUDENT_ID, role: 'student' },
      },
      studentRes,
      () => {
        studentNextCalled = true;
      }
    );
    assert.equal(studentRes.statusCode, 403);
    assert.equal(studentRes.body.code, 'INSUFFICIENT_SCHOOL_ROLE');
    assert.equal(studentNextCalled, false);

    // Lecturer allowed -> calls next()
    const lecturerRes = createRes();
    let lecturerNextCalled = false;
    middleware(
      {
        user: { id: LECTURER_ID },
        tenant: { schoolId: SCHOOL_ID, userId: LECTURER_ID, role: 'lecturer' },
      },
      lecturerRes,
      () => {
        lecturerNextCalled = true;
      }
    );
    assert.equal(lecturerNextCalled, true);
  });

  test('grades multiple-choice answers and computes average quiz scores accurately', () => {
    const options = ['A. Stack (LIFO)', 'B. Queue (FIFO)', 'C. Tree', 'D. Graph'];
    assert.equal(
      FlashcardsTestService._gradeAnswer('multiple_choice', '  b  ', 'Queue (FIFO)', options),
      true
    );
    assert.equal(
      FlashcardsTestService._gradeAnswer('multiple_choice', 'Queue (FIFO)', 'B', options),
      true
    );
    assert.equal(
      FlashcardsTestService._gradeAnswer('multiple_choice', 'Stack (LIFO)', 'B', options),
      false
    );

    assert.equal(computeQuizAverageScore([8.5, 9.0, 7.5]), 8.33);
    assert.equal(computeQuizAverageScore([]), 0);
  });
});

// ─── Integration Tests (Express + Supertest + Mocked DB) ─────────────────────
test.describe('EDUX Backend API Integration Tests — HTTP Endpoints', () => {
  let originalConsoleError;

  test.before(() => {
    originalConsoleError = console.error;
    console.error = () => {};
  });

  test.after(() => {
    console.error = originalConsoleError;
  });

  test.beforeEach(() => {
    mockQueryHandler = async () => ({ rows: [], rowCount: 0 });
  });

  test('GET /health returns 200 OK with running status', async () => {
    const res = await request(app).get('/health');

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.message, 'EDUX Backend is running');
  });

  test('POST /api/auth/login returns 400 Bad Request when credentials are missing', async () => {
    const res = await request(app).post('/api/auth/login').send({
      identifier: '',
      password: '',
    });

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, 'Validation failed');
    assert.equal(Array.isArray(res.body.errors), true);
  });

  test('GET /api/flashcards/decks returns 401 Unauthorized without Bearer token', async () => {
    const res = await request(app).get('/api/flashcards/decks');

    assert.equal(res.status, 401);
    assert.equal(res.body.success, false);
  });

  test('POST /api/flashcards/decks returns 403 Forbidden for STUDENT role', async () => {
    const studentToken = signToken(STUDENT_ID, 'student');

    mockQueryHandler = async (sql) => {
      const text = String(sql);
      if (text.includes('FROM public.users')) {
        return { rows: [{ id: STUDENT_ID, role: 'student' }], rowCount: 1 };
      }
      if (text.includes('FROM public.school_memberships sm')) {
        return { rows: mockMembershipRows(STUDENT_ID, 'student'), rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };

    const res = await request(app)
      .post('/api/flashcards/decks')
      .set('Authorization', `Bearer ${studentToken}`)
      .set('X-School-Id', SCHOOL_ID)
      .send({
        title: 'Unauthorized Deck Attempt',
        subject_id: SUBJECT_ID,
      });

    assert.equal(res.status, 403);
    assert.equal(res.body.success, false);
    assert.equal(res.body.code, 'INSUFFICIENT_SCHOOL_ROLE');
  });

  test('POST /api/flashcards/decks returns 400 Bad Request for LECTURER with invalid payload', async () => {
    const lecturerToken = signToken(LECTURER_ID, 'lecturer');

    mockQueryHandler = async (sql) => {
      const text = String(sql);
      if (text.includes('FROM public.users')) {
        return { rows: [{ id: LECTURER_ID, role: 'lecturer' }], rowCount: 1 };
      }
      if (text.includes('FROM public.school_memberships sm')) {
        return { rows: mockMembershipRows(LECTURER_ID, 'lecturer'), rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };

    const res = await request(app)
      .post('/api/flashcards/decks')
      .set('Authorization', `Bearer ${lecturerToken}`)
      .set('X-School-Id', SCHOOL_ID)
      .send({
        title: '',
        subject_id: 'invalid-uuid',
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, 'Validation failed');
  });

  test('GET /api/flashcards/decks returns 200 OK with mocked decks list for authenticated STUDENT', async () => {
    const studentToken = signToken(STUDENT_ID, 'student');

    mockQueryHandler = async (sql) => {
      const text = String(sql);
      if (text.includes('FROM public.users')) {
        return { rows: [{ id: STUDENT_ID, role: 'student' }], rowCount: 1 };
      }
      if (text.includes('FROM public.school_memberships sm')) {
        return { rows: mockMembershipRows(STUDENT_ID, 'student'), rowCount: 1 };
      }
      if (text.includes('COUNT(*)')) {
        return { rows: [{ count: '1', total: '1' }], rowCount: 1 };
      }
      if (text.includes('FROM flashcard_decks')) {
        return {
          rows: [
            {
              id: '66666666-6666-4666-8666-666666666666',
              title: 'CSD201 - Binary Search Tree',
              subject_id: SUBJECT_ID,
              is_public: true,
              card_count: '26',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    };

    const res = await request(app)
      .get('/api/flashcards/decks')
      .set('Authorization', `Bearer ${studentToken}`)
      .set('X-School-Id', SCHOOL_ID);

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(Array.isArray(res.body.data), true);
    assert.equal(res.body.pagination.page, 1);
    assert.equal(res.body.pagination.limit, 10);
  });

  test('GET /api/unknown-route returns 404 Not Found', async () => {
    const res = await request(app).get('/api/unknown-edux-route');

    assert.equal(res.status, 404);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, 'Route not found');
  });
});
