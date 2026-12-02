import { CinemaState } from '@prisma/client'
import { z } from 'zod'

const titleId = z.string().regex(/^(movie|tv):\d+$/)
// the day it was watched, or only the year when the day is forgotten
const watched = z.string().regex(/^\d{4}(-\d{2}-\d{2})?$/)
const season = z.number().int().min(1)
// 0 before the season's first
const episode = z.number().int().min(0)
// where it is watched: any http(s) page
const watchUrl = z
  .string()
  .trim()
  .max(2048)
  .url()
  .refine((url) => /^https?:\/\//i.test(url), {
    message: 'The link must start with http:// or https://',
  })

export const searchSchema = z.object({
  q: z.string().trim().min(1),
})

// A title picked from the search, onto the shelves of the people watching it
export const entrySchema = z.object({
  id: titleId,
  state: z.nativeEnum(CinemaState),
  // the last episode watched, for a series being watched
  season: season.optional(),
  episode: episode.optional(),
  // for a watched title; today when left out
  watched: watched.optional(),
  // the seasons of a watched series that were watched then; every one when left out
  seasons: z.array(season).min(1).optional(),
  // me or people linked with me; two or more watch it together
  viewers: z.array(z.string().uuid()).min(1).optional(),
  // where it is watched, on every new entry
  watchUrl: watchUrl.optional(),
})

export const entryEditSchema = z
  .object({
    state: z.nativeEnum(CinemaState).optional(),
    season: season.optional(),
    episode: episode.optional(),
    // the day a move to Watched was watched on; today when left out
    watched: watched.optional(),
    // one of the title's genres to style it by, or null for TMDB's first
    mainGenre: z.string().nullable().optional(),
    // tagged beloved by its viewer, or not; only ever my own entry
    beloved: z.boolean().optional(),
    // tagged dropped by its viewer, or not: no more recommendations for it
    dropped: z.boolean().optional(),
    // where its viewer watches it, or null to forget it; only ever my own entry
    watchUrl: watchUrl.nullable().optional(),
    // the whole together-group's entries, not only mine
    together: z.boolean().optional(),
    // dropped with all my films of its franchise
    franchise: z.boolean().optional(),
  })
  .refine(
    ({ together: _together, franchise: _franchise, ...edit }) =>
      Object.values(edit).some((value) => value !== undefined),
    { message: 'Nothing to change' },
  )
  .refine(
    (edit) => (edit.season === undefined) === (edit.episode === undefined),
    {
      message: 'Progress needs both the season and the episode',
    },
  )

export const nextSchema = z
  .object({
    // the whole together-group, which is the default for a together entry
    together: z.boolean().optional(),
  })
  .nullish()

// another watch of a title, or of one season of a series
export const watchSchema = z.object({
  season: season.optional(),
  // today when left out
  watched: watched.optional(),
  // on the whole together-group's entries, not only mine
  together: z.boolean().optional(),
})

export const watchEditSchema = z.object({
  watched,
})

export const linkSchema = z.object({
  email: z.string().email(),
})

// a title of a universe recommended, not to be recommended again
export const droppedTitleSchema = z.object({
  titleId,
})

export const VIEWS = ['everyone', 'me', 'both', 'together'] as const

export const preferenceSchema = z.object({
  // a linked person's id shows their shelf alone
  view: z.union([z.enum(VIEWS), z.string().uuid()]),
})
