-- Do not assign authority over older submissions retroactively.
ALTER TABLE external_start_inbox ADD COLUMN mcp_owner TEXT;
