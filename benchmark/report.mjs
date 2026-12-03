import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function median(values) {
  const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b)
  if (!sorted.length) return null
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function completeMedian(values) {
  return values.length && values.every(Number.isFinite) ? median(values) : null
}

// Invert the efficient score for a paired difference in binomial proportions.
// Under the hypothesised difference d, s is the total probability of discordance.
// The three multinomial probabilities are (s+d)/2, (s-d)/2 and 1-s.
function tangoLowerBound(gains, losses, n) {
  if (!n) return null
  const observed = (gains - losses) / n
  if (observed === -1) return -1
  const ties = n - gains - losses
  function score(d) {
    let left = Math.abs(d), right = 1
    for (let i = 0; i < 55; i++) {
      const s = (left + right) / 2
      if (s === left || s === right) break
      const derivative = gains / (s + d) + losses / (s - d) - ties / (1 - s)
      if (derivative > 0) left = s
      else right = s
    }
    const fitted = (left + right) / 2
    return (observed - d) / Math.sqrt((fitted - d * d) / n)
  }
  const oneSided95 = 1.6448536269514722
  let lower = -1, upper = observed
  for (let i = 0; i < 55; i++) {
    const candidate = (lower + upper) / 2
    if (score(candidate) > oneSided95) lower = candidate
    else upper = candidate
  }
  return (lower + upper) / 2
}

function loadSummary(loads) {
  const groups = new Map()
  for (const row of loads) {
    const { count, rate, mode, mixed, trial, variant } = row
    if (!['A', 'B'].includes(variant)) throw new Error('Unexpected load variant ' + variant)
    const key = JSON.stringify([count, rate, mode, mixed, row.warmupSec, row.seconds])
    if (!groups.has(key)) groups.set(key, { count, rate, mode, mixed, warmupSec: row.warmupSec, seconds: row.seconds, trials: new Map() })
    const { trials } = groups.get(key)
    if (!trials.has(trial)) trials.set(trial, {})
    const pair = trials.get(trial)
    if (pair[variant]) throw new Error('Duplicate run at ' + key + ' ' + trial + ' ' + variant)
    for (const field of ['scheduled','sent','success','errors','timeouts','dropped']) {
      if (!Number.isSafeInteger(row[field]) || row[field] < 0) throw new Error('Missing request count ' + field)
    }
    if (row.sent !== row.success + row.errors + row.timeouts || row.scheduled !== row.sent + row.dropped) {
      throw new Error('Inconsistent load counters at ' + key)
    }
    pair[variant] = row
  }
  return Array.from(groups.values(), ({ trials, ...condition }) => {
    const pairs = Array.from(trials, ([trial, { A, B }]) => {
      if (!A || !B) throw new Error('Unpaired load run ' + JSON.stringify(condition) + ' ' + trial)
      return { trial, A, B, p95Ratio: A.p95 > 0 && Number.isFinite(B.p95) ? B.p95 / A.p95 : null }
    }).toSorted((a,b) => a.trial - b.trial)
    function summarize(variant) {
      const runs = pairs.map(p => p[variant])
      const values = key => runs.map(r => r[key])
      const total = key => values(key).reduce((sum, v) => sum + v, 0)
      const counters = Object.fromEntries(['scheduled','sent','success','errors','timeouts','dropped'].map(k => [k,total(k)]))
      const updates = runs.flatMap(r => r.updates ?? []).filter(u => u.phase === 'measure')
      return {
        ...counters, p50: completeMedian(values('p50')), p95: completeMedian(values('p95')), p99: completeMedian(values('p99')),
        submittedUpdates: updates.length, readyUpdates: updates.filter(u => u.ok).length,
        medianTimeToReadyMs: median(updates.filter(u => u.ok).map(u => u.result?.readyMs)),
        worstFailureRate: Math.max(...runs.map(r => (r.scheduled - r.success) / r.scheduled)),
      }
    }
    return { ...condition, trials: pairs.length, A: summarize('A'), B: summarize('B'),
      medianPairedP95Ratio: completeMedian(pairs.map(p => p.p95Ratio)), pairs }
  })
}

function json(value) {
  return JSON.stringify(value, null, 2) + '\n'
}
function fmt(value, digits = 2) {
  return Number.isFinite(value) ? value.toFixed(digits) : '자료 없음'
}

