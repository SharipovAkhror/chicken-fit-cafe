-- Run in a read-only transaction. Results contain aggregate counts and menu labels.
WITH period AS (
  SELECT (timezone('Asia/Samarkand', now())::date - 29) AS first_day, timezone('Asia/Samarkand',now())::date AS last_day
), paid AS (
  SELECT o.id, o.order_type, o.total_amount, o.source, o.paid_at, o.created_at, o.reopened_at, o.precheck_at,
    timezone('Asia/Samarkand',coalesce(o.paid_at,o.created_at)) as local_paid
  FROM public.orders o CROSS JOIN period p
  WHERE o.source IS DISTINCT FROM 'dev_test' AND o.status <> 'cancelled' AND o.payment_status='paid'
    AND timezone('Asia/Samarkand',coalesce(o.paid_at,o.created_at))::date BETWEEN p.first_day AND p.last_day
), lines AS (
 SELECT i.* FROM public.order_items i JOIN paid o ON o.id=i.order_id
), events AS (
 SELECT e.order_id,e.type,e.payload FROM public.order_events e JOIN public.orders o ON o.id=e.order_id CROSS JOIN period p
 WHERE o.source IS DISTINCT FROM 'dev_test' AND timezone('Asia/Samarkand',e.at)::date BETWEEN p.first_day AND p.last_day
), weights AS (
 SELECT max(l.name_snapshot) as name, l.menu_item_id, round(l.weight_kg*1000)::int AS grams, count(*) AS lines
 FROM lines l WHERE l.menu_item_id IS NOT NULL AND l.weight_kg>0 GROUP BY l.menu_item_id,round(l.weight_kg*1000)
), top_weights AS (
 SELECT name,grams,lines FROM weights ORDER BY lines DESC, name, grams LIMIT 12
)
SELECT jsonb_build_object(
 'period', (SELECT to_jsonb(period) FROM period),
 'paid', (SELECT count(*) FROM paid),
 'active_days', (SELECT count(distinct local_paid::date) FROM paid),
 'legacy', (SELECT count(*) FROM paid WHERE source='legacy_rescue'),
 'inferred_dates', (SELECT count(*) FROM paid WHERE paid_at IS NULL),
 'without_lines', (SELECT count(*) FROM paid p WHERE NOT EXISTS (SELECT FROM lines l WHERE l.order_id=p.id)),
 'by_type', (SELECT jsonb_object_agg(order_type,n) FROM (SELECT order_type,count(*) n FROM paid GROUP BY 1) x),
 'peak_hours', (SELECT jsonb_agg(to_jsonb(x)) FROM (SELECT extract(hour FROM local_paid)::int as hour,count(*) n FROM paid GROUP BY 1 ORDER BY n DESC, hour LIMIT 5) x),
 'manual_price', (SELECT jsonb_build_object('comparable',count(*) FILTER (WHERE original_price IS NOT NULL),'changed',count(*) FILTER (WHERE unit_price<>original_price)) FROM lines),
 'weighted_lines', (SELECT count(*) FROM lines WHERE weight_kg>0),
 'common_weights', (SELECT jsonb_agg(to_jsonb(top_weights)) FROM top_weights),
 'event_coverage', (SELECT jsonb_object_agg(event,n) FROM (SELECT type || coalesce('/'||nullif(payload->>'status',''),'') AS event,count(*) n FROM events WHERE type IN ('status','kitchen_resend','price_override','cancelled','reopened_paid','reopened') GROUP BY 1) x),
 'prechecks', (SELECT count(*) FROM paid WHERE precheck_at IS NOT NULL),
 'reopens', (SELECT count(*) FROM paid WHERE reopened_at IS NOT NULL)
) AS audit;