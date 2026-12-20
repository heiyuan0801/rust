-- Timing belongs to one upstream attempt. NULL means unobserved, not zero.
ALTER TABLE attempts ADD COLUMN ttft_ms INTEGER CHECK (ttft_ms >= 0);
ALTER TABLE attempts ADD COLUMN output_tps REAL CHECK (output_tps > 0);
ALTER TABLE attempts ADD COLUMN output_tokens INTEGER CHECK (output_tokens >= 0);
CREATE INDEX attempts_timed_by_group ON attempts(group_id, created_at) WHERE ttft_ms IS NOT NULL;
