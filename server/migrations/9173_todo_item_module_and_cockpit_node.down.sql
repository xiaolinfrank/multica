ALTER TABLE todo_item
    DROP COLUMN IF EXISTS linked_cockpit_node_id,
    DROP COLUMN IF EXISTS module_id;
