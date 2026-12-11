-- description_rev counts description changes. PATCH must name the rev it
-- edited (expected_description_rev); UpdateItemFields bumps it in SQL. A
-- constant default adds the column without rewriting the table.
ALTER TABLE work_items ADD COLUMN description_rev integer NOT NULL DEFAULT 0;
