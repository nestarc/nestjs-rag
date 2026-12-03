import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

const profiles = {
  short: { name: 'short', warmupSec: 3, seconds: 12, trials: 3 },
  full: { name: 'full', warmupSec: 120, seconds: 300, trials: 5 },
}
const cells = []
for (const count of [10_000, 100_000]) {
  for (const rate of [5, 20, 50]) cells.push({ count, rate, mode: 'replay', mixed: false })
}
cells.push(
  { count: 100_000, rate: 20, mode: 'replay', mixed: true },
  { count: 100_000, rate: 20, mode: 'live', mixed: false },
  { count: 100_000, rate: 20, mode: 'live', mixed: true },
)
const shortExtra = { count: 10_000, rate: 20, mode: 'live', mixed: false }
const variants = ['A', 'B']
const keyOf = ({ count, mode, mixed, rate }) => [count, mode, mixed ? 'mixed' : 'search', rate].join('-')
const label = c => `${c.count / 10000}만 · ${c.mode === 'live' ? '실제 모델' : '벡터 재생'} · ${c.rate}건/초 · ${c.mixed ? '개정 병행' : '검색 단독'}`
const readJson = async filename => JSON.parse(await readFile(filename, 'utf8'))

function median(values) {
  if (!values.every(Number.isFinite)) return null
  const ordered = values.toSorted((a, b) => a - b)
  const mid = Math.floor(ordered.length / 2)
  return ordered.length % 2 ? ordered[mid] : (ordered[mid - 1] + ordered[mid]) / 2
}

async function checkRawRow(path, row, profile) {
  const trace = gunzipSync(await readFile(path)).toString().trimEnd().split('\n')
  const warm = profile.warmupSec * row.rate
  const intended = profile.seconds * row.rate
  assert.equal(trace.length, warm + intended, 'Missing raw arrivals in ' + path)
  const counts = { ok: 0, error: 0, timeout: 0, dropped: 0 }
  const times = []
  for (const [index, line] of trace.entries()) {
    const event = JSON.parse(line)
    assert.equal(event.seq, index, 'Missing or repeated arrival in ' + path)
    assert.equal(event.phase, index < warm ? 'warmup' : 'measure', 'Incorrect phase in ' + path)
    assert(Object.hasOwn(counts, event.status), 'Unknown response status in ' + path)
    if (index < warm) continue
    counts[event.status]++
    if (event.status === 'ok') {
      assert(event.httpStatus === 200 && event.hits === 5 && Number.isFinite(event.latencyMs) && event.latencyMs >= 0,
        'Invalid successful response in ' + path)
      times.push(event.latencyMs)
    }
  }
  times.sort((a, b) => a - b)
  const p95 = times.length ? times[Math.ceil(times.length * .95) - 1] : null
  const observed = [intended, intended - counts.dropped, counts.ok, counts.error, counts.timeout, counts.dropped, p95]
  assert.deepEqual([row.scheduled,row.sent,row.success,row.errors,row.timeouts,row.dropped,row.p95], observed,
    'Counters or p95 differ from raw measurements in ' + path)
}

