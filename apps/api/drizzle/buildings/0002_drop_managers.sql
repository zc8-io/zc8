-- D43: Smart Buildings manager teams are now the teams' grants on the app (projects.team_apps role +
-- scope); drizzle/projects/0008 copies any rows here into them. Run projects migrations first.
DROP TABLE "buildings"."managers" CASCADE;
