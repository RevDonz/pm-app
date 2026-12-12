-- Saved views gain the Fase 3 layouts Tabel (spreadsheet), Kalender
-- (calendar) and Gantt (gantt). Widening a CHECK never fails on data.
-- A Fase 2 web opens such a view in its default layout (layoutOf).
ALTER TABLE saved_views DROP CONSTRAINT saved_views_layout_check;
ALTER TABLE saved_views ADD CONSTRAINT saved_views_layout_check
    CHECK (layout IN ('board', 'list', 'spreadsheet', 'calendar', 'gantt'));