async function readRun(dir, name) {
  const [env, snapshots, rows] = await Promise.all(['environment.json','snapshots.json','load-runs.json']
    .map(file => readJson(join(dir, file))))
  const profile = profiles[name]
  assert.deepEqual(env.profile, profile, 'Unexpected ' + name + ' load profile')
  assert(Date.parse(env.finishedAt) > Date.parse(env.startedAt), 'Unfinished ' + name + ' run')
  const expected = name === 'short' ? [...cells, shortExtra] : cells
  assert.equal(rows.length, expected.length * variants.length * profile.trials, 'Wrong run count in ' + name)
  const grouped = new Map(expected.map(cell => [keyOf(cell), { A: [], B: [] }]))
  for (const row of rows) {
    const key = keyOf(row)
    const group = grouped.get(key)
    assert(group && variants.includes(row.variant), 'Unexpected run ' + key)
    assert(row.warmupSec === profile.warmupSec && row.seconds === profile.seconds
      && Number.isInteger(row.trial) && row.trial >= 1 && row.trial <= profile.trials, 'Invalid trial at ' + key)
    const trials = group[row.variant]
    assert(!trials[row.trial - 1], 'Duplicate trial at ' + key)
    trials[row.trial - 1] = row
    const raw = 'raw/' + key + '-' + row.trial + '-' + row.variant + '.jsonl.gz'
    assert.equal(row.rawFile, raw, 'Wrong raw file in ' + key)
    await checkRawRow(join(dir, raw), row, profile)
    const measuredUpdates = row.updates.filter(u => u.phase === 'measure')
    assert.equal(measuredUpdates.length, row.mixed ? profile.seconds / 2 : 0, 'Wrong number of measured writes at ' + key)
  }
  return { dir, env, snapshots, grouped }
}

function aggregate(trials) {
  const scheduled = trials.reduce((n, r) => n + r.scheduled, 0)
  const success = trials.reduce((n, r) => n + r.success, 0)
  return { p95: median(trials.map(r => r.p95)), scheduled, failed: scheduled - success,
    worstFailureRate: Math.max(...trials.map(r => 1 - r.success / r.scheduled)) }
}

const pretty = n => n.toLocaleString('ko-KR')
const latency = r => Number.isFinite(r.p95) ? r.p95.toFixed(2) : '산출 불가'
const failures = r => `${pretty(r.failed)} / ${pretty(r.scheduled)} (${(100 * r.failed / r.scheduled).toFixed(2)}%)`
const tableRow = (...cells) => '| ' + cells.join(' | ') + ' |'
const header = ['조건', '단축 직접', '단축 패키지', '정식 직접', '정식 패키지']

function combinedTable(short, full, format) {
  return [tableRow(...header), tableRow('---', '---:', '---:', '---:', '---:'),
    ...cells.map(cell => {
      const values = [short, full].flatMap(run => variants.map(v => format(aggregate(run.grouped.get(keyOf(cell))[v]))))
      return tableRow(label(cell), ...values)
    })]
}

async function readFunctional(run) {
  const [quality, acceptance, fixture] = await Promise.all([
    readJson(join(run.dir, 'quality.json')), readJson(join(run.dir, 'acceptance.json')),
    readFile(join(run.dir, 'quality-fixture.json')),
  ])
  assert.equal(createHash('sha256').update(fixture).digest('hex'), quality.metadata.snapshotSha256,
    'Quality fixture does not match its recorded hash in ' + run.dir)
  assert.deepEqual(quality.metadata.embedding, run.env.modelInfo, 'Quality and load embedding models differ')
  assert(Date.parse(quality.metadata.finished) >= Date.parse(quality.metadata.started), 'Incomplete quality results')
  assert(Date.parse(acceptance.finished) >= Date.parse(acceptance.started), 'Incomplete acceptance results')
  for (const v of variants) {
    const { rows, summary } = quality[v]
    const primary = rows.filter(r => r.split === 'final' && r.kind === 'answerable')
    assert(primary.length > 0, 'Missing final quality sample')
    assert.equal(primary.length, summary.answerable)
    assert.equal(primary.filter(r => r.hit === true && !r.error).length, summary.hits)
    assert.equal(summary.hitAt5, summary.hits / summary.answerable)
    assert(acceptance.variants[v].checks.length && acceptance.variants[v].checks.every(c => typeof c.passed === 'boolean'),
      'Incomplete acceptance checks for ' + v)
  }
  return { acceptance, quality }
}

