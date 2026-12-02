-- CreateTable
CREATE TABLE "CinemaDroppedTitle" (
    "profileId" TEXT NOT NULL,
    "titleId" TEXT NOT NULL,
    "kind" "CinemaKind" NOT NULL,
    "title" TEXT NOT NULL,
    "droppedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CinemaDroppedTitle_pkey" PRIMARY KEY ("profileId","titleId")
);

-- AddForeignKey
ALTER TABLE "CinemaDroppedTitle" ADD CONSTRAINT "CinemaDroppedTitle_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
