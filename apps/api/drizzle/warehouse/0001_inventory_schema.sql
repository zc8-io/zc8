-- D81: the Warehouse app is Inventory (the org's asset register: one row per physical unit with its inventory
-- number). The schema follows the app; this folder keeps its old name (history).
ALTER SCHEMA "warehouse" RENAME TO "inventory";
