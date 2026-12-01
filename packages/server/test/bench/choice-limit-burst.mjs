#!/usr/bin/env node

/**
 * Burst benchmark for per-option response limits (PR #359).
 *
 * For each form size (existing submissions), it creates a fresh form with a limited option,
 * seeds the submissions straight into MongoDB, then sends K submissions at the same time to the
 * limited option and counts how many get through. The limit is high enough that it never fills,
 * so every request goes through the full check.
 *
 * The server under test must already be running against the same MongoDB and Redis, with
 * TRUST_PROXY=1: each respondent sends its own X-Forwarded-For address.
 *
 *   BENCH_BASE_URL   server URL                (default http://127.0.0.1:9157)
 *   BENCH_MONGO_URI  MongoDB used by the server (default mongodb://127.0.0.1:27017/heyform)
 *   BENCH_SIZES      existing submissions      (default 0,10000,100000)
 *   BENCH_BURSTS     simultaneous submissions  (default 20,50,100)
 *   BENCH_RUNS       runs per burst            (default 3)
 *   BENCH_LABEL      name of the variant, copied to the output
 *   BENCH_OUT        JSON file for the results (optional)
 *
 *   node test/bench/choice-limit-burst.mjs
 */
import { randomBytes } from 'crypto'
import { writeFileSync } from 'fs'
import mongoose from 'mongoose'

const BASE = (process.env.BENCH_BASE_URL || 'http://127.0.0.1:9157').replace(/\/+$/, '')
const MONGO_URI = process.env.BENCH_MONGO_URI || 'mongodb://127.0.0.1:27017/heyform'
const list = (value, fallback) => (value || fallback).split(',').map(Number)
const SIZES = list(process.env.BENCH_SIZES, '0,10000,100000')
const BURSTS = list(process.env.BENCH_BURSTS, '20,50,100')
const RUNS = Number(process.env.BENCH_RUNS || 3)
const LABEL = process.env.BENCH_LABEL || 'unnamed'
// Existing submissions that already picked the limited option, as in the PR's benchmark
const ON_LIMITED = 100
const FIELD_ID = 'workshop'
// Collection of SubmissionModel
const SUBMISSIONS = 'submissionmodels'
const CHOICES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']

const rand = n => randomBytes(n).toString('hex').slice(0, n)

class Client {
  constructor() {
    this.deviceId = `dev_${Date.now().toString(36)}_${rand(10)}`
    this.cookies = new Map()
    // One IP per respondent, as behind a reverse proxy (the server runs with TRUST_PROXY=1), so
    // the global per-IP rate limit sees distinct respondents
    this.ip = `10.${[0, 0, 0].map(() => randomBytes(1)[0]).join('.')}`
  }

