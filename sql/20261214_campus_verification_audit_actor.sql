BEGIN;

-- Match the original platform audit schema. Public campus verification has no user actor,
-- and the user foreign key can also clear the actor when an account is removed.
ALTER TABLE public.platform_audit_logs
  ALTER COLUMN actor_id DROP NOT NULL;

COMMIT;
