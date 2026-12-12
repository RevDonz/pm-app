package dbq

// AnalyticsOverviewSQL is the text of AnalyticsOverview (sqlc keeps its
// statements unexported): the analytics package's EXPLAIN test and latency
// benchmark run it with EXPLAIN. Not generated; `make sqlc` leaves it alone.
const AnalyticsOverviewSQL = analyticsOverview

// ListAnalyticsHistorySQL is the text of the project analytics' history
// read, for the latency benchmark's EXPLAIN and the losslessness test.
const ListAnalyticsHistorySQL = listAnalyticsHistory
