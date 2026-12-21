-- Basin Pipeline SQL (immutable per version; bump suffix when evolving schema)
-- Connects structured stream `subhub_webhooks_stream_v1` -> Iceberg sink `subhub_webhooks_iceberg_v1`
INSERT INTO subhub_webhooks_iceberg_v1
SELECT *
FROM subhub_webhooks_stream_v1;
