package dbq

// AnalyticsOverviewSQL is the text of AnalyticsOverview (sqlc keeps its
// statements unexported): the analytics package's EXPLAIN test and latency
// benchmark run it with EXPLAIN. Not generated; `make sqlc` leaves it alone.
const AnalyticsOverviewSQL = analyticsOverview

// ListAnalyticsHistorySQL and ListAnalyticsPredecessorsSQL are the texts of
// the project analytics' history reads, for the latency benchmark's EXPLAIN.
const (
	ListAnalyticsHistorySQL      = listAnalyticsHistory
	ListAnalyticsPredecessorsSQL = listAnalyticsPredecessors
)
