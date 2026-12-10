-- DECISIONS.md D50: the dashboard widget "cipa-panel" is now "safety-panel" (the Safety app's
-- lobby panels). Rewrites stored specs in place, keeping widget order.
UPDATE "dashboards"."dashboards" AS d
SET "spec" = jsonb_set(d."spec", '{widgets}', (
  SELECT jsonb_agg(CASE WHEN e.w->>'type' = 'cipa-panel' THEN jsonb_set(e.w, '{type}', '"safety-panel"') ELSE e.w END ORDER BY e.i)
  FROM jsonb_array_elements(d."spec"->'widgets') WITH ORDINALITY AS e(w, i)
))
WHERE jsonb_typeof(d."spec"->'widgets') = 'array' AND d."spec"->'widgets' @> '[{"type":"cipa-panel"}]';
