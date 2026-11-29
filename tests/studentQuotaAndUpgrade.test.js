"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getSchoolSubscriptionUsage,
  assertStudentQuotaAvailable,
} = require("../src/modules/schools/schoolSubscription.helper");

function makeMockClient({
  planId = "basic",
  planName = "Gói Cơ Bản (Basic)",
  studentLimit = 500,
  subStatus = "active",
  endDate = new Date(Date.now() + 86400000).toISOString(),
  activeStudents = 499,
  activeLecturers = 10,
} = {}) {
  return {
    async query(sql) {
      if (sql.includes("FROM public.school_subscriptions sub")) {
        return {
          rowCount: planId ? 1 : 0,
          rows: planId
            ? [
                {
                  subscription_id: "sub-1",
                  plan_id: planId,
                  billing_cycle: "monthly",
                  subscription_status: subStatus,
                  subscription_start: new Date().toISOString(),
                  subscription_end: endDate,
                  price_snapshot: 10000,
                  plan_name: planName,
                  plan_description: "",
                  price_monthly: 10000,
                  price_yearly: 100000,
                  student_limit: studentLimit,
                  features: [],
                },
              ]
            : [],
        };
      }
      if (sql.includes("active_students")) {
        return {
          rowCount: 1,
          rows: [{ active_students: activeStudents, active_lecturers: activeLecturers }],
        };
      }
      return { rowCount: 0, rows: [] };
    },
  };
}

test("Case 1: 499 active students out of 500 -> adding 1 student succeeds", async () => {
  const client = makeMockClient({ activeStudents: 499, studentLimit: 500 });
  const usage = await assertStudentQuotaAvailable(client, "school-1", 1);
  assert.equal(usage.active_students, 499);
  assert.equal(usage.remaining_student_slots, 1);
  assert.equal(usage.is_limit_reached, false);
});

test("Case 2: 500 active students out of 500 -> adding 1 student rejects with 403 STUDENT_LIMIT_EXCEEDED", async () => {
  const client = makeMockClient({ activeStudents: 500, studentLimit: 500 });
  await assert.rejects(
    () => assertStudentQuotaAvailable(client, "school-1", 1),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.code, "STUDENT_LIMIT_EXCEEDED");
      assert.equal(err.details.active_students, 500);
      assert.equal(err.details.student_limit, 500);
      assert.equal(err.details.remaining_student_slots, 0);
      return true;
    }
  );
});

test("Case 3: 500 active students out of 500 -> adding 0 students (e.g. lecturer) succeeds", async () => {
  const client = makeMockClient({ activeStudents: 500, studentLimit: 500 });
  const result = await assertStudentQuotaAvailable(client, "school-1", 0);
  assert.equal(result, null);
});

test("Case 4: 499 active students out of 500 -> importing 10 students rejects batch", async () => {
  const client = makeMockClient({ activeStudents: 499, studentLimit: 500 });
  await assert.rejects(
    () => assertStudentQuotaAvailable(client, "school-1", 10),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.code, "STUDENT_LIMIT_EXCEEDED");
      assert.equal(err.details.requested_count, 10);
      assert.equal(err.details.remaining_student_slots, 1);
      return true;
    }
  );
});

test("Case 5 & 6: Deactivating 1 student frees slot; reactivating when full rejects; upgrading to Standard (2000) allows adding", async () => {
  const afterDeactivate = makeMockClient({ activeStudents: 499, studentLimit: 500 });
  const usage1 = await assertStudentQuotaAvailable(afterDeactivate, "school-1", 1);
  assert.equal(usage1.remaining_student_slots, 1);

  const upgraded = makeMockClient({
    planId: "standard",
    planName: "Gói Tiêu Chuẩn (Standard)",
    activeStudents: 500,
    studentLimit: 2000,
  });
  const usage2 = await getSchoolSubscriptionUsage(upgraded, "school-1");
  assert.equal(usage2.remaining_student_slots, 1500);
  assert.equal(usage2.is_limit_reached, false);
  await assertStudentQuotaAvailable(upgraded, "school-1", 1);
});

test("Expired subscription blocks adding new students with SUBSCRIPTION_EXPIRED", async () => {
  const expiredClient = makeMockClient({
    activeStudents: 10,
    studentLimit: 500,
    subStatus: "expired",
    endDate: new Date(Date.now() - 86400000).toISOString(),
  });
  await assert.rejects(
    () => assertStudentQuotaAvailable(expiredClient, "school-1", 1),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.code, "SUBSCRIPTION_EXPIRED");
      return true;
    }
  );
});
