// Fetches every series and anime film again for the genres AniList or TVmaze
// give it, kept as moreGenres, once that column was added. Only titles still
// without any are fetched, so it's safe to run again for those that failed.
// Slow on purpose: AniList allows few requests a minute.
//
//   pnpm cinema:more-genres                                             # against .env
//   pnpm tsc && pnpm dotenv -e .env.vercel -- node dist/scripts/cinema-more-genres.js
import { CinemaKind, PrismaClient } from '@prisma/client'

import { fetchTitle } from '../src/routes/cinema/cinema.helper.js'

const token = process.env['TMDB_TOKEN']
if (!token) throw new Error('TMDB_TOKEN is not set')

const prisma = new PrismaClient()

const titles = await prisma.cinemaTitle.findMany({
  select: {
    id: true,
    title: true,
    kind: true,
    genres: true,
    originalLanguage: true,
    tvmazeId: true,
  },
  where: { moreGenres: { isEmpty: true } },
  orderBy: { createdAt: 'asc' },
})

const due = titles.filter(
  ({ kind, genres, originalLanguage }) =>
    kind === CinemaKind.TV ||
    (genres.includes('Animation') && originalLanguage === 'ja'),
)
console.log(`${due.length} of ${titles.length} titles to fetch again`)

// AniList's limit is 90 requests a minute, 30 while it's degraded
const PAUSE = 2500
let missed = 0
for (const known of due) {
  try {
    const { id: _id, ...data } = await fetchTitle(token, known.id, known)
    const { moreGenres } = await prisma.cinemaTitle.update({
      select: { moreGenres: true },
      where: { id: known.id },
      data,
    })
    if (moreGenres.length) {
      console.log(`✓ ${known.title}: ${moreGenres.join(', ')}`)
    } else {
      missed++
      console.log(`· ${known.title}: none found`)
    }
  } catch (error) {
    missed++
    console.error(`✗ ${known.title}`, error)
  }
  await new Promise((resolve) => setTimeout(resolve, PAUSE))
}

console.log(`done, ${missed} without more genres`)
await prisma.$disconnect()
