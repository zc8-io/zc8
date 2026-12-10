-- D78: where SRT senders and readers reach this ZCTV agent's MediaMTX (srt://host:8890); null = no SRT.
ALTER TABLE "tv"."agents" ADD COLUMN IF NOT EXISTS "srt_url" text;
