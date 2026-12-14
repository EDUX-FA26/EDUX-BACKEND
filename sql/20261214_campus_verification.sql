BEGIN;

ALTER TABLE public.schools
  ADD COLUMN IF NOT EXISTS deployment_representative_email varchar(255),
  ADD COLUMN IF NOT EXISTS deployment_verified_at timestamptz;

-- Verification tokens establish consent to deploy a campus. Account invitations
-- retain their separate identity, authorization and lifecycle.
CREATE TABLE IF NOT EXISTS public.campus_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id),
  token_hash varchar(64) NOT NULL UNIQUE,
  campus_snapshot jsonb NOT NULL,
  agreement_version varchar(50) NOT NULL,
  agreement_content jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  revoked_at timestamptz,
  CHECK (confirmed_at IS NULL OR revoked_at IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS campus_verification_one_current
  ON public.campus_verifications (school_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS campus_verification_recent
  ON public.campus_verifications (school_id, created_at DESC, id DESC);

COMMIT;
