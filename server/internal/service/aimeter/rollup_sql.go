package aimeter

import "strings"

const (
	rollupDimensions = "scope, user_id, workspace_id, attribution, scene, service_type, action, model, provider, provider_unit"
	rollupCounts     = "request_count, completed_count, failed_count, interrupted_count, pending_count"
	rollupMetrics    = "input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, " +
		"search_calls, result_count, tool_search_calls, image_calls, requested_images, generated_images, returned_images"
	rollupColumns = "period_start, " + rollupDimensions + ", " + rollupCounts + ", last_used_at, " + rollupMetrics + ", provider_amount"
)

func rollupSums(columns string) string {
	sums := strings.Split(columns, ", ")
	for i, column := range sums {
		sums[i] = "sum(" + column + ")::bigint AS " + column
	}
	return strings.Join(sums, ", ")
}

// Both the range boundaries and the day labels are explicitly UTC. An edge
// day can use live facts only. A month replaces its days when every UTC day of
// that month is wholly in range and materialized cleanly, including empty days.
const summaryCoverageSQL = `WITH bounds AS (
	SELECT $10::date AS first_day, $11::date AS last_day, $12::date AS tail_day
), calendar AS (
	SELECT first_day + day_offset AS utc_day, tail_day
	FROM bounds CROSS JOIN LATERAL generate_series(0, last_day - first_day) AS offsets(day_offset)
), days AS (
	SELECT c.utc_day, date_trunc('month', c.utc_day::timestamp)::date AS month_start,
	       d.archived_at IS NOT NULL AS archived,
	       (d.utc_day IS NOT NULL AND NOT d.dirty
	        AND (c.utc_day::timestamp AT TIME ZONE 'UTC') >= $1
	        AND c.utc_day < c.tail_day) AS clean
	FROM calendar c LEFT JOIN ai_gateway_usage_day d USING (utc_day)
), archive_check AS (
	SELECT EXISTS (SELECT 1 FROM days WHERE archived AND NOT clean) AS needs_archive
), months AS (
	SELECT month_start FROM days WHERE $9::text <> 'day'
	GROUP BY month_start
	HAVING bool_and(clean) AND count(*) = extract(day FROM month_start + interval '1 month - 1 day')
), coverage AS (
	SELECT d.utc_day, coalesce(m.month_start, d.utc_day) AS period_start,
	       CASE WHEN m.month_start IS NOT NULL THEN 'month' WHEN d.clean THEN 'day' END AS grain
	FROM days d LEFT JOIN months m USING (month_start)
),`

