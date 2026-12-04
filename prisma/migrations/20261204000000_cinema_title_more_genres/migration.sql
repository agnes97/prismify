-- AlterTable
ALTER TABLE "CinemaTitle" ADD COLUMN     "moreGenres" TEXT[] DEFAULT ARRAY[]::TEXT[];
