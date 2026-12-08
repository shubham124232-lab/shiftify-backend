-- AlterTable: additive privacy flag, default off.
ALTER TABLE "User" ADD COLUMN "hideProfileFromPosters" BOOLEAN NOT NULL DEFAULT false;
