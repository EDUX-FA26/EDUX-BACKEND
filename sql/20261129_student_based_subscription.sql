-- ============================================================================
-- Migration: Student-Based SaaS Subscription Pricing & Real Quota Enforcement
-- Date: 2026-11-29
-- Description:
--   1. Align subscription_plans (basic, standard, premium) with Student-based
--      pricing and real training management feature names.
--   2. Add action_type, billing_cycle, requested_by to payment_transactions
--      for school upgrade & renewal checkouts via PayOS.
--   3. Allow 'upgraded' in subscription_history.action CHECK constraint.
--   4. Seed default 'basic' subscription for legacy active schools without one.
-- ============================================================================

BEGIN;

-- 1. Update core subscription plans to clean Student-based pricing & features
UPDATE public.subscription_plans
SET
  name = 'Gói Cơ Bản (Basic)',
  description = 'Trường và trung tâm quy mô nhỏ (tối đa 500 sinh viên)',
  price_monthly = 10000.00,
  price_yearly = 100000.00,
  student_limit = 500,
  features = '["Quản lý giảng viên","Quản lý lớp học","Quản lý môn học","Quản lý đào tạo","Bài tập và kiểm tra","Báo cáo thống kê","Công cụ hỗ trợ học tập"]'::jsonb,
  updated_at = NOW()
WHERE id = 'basic';

UPDATE public.subscription_plans
SET
  name = 'Gói Tiêu Chuẩn (Standard)',
  description = 'Trường đào tạo quy mô vừa (tối đa 2.000 sinh viên)',
  price_monthly = 20000.00,
  price_yearly = 200000.00,
  student_limit = 2000,
  features = '["Quản lý giảng viên","Quản lý lớp học","Quản lý môn học","Quản lý đào tạo","Bài tập và kiểm tra","Báo cáo thống kê","Công cụ hỗ trợ học tập"]'::jsonb,
  updated_at = NOW()
WHERE id = 'standard';

UPDATE public.subscription_plans
SET
  name = 'Gói Nâng Cao (Premium)',
  description = 'Trường đào tạo quy mô lớn (tối đa 10.000 sinh viên)',
  price_monthly = 30000.00,
  price_yearly = 300000.00,
  student_limit = 10000,
  features = '["Quản lý giảng viên","Quản lý lớp học","Quản lý môn học","Quản lý đào tạo","Bài tập và kiểm tra","Báo cáo thống kê","Công cụ hỗ trợ học tập"]'::jsonb,
  updated_at = NOW()
WHERE id = 'premium';

-- 2. Extend payment_transactions for upgrade / renewal flows
ALTER TABLE public.payment_transactions
  ADD COLUMN IF NOT EXISTS billing_cycle VARCHAR(20),
  ADD COLUMN IF NOT EXISTS action_type VARCHAR(30) NOT NULL DEFAULT 'registration',
  ADD COLUMN IF NOT EXISTS requested_by UUID REFERENCES public.users(id) ON DELETE SET NULL;

-- 3. Allow 'upgraded' in subscription_history.action
ALTER TABLE public.subscription_history
  DROP CONSTRAINT IF EXISTS subscription_history_action_check;

ALTER TABLE public.subscription_history
  ADD CONSTRAINT subscription_history_action_check
  CHECK (action IN ('activated', 'renewed', 'upgraded', 'expired', 'cancelled'));

-- 4. Ensure every existing active school has an explicit active subscription
INSERT INTO public.school_subscriptions (
  school_id, plan_id, billing_cycle, price_snapshot, status, start_date, end_date
)
SELECT
  s.id,
  'basic',
  'yearly',
  0.00,
  'active',
  NOW(),
  NOW() + INTERVAL '1 year'
FROM public.schools s
WHERE s.status = 'active'
  AND s.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.school_subscriptions ss WHERE ss.school_id = s.id
  )
ON CONFLICT DO NOTHING;

COMMIT;