  async gql(operationName, query, variables) {
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
    const res = await fetch(`${BASE}/graphql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-device-id': this.deviceId,
        'x-anonymous-id': this.deviceId,
        'x-forwarded-for': this.ip,
        ...(cookie ? { cookie } : {})
      },
      body: JSON.stringify({ operationName, query, variables })
    })

    for (const row of res.headers.getSetCookie?.() || []) {
      const [pair] = row.split(';')
      const index = pair.indexOf('=')
      this.cookies.set(pair.slice(0, index), pair.slice(index + 1))
    }

    const text = await res.text()
    let body

    try {
      body = JSON.parse(text)
    } catch {
      // e.g. the rate limiter answers in plain text
      body = { errors: [{ message: `HTTP ${res.status}: ${text.slice(0, 40)}` }] }
    }

    return { status: res.status, body }
  }

  async ok(operationName, query, variables) {
    const { body } = await this.gql(operationName, query, variables)

    if (body.errors?.length) {
      throw new Error(`${operationName}: ${body.errors[0].message}`)
    }

    return body.data[operationName]
  }
}

const GQL = {
  signUp: 'mutation signUp($input: SignUpInput!) { signUp(input: $input) }',
  createTeam: 'mutation createTeam($input: CreateTeamInput!) { createTeam(input: $input) }',
  teams: 'query teams { teams { id projects { id } } }',
  createForm: 'mutation createForm($input: CreateFormInput!) { createForm(input: $input) }',
  formDetail:
    'query formDetail($input: FormDetailInput!) { formDetail(input: $input) { version } }',
  updateFormSchemas:
    'mutation updateFormSchemas($input: UpdateFormSchemasInput!) { updateFormSchemas(input: $input) { version } }',
  publishForm:
    'mutation publishForm($input: UpdateFormSchemasInput!) { publishForm(input: $input) }',
  openForm: 'query openForm($input: OpenFormInput!) { openForm(input: $input) }',
  completeSubmission:
    'mutation completeSubmission($input: CompleteSubmissionInput!) { completeSubmission(input: $input) { clientSecret } }'
}

async function createOwner() {
  const owner = new Client()
  await owner.ok('signUp', GQL.signUp, {
    input: {
      name: `Bench ${rand(6)}`,
      email: `bench.${Date.now().toString(36)}.${rand(6)}@heyform.com`,
      password: `$Bench${rand(8)}A1`
    }
  })
  const teamId = await owner.ok('createTeam', GQL.createTeam, {
    input: { name: `Bench ${rand(6)}`, projectName: 'Bench' }
  })
  const teams = await owner.ok('teams', GQL.teams)
  const projectId = teams.find(team => team.id === teamId).projects[0].id

  return { owner, projectId }
}

async function createForm({ owner, projectId }) {
  const formId = await owner.ok('createForm', GQL.createForm, {
    input: { projectId, name: `Bench ${rand(6)}`, kind: 1, interactiveMode: 1 }
  })
  const detail = await owner.ok('formDetail', GQL.formDetail, { input: { formId } })
  const drafts = [
    {
      id: FIELD_ID,
      kind: 'multiple_choice',
      title: ['Workshop'],
      validations: { required: true },
      properties: {
        choices: CHOICES.map(id => ({
          id,
          label: `Option ${id}`,
          // Never reached: every request does the full check
          ...(id === 'a' ? { limit: 1_000_000 } : {})
        }))
      }
    },
    { id: 'name', kind: 'short_text', title: ['Name'] },
    { id: 'email', kind: 'email', title: ['Email'] },
    { id: 'end', kind: 'thank_you', title: ['Thanks!'] }
  ]
  const updated = await owner.ok('updateFormSchemas', GQL.updateFormSchemas, {
    input: { formId, version: detail.version, drafts }
  })
  await owner.ok('publishForm', GQL.publishForm, {
    input: { formId, version: updated.version, drafts }
  })

  return formId
}

function storedSubmission(formId, index, choiceId) {
  const now = new Date()

  return {
    formId,
    title: 'Bench',
    category: 'inbox',
    status: 1,
    answers: [
      { id: FIELD_ID, kind: 'multiple_choice', title: 'Workshop', value: { value: [choiceId] } },
      { id: 'name', kind: 'short_text', title: 'Name', value: `Respondent ${index}` },
      { id: 'email', kind: 'email', title: 'Email', value: `respondent${index}@example.com` }
    ],
    hiddenFields: [],
    variables: [],
    ip: '127.0.0.1',
    createdAt: now,
    updatedAt: now
  }
}

// Seeds `size` submissions, ON_LIMITED of them on the limited option. Returns the insert time.
async function seed(db, formId, size) {
  const collection = db.collection(SUBMISSIONS)
  const batch = 5000
  const started = performance.now()

  for (let offset = 0; offset < size; offset += batch) {
    const docs = []

    for (let i = offset; i < Math.min(size, offset + batch); i += 1) {
      const choiceId = i < ON_LIMITED ? 'a' : CHOICES[1 + (i % (CHOICES.length - 1))]
      docs.push(storedSubmission(formId, i, choiceId))
    }

    await collection.insertMany(docs, { ordered: false })
  }

  return performance.now() - started
}

// Runs the count the server does, with explain, to see what MongoDB reads
async function explainCount(db, formId) {
  const fieldIds = [FIELD_ID]
  const choiceIds = ['a']
  const tail = [
    { $unwind: '$answers' },
    { $match: { 'answers.id': { $in: fieldIds } } },
    { $unwind: '$answers.value.value' },
    { $match: { 'answers.value.value': { $in: choiceIds } } },
    { $group: { _id: { f: '$answers.id', c: '$answers.value.value' }, count: { $sum: 1 } } }
  ]
  const pipelines = {
    // Before 15331c1: every non-spam submission of the form
    scan: [{ $match: { formId, category: { $ne: 'spam' } } }, ...tail],
    // After 15331c1: only the submissions that picked a limited option
    elemMatch: [
      {
        $match: {
          formId,
          category: { $ne: 'spam' },
          answers: { $elemMatch: { id: { $in: fieldIds }, 'value.value': { $in: choiceIds } } }
        }
      },
      ...tail
    ]
  }
  const result = {}

  for (const [name, pipeline] of Object.entries(pipelines)) {
    const explain = await db.collection(SUBMISSIONS).aggregate(pipeline).explain('executionStats')
    const stats = explain.stages?.[0]?.$cursor?.executionStats || explain.executionStats || {}
    const winning = JSON.stringify(
      explain.stages?.[0]?.$cursor?.queryPlanner?.winningPlan || explain.queryPlanner?.winningPlan
    )
    const timings = []

    for (let i = 0; i < 5; i += 1) {
      const started = performance.now()
      await db.collection(SUBMISSIONS).aggregate(pipeline).toArray()
      timings.push(performance.now() - started)
    }

    result[name] = {
      ms: median(timings),
      docsExamined: stats.totalDocsExamined,
      keysExamined: stats.totalKeysExamined,
      index: winning?.match(/"indexName":"([^"]+)"/)?.[1] || 'COLLSCAN'
    }
  }

  return result
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}

async function burst(formId, size) {
  const respondents = await Promise.all(
    Array.from({ length: size }, async () => {
      const client = new Client()
      const openToken = await client.ok('openForm', GQL.openForm, { input: { formId } })
      return { client, openToken }
    })
  )

  const results = await Promise.all(
    respondents.map(async ({ client, openToken }) => {
      const started = performance.now()
      const { body } = await client.gql('completeSubmission', GQL.completeSubmission, {
        input: {
          formId,
          openToken,
          hiddenFields: [],
          answers: {
            [FIELD_ID]: { value: ['a'] },
            name: 'Bench',
            email: 'bench@example.com'
          }
        }
      })
      return {
        ms: performance.now() - started,
        error: body.errors?.[0]?.message
      }
    })
  )

  const errors = {}

  for (const row of results.filter(row => row.error)) {
    errors[row.error] = (errors[row.error] || 0) + 1
  }

  const okTimes = results.filter(row => !row.error).map(row => row.ms)

  return {
    ok: okTimes.length,
    total: size,
    p50: okTimes.length ? percentile(okTimes, 50) : null,
    p95: okTimes.length ? percentile(okTimes, 95) : null,
    wall: Math.max(...results.map(row => row.ms)),
    errors
  }
}

async function main() {
  await mongoose.connect(MONGO_URI)
  const db = mongoose.connection.db
  const owner = await createOwner()
  const report = { label: LABEL, date: new Date().toISOString(), sizes: [] }

  for (const size of SIZES) {
    const formId = await createForm(owner)
    const seedMs = await seed(db, formId, size)
    const stats = await db.command({ collStats: SUBMISSIONS })
    const count = size > 0 ? await explainCount(db, formId) : null
    const row = {
      size,
      seedMs,
      indexSizes: stats.indexSizes,
      totalIndexSize: stats.totalIndexSize,
      count,
      bursts: []
    }

    console.log(
      `[${LABEL}] ${size} submissions seeded in ${Math.round(seedMs)} ms, ` +
        `index size ${(stats.totalIndexSize / 1024 / 1024).toFixed(1)} MiB`
    )

    if (count) {
      for (const [name, value] of Object.entries(count)) {
        console.log(
          `  count (${name}): ${value.ms.toFixed(1)} ms, ` +
            `${value.docsExamined} docs / ${value.keysExamined} keys examined, ${value.index}`
        )
      }
    }

    for (const k of BURSTS) {
      const runs = []

      for (let run = 0; run < RUNS; run += 1) {
        runs.push(await burst(formId, k))
      }

      const okMedian = median(runs.map(r => r.ok))
      row.bursts.push({ k, okMedian, runs })
      console.log(
        `  ${k} at once: ${runs.map(r => `${r.ok}/${k}`).join(' · ')} ` +
          `(p50 ${runs.map(r => (r.p50 ? Math.round(r.p50) : '-')).join('/')} ms, ` +
          `errors ${JSON.stringify(runs.map(r => r.errors))})`
      )
    }

    report.sizes.push(row)
    // Keep the collection the same size for the next form
    await db.collection(SUBMISSIONS).deleteMany({ formId })
  }

  if (process.env.BENCH_OUT) {
    writeFileSync(process.env.BENCH_OUT, JSON.stringify(report, null, 2))
  }

  await mongoose.disconnect()
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
