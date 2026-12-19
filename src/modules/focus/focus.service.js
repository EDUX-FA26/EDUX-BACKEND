const { pool } = require('../../config/db.config');
const { AppError } = require('../../utils/appError');
const { askGemini } = require('../../config/gemini.config');
const Timer = require('./focusTimer');
const Repo = require('./focus.repository');
const {
  BACKGROUNDS,
  SOUNDS,
  SOUND_IDS,
  DEFAULT_PREFERENCES,
} = require('./focus.constants');

// ── helpers ──────────────────────────────────────────────

function viewOf(row, now) {
  return Timer.toView(Timer.withLiveFocus(row, now), now);
}

function isEnded(row) {
  return row.status === Timer.STATUS.COMPLETED || row.status === Timer.STATUS.CANCELLED;
}

/** Chạy `fn` trên phiên đã khóa dòng + đã chốt theo thời gian thực, rồi ghi lại. */
async function mutateSession(userId, id, now, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const row = await Repo.lockById(client, id, userId);
    if (!row) throw new AppError('SESSION_NOT_FOUND', 404);

    const settled = Timer.settle(row, now);
    const next = (await fn(settled, client)) || settled;

    const fresh = await Repo.persist(client, next);
    fresh.todo_title = next.todo_title;

    await client.query('COMMIT');
    return fresh;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function assertTodoLinkable(client, userId, todoId) {
  const todo = await Repo.findLinkableTodo(client, todoId, userId);
  if (!todo) throw new AppError('TODO_NOT_FOUND', 404);
  if (todo.status === 'COMPLETED') throw new AppError('TODO_ALREADY_COMPLETED', 409);
  return todo;
}

function rowToPreferences(row) {
  if (!row) return { ...DEFAULT_PREFERENCES, sounds: DEFAULT_PREFERENCES.sounds.map((s) => ({ ...s })) };

  const stored = Array.isArray(row.sounds) ? row.sounds : [];
  // Luôn trả đủ mọi âm thanh trong danh mục để FE vẽ mixer ổn định
  const sounds = SOUND_IDS.map((id) => {
    const found = stored.find((s) => s.id === id);
    return found
      ? { id, enabled: Boolean(found.enabled), volume: Number(found.volume) }
      : { id, enabled: false, volume: 0.5 };
  });

  return {
    backgroundId: row.background_id,
    masterVolume: Number(row.master_volume),
    sounds,
    focusMinutes: row.focus_minutes,
    shortBreakMinutes: row.short_break_minutes,
    longBreakMinutes: row.long_break_minutes,
    longBreakEvery: row.long_break_every,
    autoStartNext: row.auto_start_next,
  };
}

// ── service ──────────────────────────────────────────────

const FocusService = {
  // Nhóm A — Focus Session
  async start(userId, input, now = new Date()) {
    // Chỉ query preferences khi client không truyền đủ cấu hình Pomodoro
    const needsPrefs =
      input.focusMinutes === undefined ||
      input.shortBreakMinutes === undefined ||
      input.longBreakMinutes === undefined ||
      input.longBreakEvery === undefined;

    const prefs = needsPrefs
      ? rowToPreferences(await Repo.getPreferences(userId))
      : DEFAULT_PREFERENCES;

    const config = {
      timerMode: input.timerMode || 'pomodoro',
      focusMinutes: input.focusMinutes ?? prefs.focusMinutes,
      shortBreakMinutes: input.shortBreakMinutes ?? prefs.shortBreakMinutes,
      longBreakMinutes: input.longBreakMinutes ?? prefs.longBreakMinutes,
      longBreakEvery: input.longBreakEvery ?? prefs.longBreakEvery,
    };

    let todoTitle;
    if (input.todoId) {
      const todo = await assertTodoLinkable(null, userId, input.todoId);
      todoTitle = todo.title;
    }

    let row;
    try {
      row = await Repo.insert(null, {
        userId,
        todoId: input.todoId || null,
        note: input.note,
        now,
        ...config,
      });
    } catch (error) {
      // Chỉ cho phép 1 phiên hoạt động / người dùng (unique index ở mức DB).
      // Trả lại phiên hiện có để client (kể cả khi retry do mạng) đồng bộ lại.
      if (error.code === '23505' && error.constraint === 'uq_focus_sessions_one_active') {
        const current = await FocusService.getCurrent(userId, now);
        throw new AppError('ACTIVE_SESSION_EXISTS', 409, current);
      }
      throw error;
    }

    if (todoTitle !== undefined) row.todo_title = todoTitle;
    return viewOf(row, now);
  },

  /** Phiên đang hoạt động (đã chốt các pha hết giờ). `null` nếu không có. */
  async getCurrent(userId, now = new Date()) {
    const active = await Repo.findActive(userId);
    if (!active) return null;

    // Nếu pha chưa hết giờ thì trả về ngay, tránh lock + UPDATE DB thừa
    const settled = Timer.settle(active, now);
    if (settled.phase_seq === active.phase_seq && settled.status === active.status) {
      return viewOf(active, now);
    }

    try {
      const row = await mutateSession(userId, active.id, now, async () => null);
      return viewOf(row, now);
    } catch (error) {
      // Phiên vừa được đóng bởi request khác giữa hai truy vấn
      if (error instanceof AppError && error.message === 'SESSION_NOT_FOUND') return null;
      throw error;
    }
  },

  async getById(userId, id, now = new Date()) {
    const row = await Repo.findById(null, id, userId);
    if (!row) throw new AppError('SESSION_NOT_FOUND', 404);

    if (isEnded(row)) return viewOf(row, now);

    const settledCheck = Timer.settle(row, now);
    if (settledCheck.phase_seq === row.phase_seq && settledCheck.status === row.status) {
      return viewOf(row, now);
    }

    const settled = await mutateSession(userId, id, now, async () => null);
    return viewOf(settled, now);
  },

  async pause(userId, id, now = new Date()) {
    const row = await mutateSession(userId, id, now, async (s) => {
      if (isEnded(s)) throw new AppError('SESSION_ALREADY_ENDED', 409);
      return Timer.pause(s, now); // đã PAUSED → không đổi (idempotent)
    });
    return viewOf(row, now);
  },

  async resume(userId, id, now = new Date()) {
    const row = await mutateSession(userId, id, now, async (s) => {
      if (isEnded(s)) throw new AppError('SESSION_ALREADY_ENDED', 409);
      return Timer.resume(s, now); // đang chạy → không đổi (idempotent)
    });
    return viewOf(row, now);
  },

  async adjust(userId, id, { deltaMinutes }, now = new Date()) {
    const row = await mutateSession(userId, id, now, async (s) => {
      if (isEnded(s)) throw new AppError('SESSION_ALREADY_ENDED', 409);
      return Timer.adjust(s, deltaMinutes, now);
    });
    return viewOf(row, now);
  },

  async finish(userId, id, { note } = {}, now = new Date()) {
    const row = await mutateSession(userId, id, now, async (s) => {
      if (s.status === Timer.STATUS.COMPLETED) return s; // gọi lặp lại: giữ nguyên kết quả
      if (s.status === Timer.STATUS.CANCELLED) throw new AppError('SESSION_ALREADY_ENDED', 409);

      const ended = Timer.end(s, now, Timer.STATUS.COMPLETED);
      if (note !== undefined) ended.note = note;
      return ended;
    });
    return viewOf(row, now);
  },

  async patch(userId, id, body, now = new Date()) {
    const row = await mutateSession(userId, id, now, async (s, client) => {
      let next = { ...s };

      if (body.note !== undefined) next.note = body.note;

      if (isEnded(s)) {
        // Phiên đã kết thúc chỉ cho sửa ghi chú; huỷ lặp lại là idempotent.
        const wantsOnlyNote =
          body.todoId === undefined && body.resetPhase === undefined &&
          (body.status === undefined || (body.status === 'CANCELLED' && s.status === 'CANCELLED'));
        if (!wantsOnlyNote) throw new AppError('SESSION_ALREADY_ENDED', 409);
        return next;
      }

      if (body.todoId !== undefined) {
        if (body.todoId) {
          const todo = await assertTodoLinkable(client, userId, body.todoId);
          next.todo_id = body.todoId;
          next.todo_title = todo.title;
        } else {
          next.todo_id = null;
          next.todo_title = null;
        }
      }

      if (body.resetPhase) next = { ...Timer.resetPhase(next, now), note: next.note, todo_id: next.todo_id };
      if (body.status === 'CANCELLED') next = Timer.end(next, now, Timer.STATUS.CANCELLED);

      return next;
    });
    return viewOf(row, now);
  },

  async list(userId, query, now = new Date()) {
    const { rows, pagination } = await Repo.list(userId, {
      statuses: query.status ? [query.status] : undefined,
      todoId: query.todoId,
      from: query.from,
      to: query.to,
      page: query.page,
      limit: query.limit,
    });
    return { items: rows.map((r) => viewOf(r, now)), pagination };
  },

  async history(userId, query, now = new Date()) {
    let from = query.from;
    let to = query.to;
    if (query.timeframe && !from && !to) {
      const bounds = await Repo.resolveTimeframeDates(query.timeframe);
      from = bounds.startDate || undefined;
      to = bounds.endDate || undefined;
    }
    const statuses = query.status
      ? [query.status]
      : [Timer.STATUS.COMPLETED, Timer.STATUS.CANCELLED];

    const { rows, pagination } = await Repo.list(userId, {
      statuses,
      todoId: query.todoId,
      from,
      to,
      page: query.page,
      limit: query.limit,
    });
    return { items: rows.map((r) => viewOf(r, now)), pagination };
  },

  // Nhóm D — thống kê cơ bản (Backward compatibility)
  summary: (userId, query) => Repo.summary(userId, query),
  daily: (userId, { days }) => Repo.daily(userId, days),
  weekly: (userId, { weeks }) => Repo.weekly(userId, weeks),

  // Nhóm D — thống kê chuyên sâu (P0 Dashboard)
  overview: (userId, query) => Repo.statsOverview(userId, query),
  dailyStats: (userId, query) => Repo.statsDaily(userId, query),
  heatmap: (userId, query) => Repo.statsHeatmap(userId, query.days),
  distribution: (userId, query) => Repo.statsDistribution(userId, query),
  todosStats: (userId, query) => Repo.statsTodos(userId, query),

  async insights(userId, query) {
    const [overview, distribution, openTodos] = await Promise.all([
      Repo.statsOverview(userId, query),
      Repo.statsDistribution(userId, query),
      Repo.findOpenTodosForInsights(userId, 3).catch(() => []),
    ]);

    const m = overview.metrics;
    const comp = overview.comparison;

    // Định dạng thời gian tự nhiên tiếng Việt (tránh lỗi "0.0 giờ")
    const formatDurationVN = (sec) => {
      const s = Math.max(0, Math.floor(sec || 0));
      const h = Math.floor(s / 3600);
      const mins = Math.floor((s % 3600) / 60);
      const rem = s % 60;
      if (h > 0) return mins > 0 ? `${h} giờ ${mins} phút` : `${h} giờ`;
      if (mins > 0) return rem > 0 && mins < 10 ? `${mins} phút ${rem} giây` : `${mins} phút`;
      return `${rem} giây`;
    };

    // Tính Điểm Tập Trung (Focus Score 0–100) theo 3 trụ cột
    const completionRatio = m.totalSessions > 0 ? m.completedSessions / m.totalSessions : 0;
    const depthRatio = Math.min(1, (m.averageSessionSeconds || 0) / 1500); // 25 phút = 100%
    const focusQuality = m.totalSessions > 0
      ? Math.round((completionRatio * 0.6 + depthRatio * 0.4) * 100)
      : 0;
    const consistency = m.totalSessions > 0
      ? Math.min(100, m.currentStreak * 20 + Math.min(20, m.completedSessions * 5))
      : 0;
    const goalAlignment = m.totalLinkedTodos > 0
      ? Math.min(100, 40 + Math.round((m.todoCompletionRate || 0) * 0.6))
      : 0;
    const overallScore = m.totalSessions > 0
      ? Math.round(focusQuality * 0.5 + consistency * 0.3 + goalAlignment * 0.2)
      : 0;

    const focusScore = {
      overall: overallScore,
      pillars: [
        { key: 'focusQuality', label: 'Độ tập trung', score: focusQuality },
        { key: 'consistency', label: 'Độ đều đặn', score: consistency },
        { key: 'goalAlignment', label: 'Gắn mục tiêu', score: goalAlignment },
      ],
    };

    // Xác định danh hiệu nhịp học (Persona)
    const peakSlotKey = distribution.peakSlot?.slot || null;
    const persona =
      m.totalSessions === 0
        ? 'Người khởi hành'
        : overallScore >= 80 && m.pomodoros >= 4
          ? 'Bậc thầy tập trung'
          : m.currentStreak >= 5
            ? 'Chiến binh bền bỉ'
            : m.averageSessionSeconds > 0 && m.averageSessionSeconds < 300
              ? 'Người đang làm nóng'
              : peakSlotKey === 'morning'
                ? 'Chim sớm năng suất'
                : peakSlotKey === 'afternoon'
                  ? 'Tia chớp buổi chiều'
                  : peakSlotKey === 'evening'
                    ? 'Chiến sĩ buổi tối'
                    : peakSlotKey === 'night'
                      ? 'Cú đêm tập trung'
                      : 'Người xây thói quen';

    // Đề xuất phiên học tiếp theo có thể bấm chạy 1 chạm
    const primaryTodo = openTodos[0] || null;
    const suggestedMinutes =
      m.totalSessions === 0 || m.averageSessionSeconds < 600 || m.cancelledSessions > m.completedSessions
        ? 15
        : m.averageSessionSeconds >= 1800
          ? 30
          : 25;

    const defaultSessionReason = primaryTodo
      ? `Tập trung ${suggestedMinutes} phút để xử lý gọn nhiệm vụ "${primaryTodo.title}".`
      : m.averageSessionSeconds < 600
        ? `Bắt đầu với phiên ngắn ${suggestedMinutes} phút giúp dễ vào guồng và hoàn thành trọn vẹn 1 Pomodoro.`
        : `Duy trì nhịp học ổn định với phiên Pomodoro ${suggestedMinutes} phút.`;

    const suggestedSession = {
      title: primaryTodo ? primaryTodo.title : 'Phiên tập trung bứt phá',
      mode: 'pomodoro',
      focusMinutes: suggestedMinutes,
      todoId: primaryTodo?.id || null,
      reason: defaultSessionReason,
    };

    if (m.totalSessions === 0) {
      return {
        headline: primaryTodo
          ? `Khởi động ngay với "${primaryTodo.title}" để mở đầu chuỗi tập trung!`
          : 'Bắt đầu hành trình tập trung của bạn cùng EduX!',
        persona,
        focusScore,
        highlights: [
          'Bạn chưa có phiên học tập nào được ghi nhận trong khoảng thời gian này.',
          primaryTodo
            ? `Nhiệm vụ đang chờ ưu tiên: "${primaryTodo.title}".`
            : 'Chế độ Pomodoro 15–25 phút là cách nhanh nhất để tạo đà tập trung.',
        ],
        improvements: [
          'Đặt mục tiêu hoàn thành tối thiểu 1 phiên tập trung trọn vẹn hôm nay.',
          'Gắn nhiệm vụ từ To-Do-List trước khi bấm bắt đầu để hệ thống đo hiệu suất.',
        ],
        recommendation: primaryTodo
          ? `Bấm chạy ngay phiên 15 phút gắn với "${primaryTodo.title}" để phá vỡ sức ỳ ban đầu.`
          : 'Đặt mục tiêu 1 đến 2 phiên Pomodoro 15–25 phút mỗi ngày để tạo nhịp học bền vững.',
        suggestedSession,
        isAiGenerated: false,
      };
    }

    const durationText = formatDurationVN(m.totalFocusSeconds);
    const avgText = formatDurationVN(m.averageSessionSeconds);
    const peakText = distribution.peakSlot ? distribution.peakSlot.label : 'chưa xác định';

    // Tránh hiển thị % tăng trưởng ảo kiểu "+1771%" khi kỳ trước dưới 5 phút
    let compText = 'tích lũy toàn thời gian';
    if (comp.diffPercent != null) {
      if ((comp.prevFocusSeconds || 0) < 300) {
        compText = m.totalFocusSeconds > (comp.prevFocusSeconds || 0)
          ? 'cải thiện tích cực so với chu kỳ trước'
          : 'tương đương chu kỳ trước';
      } else if (comp.diffPercent > 0) {
        compText = `tăng ${comp.diffPercent}% so với chu kỳ trước`;
      } else if (comp.diffPercent < 0) {
        compText = `giảm ${Math.abs(comp.diffPercent)}% so với chu kỳ trước`;
      } else {
        compText = 'ổn định so với chu kỳ trước';
      }
    }

    // Chẩn đoán các điểm cần khắc phục thực tế
    const improvements = [];
    if (m.averageSessionSeconds < 300) {
      improvements.push(
        `Thời lượng trung bình mỗi phiên còn ngắn (${avgText}) — thử chạy trọn 1 phiên 15 phút không dừng giữa chừng.`
      );
    }
    if (m.cancelledSessions > 0 && m.cancelledSessions >= m.completedSessions) {
      improvements.push(
        `Tỷ lệ bỏ dở còn cao (${m.cancelledSessions}/${m.totalSessions} phiên) — hãy chia nhỏ bài học và tắt thông báo gây xao nhãng.`
      );
    }
    if (m.totalLinkedTodos === 0) {
      improvements.push(
        primaryTodo
          ? `Bạn chưa gắn To-Do vào phiên học — hãy gắn ngay "${primaryTodo.title}" để theo dõi tiến độ từng việc.`
          : 'Chưa có phiên nào gắn với To-Do-List — chọn 1 mục tiêu cụ thể trước khi học giúp tăng tập trung rõ rệt.'
      );
    }
    if (m.pomodoros === 0) {
      improvements.push(
        'Chưa chốt được chu kỳ Pomodoro trọn vẹn nào — hoàn thành 1 phiên 15–25 phút sẽ giúp bạn cảm nhận rõ nhịp học sâu.'
      );
    }
    if (improvements.length === 0) {
      improvements.push(
        `Thử nâng nhẹ độ sâu phiên học lên ${suggestedMinutes} phút vào khung giờ vàng (${peakText}) để tối đa hóa hiệu suất.`
      );
    }

    const fallback = {
      headline: m.currentStreak >= 3
        ? `Phong độ rất tốt! Bạn đang giữ chuỗi ${m.currentStreak} ngày tập trung liên tục.`
        : m.totalFocusSeconds >= 1800
          ? `Bạn đã tích lũy ${durationText} tập trung chất lượng với ${m.completedSessions} phiên hoàn thành.`
          : `Bước khởi đầu tốt với ${durationText} tập trung — hãy chinh phục trọn 1 phiên ${suggestedMinutes} phút ngay!`,
      persona,
      focusScore,
      highlights: [
        `Đạt ${durationText} tập trung thực tế qua ${m.completedSessions}/${m.totalSessions} phiên hoàn thành (${compText}).`,
        distribution.peakSlot
          ? `Khung giờ tập trung hiệu quả nhất là ${peakText} (${distribution.peakSlot.percentage}% thời lượng).`
          : 'Bạn đã bắt đầu hình thành thói quen mở phòng học tập trung.',
        m.totalLinkedTodos > 0
          ? `Tỷ lệ hoàn thành nhiệm vụ gắn phiên đạt ${m.todoCompletionRate}% (${m.completedLinkedTodos}/${m.totalLinkedTodos} việc).`
          : `Kỷ lục phiên dài nhất đạt ${formatDurationVN(m.longestSessionSeconds)}.`,
      ],
      improvements: improvements.slice(0, 3),
      recommendation: primaryTodo
        ? `Bạn đang có nhiệm vụ "${primaryTodo.title}" chưa xong — hãy chạy ngay 1 phiên ${suggestedMinutes} phút vào khung ${peakText} để giải quyết dứt điểm.`
        : m.averageSessionSeconds < 300
          ? `Hãy thử phiên Pomodoro ngắn ${suggestedMinutes} phút để vượt qua giai đoạn khởi động và hoàn thành trọn vẹn chu kỳ đầu tiên.`
          : `Tiếp tục duy trì lịch học đều đặn vào khung giờ vàng (${peakText}) để nâng Điểm Tập Trung vượt mốc 80.`,
      suggestedSession,
      isAiGenerated: false,
    };

    try {
      if (!process.env.GEMINI_API_KEY) return fallback;

      const openTodoListText = openTodos.length > 0
        ? openTodos.map((t, i) => `${i + 1}. "${t.title}" (ưu tiên: ${t.priority})`).join('\n')
        : 'Không có nhiệm vụ đang mở';

      const prompt = `Bạn là Trợ lý Học tập AI của nền tảng EduX. Dựa trên số liệu thực tế của sinh viên:
- Tổng thời gian tập trung: ${durationText} (${m.completedSessions} phiên hoàn thành, ${m.cancelledSessions} phiên bỏ dở, trung bình ${avgText}/phiên, dài nhất ${formatDurationVN(m.longestSessionSeconds)}).
- Số Pomodoro hoàn thành trọn vẹn: ${m.pomodoros}.
- Chuỗi học liên tục (streak): ${m.currentStreak} ngày (kỷ lục: ${m.longestStreak} ngày).
- Xu hướng so với kỳ trước: ${compText}.
- Khung giờ vàng: ${peakText}.
- Nhiệm vụ gắn phiên: ${m.completedLinkedTodos}/${m.totalLinkedTodos} hoàn thành (${m.todoCompletionRate}%).
- Điểm Tập Trung tổng hợp: ${overallScore}/100.
- Nhiệm vụ đang mở trong To-Do-List:
${openTodoListText}

Yêu cầu:
- Dùng đúng đơn vị thời gian tự nhiên tiếng Việt (tuyệt đối KHÔNG viết "0.0 giờ" hay "% tăng trưởng ảo").
- Đề cập trực tiếp tên nhiệm vụ đang mở nếu có để lời khuyên thật cá nhân hóa.
- Trả về DUY NHẤT một JSON hợp lệ (không bọc markdown):
{
  "headline": "1 câu nhận xét truyền cảm hứng, ngắn gọn, tự nhiên",
  "highlights": ["2 đến 3 điểm sáng ngắn gọn dựa trên số liệu thật"],
  "improvements": ["2 điểm cần khắc phục cụ thể, thực tế"],
  "recommendation": "1 lời khuyên hành động được ngay lúc này",
  "sessionReason": "1 câu ngắn giải thích vì sao nên chạy phiên ${suggestedMinutes} phút tiếp theo"
}`;

      const aiText = await askGemini(prompt);
      const cleanJson = aiText.replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson);
      if (parsed.headline && Array.isArray(parsed.highlights) && parsed.recommendation) {
        return {
          headline: parsed.headline,
          persona,
          focusScore,
          highlights: parsed.highlights.slice(0, 3),
          improvements: Array.isArray(parsed.improvements) && parsed.improvements.length > 0
            ? parsed.improvements.slice(0, 3)
            : fallback.improvements,
          recommendation: parsed.recommendation,
          suggestedSession: {
            ...suggestedSession,
            reason: parsed.sessionReason || suggestedSession.reason,
          },
          isAiGenerated: true,
        };
      }
      return fallback;
    } catch {
      return fallback;
    }
  },

  // Nhóm E — cấu hình phòng học
  async getPreferences(userId) {
    return {
      preferences: rowToPreferences(await Repo.getPreferences(userId)),
      catalog: { backgrounds: BACKGROUNDS, sounds: SOUNDS },
    };
  },

  /** Upsert; trường bị bỏ qua giữ nguyên giá trị hiện tại. */
  async savePreferences(userId, input) {
    const current = rowToPreferences(await Repo.getPreferences(userId));
    const merged = { ...current, ...input };

    if (input.sounds) {
      // Giữ nguyên âm thanh không được gửi lên
      merged.sounds = SOUND_IDS.map(
        (id) => input.sounds.find((s) => s.id === id) || current.sounds.find((s) => s.id === id)
      );
    }

    const saved = await Repo.upsertPreferences(userId, merged);
    return {
      preferences: rowToPreferences(saved),
      catalog: { backgrounds: BACKGROUNDS, sounds: SOUNDS },
    };
  },
};

module.exports = FocusService;