// The two scopes select their subjects independently. Picking a single
// revision before evaluating its quality prevents an older confirmed value
// from surviving a newer replacement, including a disputed replacement.
func liveUsageSQL(timePredicate string) string {
	metrics := strings.Split(rollupMetrics, ", ")
	for i, column := range metrics {
		condition := "measured"
		switch column {
		case "search_calls":
			// A known outbound dispatch does not require a supplier credit receipt.
			condition = "(measured OR scope='upstream')"
		case "image_calls", "requested_images", "returned_images":
			condition = "(measured OR (scope='user' AND service_type='image' AND outcome='completed' AND quality='partial' AND returned_images>0))"
		case "input_tokens", "output_tokens", "total_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens":
			// Interrupted and nonterminal snapshots are useful audit evidence
			// but must never be rolled into confirmed token consumption.
			condition = "measured AND quality IN ('reported','derived')"
		}
		metrics[i] = "CASE WHEN " + condition + " THEN " + column + " END AS " + column
	}
	return ` live_operations AS (
	SELECT o.id, o.accepted_at, o.user_id, o.workspace_id, o.attribution, o.scene, o.service_type,
	       o.action, o.model, o.requested_model, o.status, o.delivery
	FROM ai_gateway_operation o
	WHERE o.accepted_at >= $1::timestamptz AND o.accepted_at < $2::timestamptz
	  AND ($3::uuid IS NULL OR o.user_id = $3) AND ($4::uuid IS NULL OR o.workspace_id = $4)
	  AND ($5::text = '' OR o.scene = $5) AND ($6::text = '' OR o.service_type = $6)` + timePredicate + `
), subjects AS (
	SELECT 'user'::text AS scope, o.id AS operation_id, o.id AS subject_id, o.accepted_at,
	       o.user_id, o.workspace_id, o.attribution, o.scene, o.service_type, o.action,
	       coalesce(nullif(o.model, ''), o.requested_model) AS model, ''::text AS provider,
	       CASE WHEN o.status = 'failed' THEN 'failed'
	            WHEN o.status = 'interrupted' OR o.delivery = 'interrupted' THEN 'interrupted'
	            WHEN o.status = 'completed' AND o.delivery = 'complete' THEN 'completed'
	            ELSE 'unknown' END AS outcome
	FROM live_operations o WHERE $8::text <> 'upstream'
	UNION ALL
	SELECT 'upstream', o.id, a.id, o.accepted_at, o.user_id, o.workspace_id, o.attribution,
	       o.scene, o.service_type, o.action, coalesce(nullif(a.model, ''), a.routed_model), a.provider, a.status
	FROM live_operations o JOIN ai_gateway_attempt a ON a.operation_id = o.id
	WHERE $8::text <> 'user' AND a.status NOT IN ('pending', 'not_sent')
), snapshots AS (
	SELECT s.*, m.quality, ` + rollupMetrics + `, m.provider_unit, m.provider_amount,
	       CASE WHEN s.scope = 'user' THEN s.outcome = 'completed' AND m.quality IN ('reported', 'derived')
	            ELSE m.quality IN ('reported', 'derived', 'partial') END AS measured
	FROM subjects s
	LEFT JOIN LATERAL (
	    SELECT quality, ` + rollupMetrics + `, provider_unit, provider_amount
	    FROM ai_gateway_measurement m
	    WHERE m.subject_id = s.subject_id AND m.operation_id = s.operation_id
	    ORDER BY revision DESC LIMIT 1
	) m ON true
	WHERE $7::text = '' OR s.model = $7
), live_usage AS (
	SELECT (accepted_at AT TIME ZONE 'UTC')::date AS period_start,
	       scope, user_id, workspace_id, attribution, scene, service_type, action, model, provider,
	       CASE WHEN scope = 'upstream' AND measured THEN provider_unit END AS provider_unit,
	       1::bigint AS request_count, (outcome = 'completed')::int AS completed_count,
	       (outcome = 'failed')::int AS failed_count, (outcome = 'interrupted')::int AS interrupted_count,
	       (outcome = 'unknown' OR NOT coalesce(quality IN ('reported','derived','unavailable'), false)
          OR (scope='user' AND outcome='interrupted' AND service_type IN ('llm','embedding')
              AND EXISTS (SELECT 1 FROM ai_gateway_attempt a
                  WHERE a.operation_id=snapshots.operation_id AND a.status<>'not_sent' AND
                  coalesce((SELECT mm.quality FROM ai_gateway_measurement mm
                    WHERE mm.subject_id=a.id AND mm.operation_id=a.operation_id
                    ORDER BY mm.revision DESC LIMIT 1),'missing') IN ('missing','partial','conflict'))))::int AS pending_count,
	       accepted_at AS last_used_at, ` + strings.Join(metrics, ", ") + `,
	       CASE WHEN scope = 'upstream' AND measured THEN provider_amount END AS provider_amount
	FROM snapshots
)`
}

var rollupAggregate = rollupDimensions + ", " + rollupSums(rollupCounts) + ", max(last_used_at), " +
	rollupSums(rollupMetrics) + ", sum(provider_amount)"

var rollupLiveDaySQL = "WITH" + liveUsageSQL("") + `
	INSERT INTO ai_gateway_usage_rollup (grain, ` + rollupColumns + `)
	SELECT 'day', period_start, ` + rollupAggregate + `
	FROM live_usage GROUP BY period_start, ` + rollupDimensions

const rollupLegacyDaySQL = `INSERT INTO ai_gateway_usage_rollup (
	grain, period_start, scope, user_id, attribution, scene, service_type, action, model, provider,
	request_count, completed_count, failed_count, interrupted_count, pending_count, last_used_at,
	input_tokens, output_tokens, total_tokens, search_calls
)
SELECT 'day', ($1::timestamptz AT TIME ZONE 'UTC')::date, 'legacy', user_id, '', '', service_type, '', model, '',
	   count(*), 0, 0, 0, 0, max(created_at), sum(prompt_tokens)::bigint, sum(completion_tokens)::bigint,
	   sum(total_tokens)::bigint, sum(search_count)::bigint
FROM ai_gateway_usage_log
WHERE created_at >= $1 AND created_at < $2::timestamptz AND service_type IN ('llm', 'embedding', 'search', 'image')
GROUP BY user_id, service_type, model`

var rollupMonthSQL = `INSERT INTO ai_gateway_usage_rollup (grain, ` + rollupColumns + `)
	SELECT 'month', $1::date, ` + rollupAggregate + `
	FROM ai_gateway_usage_rollup
	WHERE grain = 'day' AND period_start >= $1 AND period_start < ($1 + interval '1 month')::date
	GROUP BY ` + rollupDimensions
