-- ============================================================
-- SUPABASE MIGRATION VERIFICATION SCRIPT
-- Run on both Source and Target databases and compare outputs
-- ============================================================

-- 1. Exact row count for every table in public schema
SELECT
  n.nspname AS schema_name,
  c.relname AS table_name,
  (xpath('/row/cnt/text()', xml_count))[1]::text::int AS exact_row_count
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL (
  SELECT query_to_xml(
    format('SELECT count(*) AS cnt FROM %I.%I', n.nspname, c.relname),
    false, true, ''
  ) AS xml_count
) q
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
ORDER BY c.relname;

-- 2. Verify RLS enabled status and policy counts per table
SELECT
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled,
  COUNT(p.polname) AS policy_count
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_policy p ON p.polrelid = c.oid
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
GROUP BY c.relname, c.relrowsecurity
ORDER BY c.relname;

-- 3. Verify sequence current values (last_value)
SELECT
  schemaname,
  sequencename,
  last_value
FROM pg_sequences
WHERE schemaname = 'public'
ORDER BY sequencename;
