-- Allow team todos to link to a platform project module (`module.id`) and to
-- any level of the project cockpit plan tree (`cockpit_node.id`: L1, L2, L3,
-- L4+). No foreign keys by repository rule; relationships are validated in the
-- handler and resolved with LEFT JOIN on read.
ALTER TABLE todo_item
    ADD COLUMN IF NOT EXISTS module_id UUID,
    ADD COLUMN IF NOT EXISTS linked_cockpit_node_id UUID;
