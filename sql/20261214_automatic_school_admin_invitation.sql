BEGIN;

-- Match the canonical invitation schema (ON DELETE SET NULL).
-- An invitation after public campus verification is issued by the system.
ALTER TABLE public.school_invitations ALTER COLUMN invited_by DROP NOT NULL;

COMMIT;
