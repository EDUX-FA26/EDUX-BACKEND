BEGIN;

CREATE SEQUENCE IF NOT EXISTS public.campus_payos_order_code START WITH 2000000000000 MAXVALUE 9007199254740991;

ALTER TABLE public.schools
  ADD COLUMN IF NOT EXISTS fpt_approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS requires_service_activation boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS campus_initialized_at timestamptz,
  ADD COLUMN IF NOT EXISTS onboarding_admin_email varchar(255),
  ADD COLUMN IF NOT EXISTS proposed_plan_id varchar(50) REFERENCES public.subscription_plans(id),
  ADD COLUMN IF NOT EXISTS proposed_by uuid REFERENCES public.users(id),
  ADD COLUMN IF NOT EXISTS proposed_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS fpt_school_code_unique
  ON public.schools (upper(code)) WHERE fpt_approved_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.school_manager_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id),
  manager_user_id uuid NOT NULL REFERENCES public.platform_admins(user_id),
  assigned_by uuid NOT NULL REFERENCES public.users(id),
  assigned_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS school_one_current_manager
  ON public.school_manager_assignments (school_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS school_current_manager_lookup
  ON public.school_manager_assignments (manager_user_id, school_id) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS public.plan_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id varchar(50) NOT NULL REFERENCES public.subscription_plans(id),
  version integer NOT NULL CHECK (version > 0),
  content text NOT NULL CHECK (length(btrim(content)) > 0),
  published_by uuid NOT NULL REFERENCES public.users(id),
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_id, version),
  UNIQUE (id, plan_id)
);

CREATE TABLE IF NOT EXISTS public.service_terms_acceptances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id),
  user_id uuid NOT NULL REFERENCES public.users(id),
  plan_id varchar(50) NOT NULL REFERENCES public.subscription_plans(id),
  terms_id uuid NOT NULL,
  billing_cycle varchar(20) NOT NULL CHECK (billing_cycle IN ('monthly', 'yearly')),
  price_snapshot numeric(15, 2) NOT NULL,
  student_limit_snapshot integer,
  duration_months integer NOT NULL CHECK (duration_months > 0),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (terms_id, plan_id) REFERENCES public.plan_terms(id, plan_id)
);
CREATE INDEX IF NOT EXISTS service_terms_acceptances_school_recent
  ON public.service_terms_acceptances (school_id, accepted_at DESC);

CREATE OR REPLACE FUNCTION public.reject_service_terms_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Published service terms and their acceptances are immutable';
END;
$$;

DROP TRIGGER IF EXISTS plan_terms_immutable ON public.plan_terms;
CREATE TRIGGER plan_terms_immutable BEFORE UPDATE OR DELETE ON public.plan_terms
  FOR EACH ROW EXECUTE FUNCTION public.reject_service_terms_change();
DROP TRIGGER IF EXISTS service_terms_acceptances_immutable ON public.service_terms_acceptances;
CREATE TRIGGER service_terms_acceptances_immutable BEFORE UPDATE OR DELETE ON public.service_terms_acceptances
  FOR EACH ROW EXECUTE FUNCTION public.reject_service_terms_change();

ALTER TABLE public.payment_transactions
  ADD COLUMN IF NOT EXISTS terms_acceptance_id uuid UNIQUE REFERENCES public.service_terms_acceptances(id);
ALTER TABLE public.school_subscriptions
  ADD COLUMN IF NOT EXISTS terms_acceptance_id uuid REFERENCES public.service_terms_acceptances(id),
  ADD COLUMN IF NOT EXISTS student_limit_snapshot integer;

CREATE TABLE IF NOT EXISTS public.campus_support_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id),
  requested_by uuid NOT NULL REFERENCES public.users(id),
  subject varchar(200) NOT NULL,
  message text NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved')),
  resolution text,
  updated_by uuid REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS campus_support_school_recent
  ON public.campus_support_requests (school_id, created_at DESC);

-- Preserve the quota in force at migration time for subscriptions already in use.
UPDATE public.school_subscriptions subscription
SET student_limit_snapshot = plan.student_limit
FROM public.subscription_plans plan
WHERE subscription.plan_id = plan.id AND subscription.status = 'active'
  AND subscription.student_limit_snapshot IS NULL AND subscription.terms_acceptance_id IS NULL;

COMMIT;