export async function compareRuns(fullPath, shortPath) {
  const fullDir = await realpath(fullPath), shortDir = await realpath(shortPath)
  assert.notEqual(fullDir, shortDir, 'Use distinct directories for short and full results')
  const short = await readRun(shortDir, 'short')
  const full = await readRun(fullDir, 'full')
  for (const field of ['modelInfo','indexing','node','platform','arch','cpu','maxPool','queueConcurrency','traceRotationPerTrial','db']) {
    assert.deepEqual(full.env[field], short.env[field], 'Unmatched measurement environment: ' + field)
  }
  // A resumable runner can change iteration bookkeeping without changing either implementation or the timed client.
  for (const source of ['../package-lock.json','.runtime/nestarc-rag-0.1.0.tgz','embedder.mjs','e5_worker.py',
    'host.mjs','direct.mjs','package-adapter.mjs','load.mjs','load-worker.mjs']) {
    assert.match(short.env.hashes[source], /^[a-f\d]{64}$/)
    assert.equal(full.env.hashes[source], short.env.hashes[source], 'Mismatched source: ' + source)
  }
  for (const count of [10_000, 100_000]) {
    const first = short.snapshots['a' + count]
    assert.match(first.snapshotHash, /^[a-f\d]{64}$/)
    assert.equal(first.count, count)
    assert.equal(first.groups.reduce((n, g) => n + g.chunks, 0), count)
    for (const run of [full, short]) for (const variant of ['a','b']) {
      assert.deepEqual(run.snapshots[variant + count], first, 'Unmatched search corpus for ' + count)
    }
  }
  const shortLink = file => relative(fullDir, join(shortDir, file)).split('/').map(encodeURIComponent).join('/')
  const [shortChecks, fullChecks, costs] = await Promise.all([
    readFunctional(short), readFunctional(full), readJson(join(shortDir, 'implementation-cost.json')),
  ])
  assert.equal(fullChecks.quality.metadata.snapshotSha256, shortChecks.quality.metadata.snapshotSha256,
    'Short and full runs use different quality fixtures')
  assert.notEqual(fullChecks.quality.metadata.started, shortChecks.quality.metadata.started, 'Quality evaluation was not rerun')
  assert.notEqual(fullChecks.acceptance.started, shortChecks.acceptance.started, 'Acceptance tests were not rerun')
  const functionalRow = (title, format) => tableRow(title, ...[shortChecks, fullChecks]
    .flatMap(checks => variants.map(v => format(checks.quality[v].summary, checks.acceptance.variants[v]))))
  const lines = ['# 고객지원 문서 검색의 정식 실행과 단축 실행 비교', '',
    '직접 구현과 @nestarc/rag 0.1.0을 같은 9개 조건에서 측정했다. 정식 실행은 조건별로 구현마다 120초 예열 후 300초 측정을 5회, 단축 실행은 3초 예열 후 12초 측정을 3회 수행했다. 두 실행에서 임베딩 모델, 검색·색인 코드, 부하 생성기, 문서·임베딩 스냅샷 해시를 대조했다.', '',
    '## HTTP 검색 응답 시간', '',
    '단위는 ms다. 성공한 요청의 각 회차 p95를 구한 뒤 회차 중앙값을 표시했다. 한 회차라도 성공 요청이 0건이면 산출 불가로 표시했다. 개정 병행 조건에서는 분당 문서 30건을 갱신했다.', '',
    ...combinedTable(short, full, latency), '',
    '## 실패 요청', '',
    '각 칸은 실패 건수 / 예정 건수와 실패율이다. 오류 응답, 5초 타임아웃, 미발송을 합산했다. 성공 요청이 적은 조건에서는 지연 값과 실패율을 함께 읽어야 한다.', '',
    ...combinedTable(short, full, failures), '',
    '## 실제 임베딩을 사용한 정식 실행', '',
    tableRow('10만 구절·초당 20건', '패키지 p95 ≤ 500ms', '회차별 패키지/직접 p95 비율 중앙값 ≤ 1.10', '패키지 최대 회차 실패율 ≤ 0.5%'),
    tableRow('---', '---:', '---:', '---:')]
  for (const cell of cells.filter(c => c.mode === 'live')) {
    const group = full.grouped.get(keyOf(cell))
    const b = aggregate(group.B)
    const ratio = median(group.B.map((r,i) => r.p95 !== null && group.A[i].p95 > 0 ? r.p95 / group.A[i].p95 : null))
    const verdict = (n, limit, value) => Number.isFinite(n) ? value + (n <= limit ? ' · 충족' : ' · 미충족') : '산출 불가'
    lines.push(tableRow(cell.mixed ? '개정 병행' : '검색 단독',
      verdict(b.p95, 500, latency(b) + 'ms'), verdict(ratio, 1.10, ratio?.toFixed(3) + '배'),
      verdict(b.worstFailureRate, .005, (b.worstFailureRate * 100).toFixed(3) + '%')))
  }
  const extra = short.grouped.get(keyOf(shortExtra))
  lines.push('', '## 단축 실행에서 추가 측정한 조건', '',
    tableRow('조건', '직접 p95 (ms)', '패키지 p95 (ms)', '직접 실패 / 예정', '패키지 실패 / 예정'),
    tableRow('---', '---:', '---:', '---:', '---:'), tableRow(label(shortExtra), latency(aggregate(extra.A)), latency(aggregate(extra.B)),
      failures(aggregate(extra.A)), failures(aggregate(extra.B))), '',
    '## 구현 비용', '',
    '양쪽 부하 실험은 같은 비교 구현을 사용했다. 전용 코드량과 에이전트 최초 작성 시간은 구현 당시의 기록이다. 개발자 인시는 미측정이다.', '',
    tableRow('기존 기록', '직접 구현', '패키지'), tableRow('---', '---:', '---:'),
    tableRow('호스트 전용 코드 (줄)', costs.A.lines, costs.B.lines),
    tableRow('전용 모듈 최초 작성·구문 검사 (초)', costs.A.agentSeconds, costs.B.agentSeconds), '',
    `[구현 비용 기록](${shortLink('implementation-cost.json')})`, '',
    '## 검색 적중률과 인수 테스트', '',
    '단축·정식 실행에서 각각 같은 한국어 작성형 질문과 정답 구절로 검색 품질을 측정하고 소비 앱의 인수 시나리오를 실행했다. 양쪽의 문서·질문·정답 스냅샷 SHA-256이 일치했다.', '',
    tableRow('실측 지표', ...header.slice(1)), tableRow('---', '---:', '---:', '---:', '---:'),
    functionalRow('단일 근거 Hit@5', q => `${q.hits} / ${q.answerable} (${(100 * q.hitAt5).toFixed(1)}%)`),
    functionalRow('복합 질문의 모든 근거 반환', q => q.compoundHits + ' / ' + q.compound),
    functionalRow('답이 없는 질문에 구절 반환', q => q.unanswerableNonempty + ' / ' + q.unanswerable),
    functionalRow('빈 권한 질문에 빈 목록 반환', q => q.emptyCorrect + ' / ' + q.emptyGrant),
    functionalRow('인수 시나리오 통과', (q,a) => a.checks.filter(c => c.passed).length + ' / ' + a.checks.length), '',
    `[단축 품질 원자료](${shortLink('quality.json')}) · [정식 품질 원자료](quality.json) · [단축 인수 결과](${shortLink('acceptance.json')}) · [정식 인수 결과](acceptance.json) · [단축 부하 원자료](${shortLink('load-runs.json')}) · [정식 부하 원자료](load-runs.json)`)
  if (short.env.hashes['run.mjs'] !== full.env.hashes['run.mjs']) lines.push('', '실행 순서를 제어하는 run.mjs의 파일 해시는 두 실행에서 다르다. 세부 버전은 실행 환경 파일에 기록했다.')
  const destination = join(fullDir, 'comparison.md')
  const temporary = destination + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, lines.join('\n') + '\n')
  await rename(temporary, destination)
  return destination
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(await compareRuns(process.argv[2] ?? join(import.meta.dirname, 'results/full'),
    process.argv[3] ?? join(import.meta.dirname, 'results/short')))
}
