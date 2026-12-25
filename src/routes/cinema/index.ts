import { randomUUID } from 'node:crypto'
import {
  CinemaKind,
  CinemaRecommendationKind,
  CinemaState,
  Prisma,
} from '@prisma/client'
import { FastifyPluginAsync } from 'fastify'
import { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'

import { parseRead } from '../library/library.helper.js'

import {
  endsSeason,
  entrySelect,
  fetchTitle,
  finishedSeasons,
  isAhead,
  linkedIds,
  nextEpisode,
  parseTitleId,
  pastCounts,
  scanRecommendations,
  searchTitles,
  titleSelect,
  TmdbError,
  toEntry,
  toTitle,
  wholeWatches,
  yearPart,
} from './cinema.helper.js'
import {
  droppedTitleSchema,
  entryEditSchema,
  entrySchema,
  linkSchema,
  nextSchema,
  preferenceSchema,
  searchSchema,
  VIEWS,
  watchEditSchema,
  watchSchema,
} from './cinema.validation.js'

const profileSelect = {
  id: true,
  name: true,
  avatar: true,
} satisfies Prisma.ProfileSelect

const linkSelect = {
  id: true,
  fromId: true,
  acceptedAt: true,
  createdAt: true,
  From: { select: profileSelect },
  To: { select: profileSelect },
} satisfies Prisma.CinemaLinkSelect

type LinkRecord = Prisma.CinemaLinkGetPayload<{ select: typeof linkSelect }>

/** A link as one of its two people sees it: who is on the other end, and whether they sent it. */
function toLink({ fromId, From, To, ...link }: LinkRecord, profileId: string) {
  const sent = fromId === profileId
  return { ...link, sent, person: sent ? To : From }
}

/**
 * The day a title was watched, stored as a year and maybe a day, or null for
 * a day that doesn't exist or is in the future; today when left out.
 */
function watchedOn(watched: string | undefined) {
  const parsed = parseRead(watched ?? new Date().toISOString().slice(0, 10))
  return (
    parsed && { watchedYear: parsed.readYear, watchedDate: parsed.readDate }
  )
}

/** Whether a watch was on the same day as `day`, a watch's stored fields. */
const sameDay = (date: Date | null, day: { watchedDate: Date | null }) =>
  !!date && !!day.watchedDate && date.getTime() === day.watchedDate.getTime()

const badWatched = {
  message: 'The day you watched it must be a real day, not in the future',
}

// how long after a look for recommendations another one can be asked for
const RECHECK_AFTER = 10 * 60 * 1000

const cinema: FastifyPluginAsync = async (fastify, _opts): Promise<void> => {
  const tmdbToken = fastify.config.TMDB_TOKEN || undefined
  const noTmdb = { message: 'Titles can’t be looked up right now' }

  // visitors can search too
  fastify.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions.url.endsWith('/search')) return
    return fastify.authenticate(request, reply)
  })

  const targetSelect = {
    id: true,
    viewerId: true,
    state: true,
    season: true,
    episode: true,
    episodeAt: true,
    updatedAt: true,
    Watches: { select: { season: true, toEpisode: true, watchedDate: true } },
  } satisfies Prisma.CinemaEntrySelect

  /**
   * The entries a change to entry `id` applies to: that one, which must be
   * mine, or with `together` every entry of its together-group, which must
   * include mine. Returns the status and message to refuse with otherwise.
   */
  async function targetsOf(id: string, profileId: string, together: boolean) {
    const entry = await fastify.prisma.cinemaEntry.findUnique({
      select: {
        id: true,
        viewerId: true,
        togetherId: true,
        state: true,
        season: true,
        episode: true,
        episodeAt: true,
        updatedAt: true,
        Title: {
          select: {
            kind: true,
            genres: true,
            seasons: true,
            episodeCounts: true,
            collection: true,
          },
        },
        Watches: {
          select: { season: true, toEpisode: true, watchedDate: true },
        },
      },
      where: { id },
    })
    if (!entry) {
      return { status: 404, message: 'Entry not found' } as const
    }
    if (!together) {
      return entry.viewerId === profileId
        ? { entry, targets: [entry] }
        : ({
            status: 403,
            message: 'Only the viewer can change this entry',
          } as const)
    }
    if (!entry.togetherId) {
      return {
        status: 400,
        message: 'Nobody is watching this together with you',
      } as const
    }

    const group = await fastify.prisma.cinemaEntry.findMany({
      select: targetSelect,
      where: { togetherId: entry.togetherId },
    })
    return group.some((member) => member.viewerId === profileId)
      ? { entry, targets: group }
      : ({
          status: 403,
          message: 'Only the people watching it together can change it',
        } as const)
  }

  fastify.withTypeProvider<ZodTypeProvider>().get(
    '/search',
    {
      schema: {
        querystring: searchSchema,
      },
    },
    async function (request, reply) {
      // visitors can search too, and only see whose shelf a title is on when logged in
      if (!tmdbToken) return reply.status(503).send(noTmdb)

      let results
      try {
        results = await searchTitles(tmdbToken, request.query.q)
      } catch (error) {
        if (error instanceof TmdbError) {
          return reply.status(error.status).send({ message: error.message })
        }
        throw error
      }

      let profileId: string | null = null
      try {
        await request.jwtVerify()
        profileId = request.user.id
      } catch {
        return results
      }

      const viewers = [
        profileId,
        ...(await linkedIds(fastify.prisma, profileId)),
      ]
      const entries = await fastify.prisma.cinemaEntry.findMany({
        select: {
          titleId: true,
          state: true,
          Viewer: { select: profileSelect },
          // the latest watch, of a whole season or film
          Watches: {
            select: { watchedYear: true },
            where: { toEpisode: null },
            orderBy: { watchedYear: 'desc' },
            take: 1,
          },
        },
        where: {
          titleId: { in: results.map((result) => result.id) },
          viewerId: { in: viewers },
        },
      })

      return results.map((result) => ({
        ...result,
        on: entries
          .filter((entry) => entry.titleId === result.id)
          .map(({ Viewer, state, Watches }) => ({
            viewer: Viewer,
            state,
            watchedYear: Watches[0]?.watchedYear ?? null,
          })),
      }))
    },
  )

  fastify.get('/entries', async function (request, _reply) {
    // mine and those of everyone linked with me
    const viewers = [
      request.user.id,
      ...(await linkedIds(fastify.prisma, request.user.id)),
    ]
    const entries = await fastify.prisma.cinemaEntry.findMany({
      select: entrySelect,
      where: { viewerId: { in: viewers } },
      orderBy: { createdAt: 'desc' },
    })

    return entries.map(toEntry)
  })

  fastify.withTypeProvider<ZodTypeProvider>().post(
    '/entries',
    {
      schema: {
        body: entrySchema,
      },
    },
    async function (request, reply) {
      const me = request.user.id
      const { id, state, season, episode, watched, seasons, watchUrl } =
        request.body
      const viewers = [...new Set(request.body.viewers ?? [me])]

      const linked = await linkedIds(fastify.prisma, me)
      if (viewers.some((viewer) => viewer !== me && !linked.includes(viewer))) {
        return reply.status(403).send({
          message: 'Titles can only go on your own shelf or a linked one',
        })
      }

      const isSeries = parseTitleId(id)?.kind === CinemaKind.TV
      if (!isSeries && (season !== undefined || episode !== undefined)) {
        return reply.status(400).send({ message: 'Only series have episodes' })
      }
      if (!isSeries && seasons) {
        return reply.status(400).send({ message: 'Only series have seasons' })
      }
      if (seasons && state !== CinemaState.WATCHED) {
        return reply
          .status(400)
          .send({ message: 'Only a watched series has seasons watched' })
      }
      if ((season === undefined) !== (episode === undefined)) {
        return reply.status(400).send({
          message: 'Progress needs both the season and the episode',
        })
      }

      const when = watchedOn(watched)
      if (!when) return reply.status(400).send(badWatched)

      const stored = await fastify.prisma.cinemaTitle.findUnique({
        select: { id: true, seasons: true, episodeCounts: true },
        where: { id },
      })

      // fetched outside the transaction, and only for a title not on any shelf yet
      let title: Awaited<ReturnType<typeof fetchTitle>> | null = null
      if (!stored) {
        if (!tmdbToken) return reply.status(503).send(noTmdb)
        try {
          title = await fetchTitle(tmdbToken, id)
        } catch (error) {
          if (error instanceof TmdbError) {
            return reply.status(error.status).send({ message: error.message })
          }
          throw error
        }
      }

      // a series being watched starts before its first episode
      const progress =
        isSeries && state === CinemaState.WATCHING
          ? { season: season ?? 1, episode: episode ?? 0 }
          : isSeries && state === CinemaState.WATCHED
            ? { season: season ?? null, episode: episode ?? null }
            : { season: null, episode: null }
      const togetherId = viewers.length > 1 ? randomUUID() : null
      // the day its last episode was marked, for a season that runs into another year
      const today = watchedOn(undefined)
      const marked =
        isSeries && progress.episode && today
          ? { episodeAt: today.watchedDate }
          : {}

      // a watched title is watched again, a series one watch a season
      const info = stored ?? {
        seasons: title?.seasons ?? null,
        episodeCounts: Array.isArray(title?.episodeCounts)
          ? title.episodeCounts
          : [],
      }
      const past =
        season !== undefined &&
        pastCounts({ season, episode: episode ?? 0 }, info.episodeCounts)
      if (past) return reply.status(400).send({ message: past })

      const watches =
        state !== CinemaState.WATCHED
          ? []
          : (isSeries
              ? seasons ?? finishedSeasons(progress, info)
              : [null]
            ).map((watchedSeason) => ({ season: watchedSeason, ...when }))

      const entries = await fastify.prisma.$transaction(async (transaction) => {
        if (title) {
          await transaction.cinemaTitle.upsert({
            where: { id },
            create: title,
            update: {},
          })
        }

        // a title already on someone's shelf moves to where it was added now
        return Promise.all(
          viewers.map((viewerId) =>
            transaction.cinemaEntry.upsert({
              select: entrySelect,
              where: { viewerId_titleId: { viewerId, titleId: id } },
              create: {
                titleId: id,
                viewerId,
                addedById: me,
                state,
                ...progress,
                ...marked,
                togetherId,
                watchUrl: watchUrl ?? null,
                Watches: { create: watches },
              },
              update: {
                state,
                ...progress,
                ...marked,
                ...(togetherId && { togetherId }),
                ...(watchUrl && { watchUrl }),
                Watches: { create: watches },
              },
            }),
          ),
        )
      })

      return reply.status(201).send(entries.map(toEntry))
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().patch(
    '/entries/:id',
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: entryEditSchema,
      },
    },
    async function (request, reply) {
      const {
        state,
        season,
        episode,
        watched,
        mainGenre,
        beloved,
        dropped,
        watchUrl,
        together,
        franchise,
      } = request.body

      if ((beloved !== undefined || dropped !== undefined) && together) {
        return reply
          .status(400)
          .send({ message: 'Only you can tag your entry beloved or dropped' })
      }
      if (watchUrl !== undefined && together) {
        return reply
          .status(400)
          .send({ message: 'Only you can set where you watch it' })
      }
      const onlyTags = [state, season, watched, mainGenre].every(
        (value) => value === undefined,
      )
      if (
        franchise &&
        (dropped === undefined ||
          beloved !== undefined ||
          watchUrl !== undefined ||
          !onlyTags)
      ) {
        return reply
          .status(400)
          .send({ message: 'Only dropping goes for the whole franchise' })
      }

      const found = await targetsOf(
        request.params.id,
        request.user.id,
        together ?? false,
      )
      if (!found.targets) {
        return reply.status(found.status).send({ message: found.message })
      }
      const { entry } = found
      const isSeries = entry.Title.kind === CinemaKind.TV

      if (franchise && !entry.Title.collection) {
        return reply.status(400).send({ message: 'It isn’t in a franchise' })
      }
      const targets = franchise
        ? await fastify.prisma.cinemaEntry.findMany({
            select: targetSelect,
            where: {
              viewerId: request.user.id,
              Title: { collection: entry.Title.collection },
            },
          })
        : found.targets

      if (mainGenre && !entry.Title.genres.includes(mainGenre)) {
        return reply
          .status(400)
          .send({ message: 'The main genre must be one of the title’s' })
      }
      if (!isSeries && season !== undefined) {
        return reply.status(400).send({ message: 'Only series have episodes' })
      }
      const past =
        season !== undefined &&
        pastCounts({ season, episode: episode ?? 0 }, entry.Title.episodeCounts)
      if (past) return reply.status(400).send({ message: past })

      if (watched !== undefined && state !== CinemaState.WATCHED) {
        return reply.status(400).send({
          message: 'Only a move to Watched has a day it was watched',
        })
      }
      const when = state === CinemaState.WATCHED ? watchedOn(watched) : null
      if (state === CinemaState.WATCHED && !when) {
        return reply.status(400).send(badWatched)
      }
      const today = watchedOn(undefined)
      // moved, dropped or its progress changed, the part of a season watched
      // in a year before is kept first, in that year
      const keepsPart =
        isSeries &&
        [state, season, dropped].some((value) => value !== undefined)

      const entries = await fastify.prisma.$transaction((transaction) =>
        Promise.all(
          targets.map((target) => {
            // a series moved to Watching starts before its first episode, or goes
            // on from where it got, which a move to Upcoming or Watched keeps
            const progress =
              season !== undefined
                ? { season, episode: episode ?? 0 }
                : isSeries && state === CinemaState.WATCHING
                  ? { season: target.season ?? 1, episode: target.episode ?? 0 }
                  : {}

            // moved to Watched, a movie is watched once more and a series gets a
            // watch for each season up to where it got that has none yet, a
            // dropped one only for the seasons it finished
            const whole = wholeWatches(target.Watches)
            const watchedSeasons = !when
              ? []
              : isSeries
                ? whole.some((watch) => watch.season === null)
                  ? []
                  : finishedSeasons(
                      {
                        season:
                          progress.season === undefined
                            ? target.season
                            : progress.season,
                        episode:
                          progress.episode === undefined
                            ? target.episode
                            : progress.episode,
                      },
                      entry.Title,
                      dropped === true,
                    ).filter(
                      (number) =>
                        !whole.some((watch) => watch.season === number),
                    )
                : target.state === CinemaState.WATCHED
                  ? []
                  : [null]
            const part =
              keepsPart && today
                ? yearPart(target, entry.Title.episodeCounts, today)
                : null
            const created = [
              ...(part ? [part] : []),
              ...(when
                ? watchedSeasons.map((watchedSeason) => ({
                    season: watchedSeason,
                    ...when,
                  }))
                : []),
            ]

            return transaction.cinemaEntry.update({
              select: entrySelect,
              where: { id: target.id },
              data: {
                ...(state !== undefined && { state }),
                ...progress,
                ...(season !== undefined &&
                  today && { episodeAt: today.watchedDate }),
                ...(mainGenre !== undefined && { mainGenre }),
                ...(beloved !== undefined && {
                  belovedAt: beloved ? new Date() : null,
                }),
                ...(dropped !== undefined && {
                  droppedAt: dropped ? new Date() : null,
                }),
                ...(watchUrl !== undefined && { watchUrl }),
                // tagging it alone keeps its place on the shelves, which sort
                // by when an entry last changed
                ...(onlyTags && { updatedAt: target.updatedAt }),
                ...(created.length && { Watches: { create: created } }),
              },
            })
          }),
        ),
      )

      return entries.map(toEntry)
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().post(
    '/entries/:id/next',
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: nextSchema,
      },
    },
    async function (request, reply) {
      const entry = await fastify.prisma.cinemaEntry.findUnique({
        select: { togetherId: true },
        where: { id: request.params.id },
      })
      // a together entry moves everyone watching it unless told otherwise
      const together = request.body?.together ?? !!entry?.togetherId

      const found = await targetsOf(
        request.params.id,
        request.user.id,
        together,
      )
      if (!found.targets) {
        return reply.status(found.status).send({ message: found.message })
      }
      const { Title, ...watching } = found.entry
      if (Title.kind !== CinemaKind.TV) {
        return reply.status(400).send({ message: 'Only series have episodes' })
      }

      const next = nextEpisode(
        watching.season ?? 1,
        watching.episode ?? 0,
        Title.episodeCounts,
      )
      if (!next) {
        return reply.status(400).send({
          message: 'That was the last episode out, move it to Watched',
        })
      }

      // the last episode known finishes the series, which goes on Watched
      const last = !nextEpisode(next.season, next.episode, Title.episodeCounts)
      const today = watchedOn(undefined)
      const entries = await fastify.prisma.$transaction((transaction) =>
        Promise.all(
          found.targets.map((target) => {
            // someone who watched further alone stays where they are
            const theirs = {
              season: target.season ?? 1,
              episode: target.episode ?? 0,
            }
            const stays = isAhead(theirs, next)
            // the last episode of a season watches the season, once a day
            const finishes =
              !stays &&
              today &&
              endsSeason(next, Title.episodeCounts) &&
              !wholeWatches(target.Watches).some(
                (watch) =>
                  watch.season === next.season &&
                  sameDay(watch.watchedDate, today),
              )
            // the part of the season watched in a year before is kept first, in that year
            const part =
              !stays && today
                ? yearPart(target, Title.episodeCounts, today)
                : null
            const created = [
              ...(part ? [part] : []),
              ...(finishes ? [{ season: next.season, ...today }] : []),
            ]
            return transaction.cinemaEntry.update({
              select: entrySelect,
              where: { id: target.id },
              data: {
                ...(stays ? theirs : next),
                ...(!stays && today && { episodeAt: today.watchedDate }),
                ...(!stays && last
                  ? { state: CinemaState.WATCHED }
                  : target.state === CinemaState.UPCOMING && {
                      state: CinemaState.WATCHING,
                    }),
                ...(created.length && { Watches: { create: created } }),
              },
            })
          }),
        ),
      )

      return entries.map(toEntry)
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().post(
    '/entries/:id/watches',
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: watchSchema,
      },
    },
    async function (request, reply) {
      const { season, watched, together } = request.body

      const found = await targetsOf(
        request.params.id,
        request.user.id,
        together ?? false,
      )
      if (!found.targets) {
        return reply.status(found.status).send({ message: found.message })
      }
      if (found.entry.Title.kind !== CinemaKind.TV && season !== undefined) {
        return reply.status(400).send({ message: 'Only series have seasons' })
      }

      const when = watchedOn(watched)
      if (!when) return reply.status(400).send(badWatched)

      const entries = await fastify.prisma.$transaction((transaction) =>
        Promise.all(
          found.targets.map((target) =>
            transaction.cinemaEntry.update({
              select: entrySelect,
              where: { id: target.id },
              data: {
                Watches: { create: { season: season ?? null, ...when } },
              },
            }),
          ),
        ),
      )

      return reply.status(201).send(entries.map(toEntry))
    },
  )

  /** My watch `id` and its entry, or the status and message to refuse with. */
  async function myWatch(id: string, profileId: string) {
    const watch = await fastify.prisma.cinemaWatch.findUnique({
      select: { entryId: true, Entry: { select: { viewerId: true } } },
      where: { id },
    })
    if (!watch) return { status: 404, message: 'Watch not found' } as const
    return watch.Entry.viewerId === profileId
      ? { entryId: watch.entryId }
      : ({
          status: 403,
          message: 'Only the viewer can change this watch',
        } as const)
  }

  fastify.withTypeProvider<ZodTypeProvider>().patch(
    '/watches/:id',
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: watchEditSchema,
      },
    },
    async function (request, reply) {
      const found = await myWatch(request.params.id, request.user.id)
      if (!('entryId' in found)) {
        return reply.status(found.status).send({ message: found.message })
      }
      const when = watchedOn(request.body.watched)
      if (!when) return reply.status(400).send(badWatched)

      await fastify.prisma.cinemaWatch.update({
        where: { id: request.params.id },
        data: when,
      })
      const entry = await fastify.prisma.cinemaEntry.findUniqueOrThrow({
        select: entrySelect,
        where: { id: found.entryId },
      })

      return [toEntry(entry)]
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().delete(
    '/watches/:id',
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
      },
    },
    async function (request, reply) {
      const found = await myWatch(request.params.id, request.user.id)
      if (!('entryId' in found)) {
        return reply.status(found.status).send({ message: found.message })
      }

      await fastify.prisma.cinemaWatch.delete({
        where: { id: request.params.id },
      })
      const entry = await fastify.prisma.cinemaEntry.findUniqueOrThrow({
        select: entrySelect,
        where: { id: found.entryId },
      })

      return [toEntry(entry)]
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().delete(
    '/entries/:id',
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
      },
    },
    async function (request, reply) {
      const entry = await fastify.prisma.cinemaEntry.findUnique({
        select: { viewerId: true, titleId: true, togetherId: true },
        where: { id: request.params.id },
      })

      if (!entry) {
        return reply.status(404).send({ message: 'Entry not found' })
      }
      // only your own entries can be taken off the shelf
      if (entry.viewerId !== request.user.id) {
        return reply
          .status(403)
          .send({ message: 'Only the viewer can remove this title' })
      }

      await fastify.prisma.$transaction(async (transaction) => {
        await transaction.cinemaEntry.delete({
          where: { id: request.params.id },
        })

        // the one left of a pair isn't watching it together anymore
        if (entry.togetherId) {
          const left = await transaction.cinemaEntry.count({
            where: { togetherId: entry.togetherId },
          })
          if (left === 1) {
            await transaction.cinemaEntry.updateMany({
              where: { togetherId: entry.togetherId },
              data: { togetherId: null },
            })
          }
        }

        // the title goes too once nobody has it on a shelf
        await transaction.cinemaTitle.deleteMany({
          where: { id: entry.titleId, Entries: { none: {} } },
        })
      })

      return reply.status(204).send()
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().get(
    '/titles/:id/seasons',
    {
      schema: {
        params: z.object({ id: z.string() }),
      },
    },
    async function (request, reply) {
      // a series picked to add as being watched: how far its progress can go
      const { id } = request.params
      if (parseTitleId(id)?.kind !== CinemaKind.TV) {
        return reply.status(400).send({ message: 'Only series have seasons' })
      }
      const stored = await fastify.prisma.cinemaTitle.findUnique({
        select: { seasons: true, episodeCounts: true },
        where: { id },
      })
      if (stored) return stored
      if (!tmdbToken) return reply.status(503).send(noTmdb)

      let title
      try {
        title = await fetchTitle(tmdbToken, id)
      } catch (error) {
        if (error instanceof TmdbError) {
          return reply.status(error.status).send({ message: error.message })
        }
        throw error
      }
      // kept, so adding it next needn't ask TMDB again
      return fastify.prisma.cinemaTitle.upsert({
        select: { seasons: true, episodeCounts: true },
        where: { id },
        create: title,
        update: {},
      })
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().get(
    '/titles/:id',
    {
      schema: {
        params: z.object({ id: z.string() }),
      },
    },
    async function (request, reply) {
      // a title to open before it's on any shelf, as a recommended film or series
      const { id } = request.params
      if (!parseTitleId(id)) {
        return reply.status(400).send({ message: 'Not a title id' })
      }
      const stored = await fastify.prisma.cinemaTitle.findUnique({
        select: titleSelect,
        where: { id },
      })
      if (stored) return toTitle(stored)
      if (!tmdbToken) return reply.status(503).send(noTmdb)

      let title
      try {
        title = await fetchTitle(tmdbToken, id)
      } catch (error) {
        if (error instanceof TmdbError) {
          return reply.status(error.status).send({ message: error.message })
        }
        throw error
      }
      // kept, so adding it next needn't ask TMDB again
      return toTitle(
        await fastify.prisma.cinemaTitle.upsert({
          select: titleSelect,
          where: { id },
          create: title,
          update: {},
        }),
      )
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().get(
    '/titles/:id/refresh',
    {
      schema: {
        params: z.object({ id: z.string() }),
      },
    },
    async function (request, reply) {
      // for a fresh trailer, status and seasons; only titles on shelves I can see
      const viewers = [
        request.user.id,
        ...(await linkedIds(fastify.prisma, request.user.id)),
      ]
      const title = await fastify.prisma.cinemaTitle.findFirst({
        select: { id: true, tvmazeId: true },
        where: {
          id: request.params.id,
          Entries: { some: { viewerId: { in: viewers } } },
        },
      })
      if (!title) {
        return reply.status(404).send({ message: 'Title not found' })
      }
      if (!tmdbToken) return reply.status(503).send(noTmdb)

      let fresh
      try {
        fresh = await fetchTitle(tmdbToken, title.id, title)
      } catch (error) {
        if (error instanceof TmdbError) {
          return reply.status(error.status).send({ message: error.message })
        }
        throw error
      }

      const { id: _id, ...data } = fresh
      return toTitle(
        await fastify.prisma.cinemaTitle.update({
          select: titleSelect,
          where: { id: title.id },
          data,
        }),
      )
    },
  )

  /**
   * My recommendations still to act on, and when they were last looked for:
   * a next season while the series stays on Watched, a film or new series
   * while it isn't on my shelves, none once dropped; with the titles of
   * universes I dropped without having them on my shelves.
   */
  async function recommendationsOf(profileId: string) {
    const [preference, dropped, found] = await Promise.all([
      fastify.prisma.cinemaPreference.findUnique({
        select: { checkedAt: true },
        where: { profileId },
      }),
      fastify.prisma.cinemaDroppedTitle.findMany({
        select: { titleId: true, kind: true, title: true, droppedAt: true },
        where: { profileId },
        orderBy: { title: 'asc' },
      }),
      fastify.prisma.cinemaRecommendation.findMany({
        select: {
          id: true,
          kind: true,
          entryId: true,
          titleId: true,
          title: true,
          year: true,
          posterUrl: true,
          season: true,
          released: true,
          airs: true,
          foundAt: true,
          Entry: {
            select: {
              state: true,
              Title: { select: { seasonAirDates: true } },
            },
          },
        },
        where: { profileId, Entry: { droppedAt: null } },
        orderBy: { title: 'asc' },
      }),
    ])
    const shelved = new Set(
      (
        await fastify.prisma.cinemaEntry.findMany({
          select: { titleId: true },
          where: {
            viewerId: profileId,
            titleId: { in: found.map((item) => item.titleId) },
          },
        })
      ).map((entry) => entry.titleId),
    )

    const droppedIds = new Set(dropped.map((title) => title.titleId))

    return {
      checkedAt: preference?.checkedAt ?? null,
      dropped,
      recommendations: found
        .filter(({ kind, titleId, Entry }) =>
          kind === CinemaRecommendationKind.NEXT_SEASON
            ? Entry.state === CinemaState.WATCHED
            : !shelved.has(titleId) && !droppedIds.has(titleId),
        )
        // the day the next season first airs or the film comes out, as far as TMDB has one,
        // else the day, month or year AniList has for a season TMDB doesn't list yet
        .map(({ Entry, released, airs, ...item }) => ({
          ...item,
          released:
            (item.kind === CinemaRecommendationKind.NEXT_SEASON && item.season
              ? Entry.Title.seasonAirDates[item.season - 1]
              : released
            )
              ?.toISOString()
              .slice(0, 10) ??
            airs ??
            null,
        })),
    }
  }

  fastify.get('/recommendations', async function (request, _reply) {
    return recommendationsOf(request.user.id)
  })

  fastify.post('/recommendations/scan', async function (request, reply) {
    if (!tmdbToken) return reply.status(503).send(noTmdb)

    // asked again soon after, it answers with what the last look found
    const preference = await fastify.prisma.cinemaPreference.findUnique({
      select: { checkedAt: true },
      where: { profileId: request.user.id },
    })
    const checkedAt = preference?.checkedAt?.getTime() ?? 0
    if (Date.now() - checkedAt > RECHECK_AFTER) {
      await scanRecommendations(fastify.prisma, tmdbToken, [request.user.id])
    }

    return recommendationsOf(request.user.id)
  })

  // a title of a universe recommended, which isn't on my shelves to drop: kept
  // apart, so that the sweep can go on finding it without showing it
  fastify
    .withTypeProvider<ZodTypeProvider>()
    .put(
      '/recommendations/dropped/:titleId',
      { schema: { params: droppedTitleSchema } },
      async function (request, reply) {
        const profileId = request.user.id
        const { titleId } = request.params
        const found = await fastify.prisma.cinemaRecommendation.findFirst({
          select: { title: true },
          where: {
            profileId,
            titleId,
            kind: CinemaRecommendationKind.NEW_IN_UNIVERSE,
          },
        })
        if (!found) {
          return reply
            .status(404)
            .send({ message: 'It isn’t recommended to you' })
        }

        const kind = titleId.startsWith('tv:')
          ? CinemaKind.TV
          : CinemaKind.MOVIE
        await fastify.prisma.cinemaDroppedTitle.upsert({
          where: { profileId_titleId: { profileId, titleId } },
          create: { profileId, titleId, kind, title: found.title },
          update: {},
        })

        return recommendationsOf(profileId)
      },
    )

  fastify
    .withTypeProvider<ZodTypeProvider>()
    .delete(
      '/recommendations/dropped/:titleId',
      { schema: { params: droppedTitleSchema } },
      async function (request, _reply) {
        await fastify.prisma.cinemaDroppedTitle.deleteMany({
          where: {
            profileId: request.user.id,
            titleId: request.params.titleId,
          },
        })

        return recommendationsOf(request.user.id)
      },
    )

  fastify.get('/links', async function (request, _reply) {
    const links = await fastify.prisma.cinemaLink.findMany({
      select: linkSelect,
      where: { OR: [{ fromId: request.user.id }, { toId: request.user.id }] },
      orderBy: { createdAt: 'asc' },
    })

    return links.map((link) => toLink(link, request.user.id))
  })

  fastify.withTypeProvider<ZodTypeProvider>().post(
    '/links',
    {
      schema: {
        body: linkSchema,
      },
    },
    async function (request, reply) {
      const me = request.user.id
      const user = await fastify.prisma.user.findFirst({
        select: { profile: { select: { id: true } } },
        where: { email: { equals: request.body.email, mode: 'insensitive' } },
      })
      const them = user?.profile?.id

      if (!them) {
        return reply
          .status(404)
          .send({ message: 'Nobody has an account with that email' })
      }
      if (them === me) {
        return reply
          .status(400)
          .send({ message: 'Your shelf is already your own' })
      }

      const existing = await fastify.prisma.cinemaLink.findFirst({
        select: { id: true, fromId: true, acceptedAt: true },
        where: {
          OR: [
            { fromId: me, toId: them },
            { fromId: them, toId: me },
          ],
        },
      })
      if (existing?.acceptedAt) {
        return reply
          .status(409)
          .send({ message: 'Your shelves are already linked' })
      }
      if (existing?.fromId === me) {
        return reply
          .status(409)
          .send({ message: 'You’ve already invited them' })
      }

      // inviting someone who invited you accepts theirs
      const link = existing
        ? await fastify.prisma.cinemaLink.update({
            select: linkSelect,
            where: { id: existing.id },
            data: { acceptedAt: new Date() },
          })
        : await fastify.prisma.cinemaLink.create({
            select: linkSelect,
            data: { fromId: me, toId: them },
          })

      return reply.status(existing ? 200 : 201).send(toLink(link, me))
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().post(
    '/links/:id/accept',
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
      },
    },
    async function (request, reply) {
      const link = await fastify.prisma.cinemaLink.findUnique({
        select: { toId: true, acceptedAt: true },
        where: { id: request.params.id },
      })

      if (!link) {
        return reply.status(404).send({ message: 'Invitation not found' })
      }
      if (link.toId !== request.user.id) {
        return reply
          .status(403)
          .send({ message: 'Only the one invited can accept' })
      }

      const accepted = await fastify.prisma.cinemaLink.update({
        select: linkSelect,
        where: { id: request.params.id },
        data: { acceptedAt: link.acceptedAt ?? new Date() },
      })

      return toLink(accepted, request.user.id)
    },
  )

  fastify.withTypeProvider<ZodTypeProvider>().delete(
    '/links/:id',
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
      },
    },
    async function (request, reply) {
      // either of the two can unlink, or take back or turn down an invitation
      const link = await fastify.prisma.cinemaLink.findUnique({
        select: { fromId: true, toId: true },
        where: { id: request.params.id },
      })

      if (!link) {
        return reply.status(404).send({ message: 'Link not found' })
      }
      if (link.fromId !== request.user.id && link.toId !== request.user.id) {
        return reply
          .status(403)
          .send({ message: 'Only the two linked can unlink' })
      }

      await fastify.prisma.cinemaLink.delete({
        where: { id: request.params.id },
      })

      return reply.status(204).send()
    },
  )

  fastify.get('/preference', async function (request, _reply) {
    const preference = await fastify.prisma.cinemaPreference.findUnique({
      select: { view: true },
      where: { profileId: request.user.id },
    })
    const view = preference?.view ?? 'everyone'

    // someone unlinked since leaves everyone in view
    const isPerson = !(VIEWS as readonly string[]).includes(view)
    if (
      isPerson &&
      !(await linkedIds(fastify.prisma, request.user.id)).includes(view)
    ) {
      return { view: 'everyone' }
    }

    return { view }
  })

  fastify.withTypeProvider<ZodTypeProvider>().put(
    '/preference',
    {
      schema: {
        body: preferenceSchema,
      },
    },
    async function (request, reply) {
      const { view } = request.body

      const isPerson = !(VIEWS as readonly string[]).includes(view)
      if (
        isPerson &&
        !(await linkedIds(fastify.prisma, request.user.id)).includes(view)
      ) {
        return reply
          .status(400)
          .send({ message: 'Only a linked person’s shelf can be shown' })
      }

      return fastify.prisma.cinemaPreference.upsert({
        select: { view: true },
        where: { profileId: request.user.id },
        create: { profileId: request.user.id, view },
        update: { view },
      })
    },
  )
}

export default cinema
