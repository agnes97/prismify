-- AlterTable
ALTER TABLE "CinemaEntry" ADD COLUMN     "episodeAt" DATE;

-- AlterTable
ALTER TABLE "CinemaWatch" ADD COLUMN     "toEpisode" INTEGER;

-- the series being watched last had an episode marked about when they last changed
UPDATE "CinemaEntry" SET "episodeAt" = "updatedAt"::date WHERE "state" = 'WATCHING' AND "episode" > 0;
