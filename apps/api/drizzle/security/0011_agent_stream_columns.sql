-- D82: the last pre-D75 column names -- a stream belongs to a TV agent, a share is of a stream.
ALTER TABLE "tv"."streams" RENAME COLUMN "gateway_id" TO "agent_id";
--> statement-breakpoint
ALTER TABLE "tv"."stream_shares" RENAME COLUMN "camera_id" TO "stream_id";
