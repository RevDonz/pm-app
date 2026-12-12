-- Views saved with a Fase 3 layout fall back to the list before the Fase 2
-- CHECK returns; their filter, sort and name are kept.
UPDATE saved_views SET layout = 'list' WHERE layout NOT IN ('board', 'list');
ALTER TABLE saved_views DROP CONSTRAINT saved_views_layout_check;
ALTER TABLE saved_views ADD CONSTRAINT saved_views_layout_check
    CHECK (layout IN ('board', 'list'));
