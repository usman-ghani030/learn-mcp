-- Migration 013: Extend `public.reports` to track MCP Tasks progress,
-- `months` span (>12 triggers `input_required` elicitation), and `completed`/`cancelled` states.

ALTER TABLE public.reports
  ADD COLUMN IF NOT EXISTS months INTEGER NOT NULL DEFAULT 12 CHECK (months BETWEEN 1 AND 60),
  ADD COLUMN IF NOT EXISTS progress_pct INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100);

ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_status_check;

ALTER TABLE public.reports
  ADD CONSTRAINT reports_status_check
  CHECK (status IN ('running', 'waiting_approval', 'input_required', 'completed', 'published', 'cancelled', 'refused', 'failed'));
