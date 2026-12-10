-- D77: MediaMTX global settings set in zc8 for one ZCTV agent (allowlisted keys, src/media/mediamtx-settings.ts),
-- applied by the agent through MediaMTX's control API. null = mediamtx.yml as it is.
ALTER TABLE "tv"."agents" ADD COLUMN IF NOT EXISTS "mediamtx" jsonb;