function pairQuality(quality) {
  const perVariant = {}
  for (const variant of ['A', 'B']) {
    const rows = quality[variant].rows.filter(r => r.split === 'final')
    perVariant[variant] = new Map(rows.map(r => [r.id, r]))
    if (rows.length !== perVariant[variant].size) throw new Error('Duplicate final quality question ID')
  }
  const { A, B } = perVariant
  if (A.size !== B.size) throw new Error('Quality fixture length mismatch')
  const sameRanks = []
  const bothHit = [], onlyA = [], onlyB = [], neitherHit = []
  for (const [id, a] of A) {
    const b = B.get(id)
    if (!b || a.kind !== b.kind || a.query !== b.query || a.token !== b.token) throw new Error('Unpaired question ' + id)
    const rankKeys = r => r.evidence.map(h => [h.tenantId,h.knowledgeBaseId,h.sourceId,h.revision,h.location.start,h.location.end])
    if (!a.error && !b.error && JSON.stringify(rankKeys(a)) === JSON.stringify(rankKeys(b))) sameRanks.push(id)
    if (a.kind !== 'answerable') continue
    const aHit = a.hit === true && !a.error
    const bHit = b.hit === true && !b.error
    if (aHit && bHit) bothHit.push(id)
    else if (aHit) onlyA.push(id)
    else if (bHit) onlyB.push(id)
    else neitherHit.push(id)
  }
  const total = bothHit.length + onlyA.length + onlyB.length + neitherHit.length
  for (const variant of ['A', 'B']) {
    const { answerable, hits } = quality[variant].summary
    const pairedHits = bothHit.length + (variant === 'A' ? onlyA : onlyB).length
    if (total !== answerable || hits !== pairedHits) throw new Error('Inconsistent final quality summary for ' + variant)
  }
  return {
    total, bothHit, onlyA, onlyB, neitherHit, sameFinalRanks: sameRanks.length, totalFinalQuestions: A.size,
    difference: total ? (onlyB.length - onlyA.length) / total : null,
    tangoOneSided95Lower: tangoLowerBound(onlyB.length, onlyA.length, total),
    confidenceIntervalScope: 'Synthetic final fixture only; generalisation to real support traffic requires independent labelled inquiries.',
  }
}

