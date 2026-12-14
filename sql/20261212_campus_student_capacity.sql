BEGIN;

ALTER TABLE public.schools
  ADD COLUMN IF NOT EXISTS projected_student_count integer
  CHECK (projected_student_count BETWEEN 1 AND 10000000);

COMMIT;
