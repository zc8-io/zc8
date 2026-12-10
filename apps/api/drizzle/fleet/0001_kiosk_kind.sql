-- D83: kiosk players' presence events say "kiosk" (were "display").
UPDATE "fleet"."agent_events" SET "agent_kind" = 'kiosk' WHERE "agent_kind" = 'display';