function writeMarkdown(result) {
  const { acceptance, quality, costs, performance, pairedQuality: paired, metadata } = result
  const lines = []
  const add = (...items) => lines.push(...items)
  const row = (...cells) => '| ' + cells.join(' | ') + ' |'
  const measure = (name, f) => row(name, f('A'), f('B'))
  const pct = (numerator, denominator) => denominator
    ? numerator + ' / ' + denominator + ' (' + fmt(100 * numerator / denominator, 1) + '%)' : '표본 없음'
  const source = metadata.modelInfo
  const model = source?.model ?? source?.indexing?.model ?? source?.repository
  add('# 고객지원 지식 베이스 벤치마크 실측 결과', '',
    '동일한 고객 권한과 상담 질문으로 직접 구현(A)과 패키지 도입(B)을 비교했다. 품질 평가의 단위는 고정된 합성 평가 질문이며, 부하 측정의 단위는 HTTP 검색 요청이다.',
    '', '## 구현 비용과 검색 품질', '',
    row('지표', 'A 직접 구현', 'B 패키지 도입'), row('---', '---:', '---:'),
    measure('사람의 개발·리뷰 시간', () => '미측정'),
    measure('구현 방식에만 속하는 코드 줄 수', v => costs[v].lines),
    measure('최초 에이전트 작성 구간 (초)', v => fmt(costs[v].agentSeconds, 0)),
    measure('필수 인수 시나리오 통과', v => pct(acceptance[v].checks.filter(c => c.passed).length, acceptance[v].checks.length)),
    measure('Hit@5 · 단일 근거로 답변 가능', v => pct(quality[v].hits, quality[v].answerable)),
    measure('복합 질문 · 필요한 근거 전부 반환', v => pct(quality[v].compoundHits, quality[v].compound)),
    measure('답변 불가능 · 무관한 구절 반환', v => pct(quality[v].unanswerableNonempty, quality[v].unanswerable)),
    measure('빈 권한 · 빈 목록 반환', v => pct(quality[v].emptyCorrect, quality[v].emptyGrant)),
    measure('평가 중 권한·인용 등 위반', v => quality[v].violations),
    measure('평가 중 요청 오류', v => quality[v].errors), '',
    '개발자 인시와 공통 인프라·평가 도구 작성 비용은 측정하지 않았다. 코드 줄 수는 각 방식에서 유지하는 구현의 크기다. 에이전트 작성 구간은 첫 구현의 경과 시간이며, 후속 통합·인수 테스트·동료 리뷰를 포함한 비용으로 환산할 수 없다.',
    '', '## 질문별 차이', '',
    '양쪽 적중 ' + paired.bothHit.length + '건, A만 적중 ' + paired.onlyA.length + '건, B만 적중 ' + paired.onlyB.length +
    '건, 양쪽 미적중 ' + paired.neitherHit.length + '건이다. Hit@5 차이(B−A)는 ' +
    fmt(paired.difference === null ? null : 100 * paired.difference) + '%p다. 짝지은 비율 차이의 단측 95% 하한은 ' +
    fmt(paired.tangoOneSided95Lower === null ? null : 100 * paired.tangoOneSided95Lower) + '%p다.',
    '',
    '이 구간은 질문이 독립 표본이라는 가정 아래 계산한 참고 수치다. 합성 질문과 대리 라벨만으로 실제 고객 문의에서 −3%p 비열등 기준 충족 여부를 판정할 수 없다. [질문별 짝지은 판정](paired.json) · [Tango 방법](https://pubmed.ncbi.nlm.nih.gov/9595618/)',
    '', '## HTTP 응답 시간', '',
    '각 회차에서 성공 요청의 p95를 구하고 회차 중앙값을 표시했다. B/A는 같은 부하·같은 회차의 p95를 나눈 뒤 그 비율들의 중앙값을 구했다. 한 회차라도 성공 요청이 0개면 그 구현의 전체 회차 p95 중앙값과 B/A를 산출할 수 없다. 실패 수는 오류·시간 초과·미발송을 합산한 값이다.',
    '', row('활성 구절', '임베딩', '초당 요청', '문서 개정', '워밍업 / 측정 (초)', '회차', 'A p95 (ms)', 'B p95 (ms)', 'B/A', 'A 실패 / 예정', 'B 실패 / 예정'),
    row('---:', '---', '---:', '---', '---:', '---:', '---:', '---:', '---:', '---:', '---:'))
  for (const g of performance) {
    const fail = x => (x.scheduled - x.success) + ' / ' + x.scheduled
    add(row(g.count.toLocaleString('ko-KR'), g.mode === 'live' ? '실제 모델' : '벡터 재생',
      g.rate, g.mixed ? '병행' : '없음', g.warmupSec + ' / ' + g.seconds, g.trials, fmt(g.A.p95), fmt(g.B.p95),
      fmt(g.medianPairedP95Ratio, 3), fail(g.A), fail(g.B)))
  }
  add('', '워밍업·측정 시간과 회차 수는 표에 기재한 실행값이다. 원래 설계의 조건은 120초 워밍업·300초 측정·5회 반복이다. 빈도별 p50·p99, 오류/시간 초과/미발송, 회차별 p95와 메타데이터는 집계 파일에 담았다. [수치와 실행 메타데이터](summary.json)')
  const live = performance.filter(g => g.count === 100_000 && g.rate === 20 && g.mode === 'live')
  if (live.length) {
    add('', '## 대표 부하의 판정', '',
      '아래 판정은 10만 구절·초당 20요청에서 패키지에 적용한 지연·실패 기준이다. 상대 지연은 짝지은 회차의 비율을 사용한다.',
      '', row('문서 개정','B p95 ≤ 500ms','B/A ≤ 1.10','B 모든 회차 실패율 ≤ 0.5%'),
      row('---','---:','---:','---:'))
    const verdict = (value, limit) => !Number.isFinite(value) ? '판정 불가' : value <= limit ? '통과' : '미충족'
    for (const g of live) add(row(g.mixed ? '병행' : '없음', verdict(g.B.p95,500),
      verdict(g.medianPairedP95Ratio,1.10), verdict(g.B.worstFailureRate,.005)))
    const mixed = live.find(g => g.mixed)
    if (mixed) add('', '실제 모델의 측정 구간에 제출한 문서 개정 중 직접 구현은 ' +
      mixed.A.readyUpdates + '/' + mixed.A.submittedUpdates + '건, 패키지는 ' +
      mixed.B.readyUpdates + '/' + mixed.B.submittedUpdates + '건이 해당 작업 ID로 ready에 도달했다.')
  }
  add('', '총 ' + paired.totalFinalQuestions + '개 최종 질문 중 ' + paired.sameFinalRanks +
    '개에서 고객·지식 베이스·원본·리비전·인용 범위를 기준으로 반환 목록의 순서까지 같았다. [질문 및 근거 원자료](quality.json)')
  if (typeof model === 'string') add('', '임베딩 모델은 `' + model + '`이다.')
  return lines.join('\n') + '\n'
}

export async function writeReport({ outDir, acceptance, quality, loads, metadata, costs }) {
  const pairedQuality = pairQuality(quality)
  const performance = loadSummary(loads)
  const summary = { metadata, costs, acceptance, quality: { A: quality.A.summary, B: quality.B.summary },
    pairedQuality, performance }
  await mkdir(outDir, { recursive: true })
  await Promise.all([
    writeFile(join(outDir, 'paired.json'), json(pairedQuality)),
    writeFile(join(outDir, 'summary.json'), json(summary)),
    writeFile(join(outDir, 'result.md'), writeMarkdown(summary)),
  ])
  return summary
}
