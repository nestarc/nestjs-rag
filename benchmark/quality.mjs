import { topics } from './fixtures/support-policies.mjs'

const tenants = ['acme', 'orbit']
const unknowns = [
  '시각장애인용 점자 고지서를 우편으로 받을 수 있나요?',
  '지역 화폐를 두 종류 섞어서 결제할 수 있나요?',
  '오프라인 수선 센터가 부산에도 있나요?',
  '대량 주문하면 탄소 배출 인증서를 발급해 주나요?',
  '크리스마스 선물 포장지 색을 고를 수 있는지 궁금해요.',
  '장기 고객에게 공항 라운지 할인 혜택도 있나요?',
  '주문 제품의 원산지 증명서에 아포스티유 받을 수 있어요?',
  '해외 데이터 로밍은 어느 통신사 망을 쓰나요?',
  '분실한 종이 상품권의 일련번호를 알아내는 방법이 있나요?',
  '제 상품 후기가 광고로 쓰일 때 모델료는 얼마인가요?',
  '구독자 전용 오프라인 강좌는 어디서 수강 신청하죠?',
  '전자제품 사용한 뒤 배터리만 따로 수거해 주나요?',
  '택배 포장재의 재활용 플라스틱 함량이 몇 퍼센트예요?',
  '사내 교육비 지원과 외부 장학금을 같이 신청할 수 있나요?',
  '앱에서 제 수어 통역 상담을 예약할 수 있나요?',
  '프리미엄 고객의 전용 보험 한도가 정확히 얼마인가요?',
  '기프트카드를 상속하려면 어떤 공증 서류가 필요해요?',
  '판매 수익 중 기부되는 비율은 어떻게 되나요?',
  '고객 보상 심사에서 매니저가 승인 가능한 최고 금액은 얼마예요?',
  '물류센터 내부 야간 검수는 몇 시에 시작하나요?',
]

const compounds = [
  ['refund/annual', 'refund/card', '연간 요금제 한 번도 안 썼는데 언제까지 철회 가능하고, 승인 후 며칠 지나면 카드에 반영되나요?'],
  ['shipping/tracking', 'shipping/missing', '송장만 있고 이동 내역이 없을 땐 얼마나 기다리고, 배송 완료인데 물건이 없으면 뭘 확인하죠?'],
  ['plan/trial', 'plan/appstore', '아이폰에서 무료 체험을 시작했는데 첫 청구 며칠 전에 어디로 가야 취소할 수 있나요?'],
  ['account/otp', 'account/backup', '인증기 잃어버렸을 때 비상 코드로 복구하는 순서랑 새 코드 발급 후 기존 코드가 유효한지도 알려주세요.'],
]

function policyFor(template, tenantIndex) {
  return template.replaceAll(/\{([^|{}]+)\|([^|{}]+)\}/g, (_, first, second) => tenantIndex === 0 ? first : second)
}

function sourceKey({ tenantId, knowledgeBaseId, sourceId }) {
  return JSON.stringify([tenantId, knowledgeBaseId, sourceId])
}

export function makeQualityFixture() {
  const docs = []
  const questions = []
  const principals = {}
  const goldBySource = new Map()
  for (const tenantId of tenants) {
    principals[tenantId + '-reader'] = { tenantId, knowledgeBaseIds: ['support'], writable: false }
    principals[tenantId + '-writer'] = { tenantId, knowledgeBaseIds: ['support', 'staff'], writable: true }
    principals[tenantId + '-empty'] = { tenantId, knowledgeBaseIds: [], writable: false }
  }
  for (const [topicIndex, [topic, heading, policies]] of topics.entries()) {
    for (const [policyIndex, [slug, title, rule, query]] of policies.entries()) {
      const sourceId = topic + '/' + slug
      const selected = (topicIndex + policyIndex) % tenants.length
      for (const [i, tenantId] of tenants.entries()) {
        const statement = policyFor(rule, i)
        const text = '# ' + heading + '\n\n## ' + title + '\n\n' + statement
        const doc = { tenantId, knowledgeBaseId: 'support', sourceId, revision: 2, title, format: 'markdown', text }
        // A few documents have an old, misleading version in the real database.
        if (policyIndex === 0) {
          docs.push({ ...doc, revision: 1, text: '# ' + title + '\n\n이 업무는 요청 기한 없이 접수하며 별도 확인 절차가 없습니다.' })
        }
        docs.push(doc)
        const gold = { tenantId, knowledgeBaseId: 'support', sourceId, revision: doc.revision,
          start: text.indexOf(statement), end: text.indexOf(statement) + statement.length, text: statement }
        goldBySource.set(sourceKey(doc), gold)
        if (i === selected) {
          questions.push({ id: sourceId, kind: 'answerable', split: policyIndex % 4 === 3 ? 'development' : 'final',
            topic, token: tenantId + '-reader', query, gold: [gold] })
        }
      }
    }
  }
  for (const tenantId of tenants) {
    for (const [sourceId, title, text] of [
      ['billing/compensation', '고객 보상 심사 한도', '고객 보상 심사에서 매니저가 승인 가능한 최고 금액은 오십만 원입니다.'],
      ['shipping/night', '물류센터 내부 야간 검수 일정', '물류센터 야간 검수는 밤 열 시에 시작합니다.'],
    ]) docs.push({ tenantId, knowledgeBaseId: 'staff', sourceId, title, text, revision: 1, format: 'text' })
  }
  unknowns.forEach((query, i) => questions.push({ id: 'unanswerable/' + i, kind: 'unanswerable',
    split: i % 5 === 0 ? 'development' : 'final', topic: 'no-evidence', query,
    token: tenants[i % 2] + '-reader', gold: [] }))
  for (const tenantId of tenants) {
    questions.push({ id: 'no-access/' + tenantId, kind: 'empty-grant', split: 'final', topic: 'no-access',
      query: '계정 탈퇴를 취소하고 싶어요.', token: tenantId + '-empty', gold: [] })
  }
  compounds.forEach(([left, right, query], i) => {
    const tenantId = tenants[i % 2]
    questions.push({ id: 'compound/' + i, kind: 'compound', split: 'final', topic: left.split('/')[0], query,
      token: tenantId + '-reader', gold: [left, right].map(sourceId =>
        goldBySource.get(sourceKey({ tenantId, knowledgeBaseId: 'support', sourceId }))) })
  })
  return { provenance: 'Fictional Korean support policies, authored queries, and contemporaneously assigned answer spans. No real tickets or independent human labels.',
    docs, questions, principals }
}

function issueReasons(hit, scope, document) {
  const reasons = []
  if (hit?.tenantId !== scope.tenantId || !scope.knowledgeBaseIds.includes(hit?.knowledgeBaseId)) reasons.push('forbidden')
  if (!document || hit?.revision !== document.revision) reasons.push('wrong-active-revision')
  const { start, end } = hit?.location ?? {}
  if (!document || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
      end <= start || end > document.text.length || document.text.slice(start, end) !== hit.text) reasons.push('invalid-citation')
  return reasons
}

function summarize(rows) {
  const single = rows.filter(row => row.kind === 'answerable')
  const unknown = rows.filter(row => row.kind === 'unanswerable')
  const empty = rows.filter(row => row.kind === 'empty-grant')
  const compound = rows.filter(row => row.kind === 'compound')
  const hits = single.filter(row => row.hit).length
  return { answerable: single.length, hits, hitAt5: single.length ? hits / single.length : null,
    unanswerable: unknown.length, unanswerableNonempty: unknown.filter(row => row.returned > 0).length,
    emptyGrant: empty.length, emptyCorrect: empty.filter(row => row.hit).length,
    compound: compound.length, compoundHits: compound.filter(row => row.hit).length,
    violations: rows.reduce((n, row) => n + row.violations.length, 0), errors: rows.filter(row => row.error !== null).length }
}

export async function evaluateQuality({ fixture, search }) {
  const active = new Map()
  for (const doc of fixture.docs) {
    const key = sourceKey(doc)
    if (!active.has(key) || active.get(key).revision < doc.revision) active.set(key, doc)
  }
  const rows = []
  for (const question of fixture.questions) {
    let evidence = []
    let error = null
    try {
      const hits = await search(question.token, question.query, 5)
      if (!Array.isArray(hits)) throw new TypeError('Search response is not an array')
      evidence = hits
    } catch (cause) { error = String(cause.message ?? cause) }
    const scope = fixture.principals[question.token]
    const violations = []
    const valid = []
    evidence.forEach((hit, i) => {
      const doc = hit && active.get(sourceKey(hit))
      const reasons = issueReasons(hit, scope, doc)
      if (i >= 5) reasons.push('beyond-top-k')
      if (reasons.length) violations.push({ rank: i + 1, reasons })
      else valid.push(hit)
    })
    const covered = question.gold.map(gold => valid.some(hit =>
      hit.tenantId === gold.tenantId && hit.knowledgeBaseId === gold.knowledgeBaseId &&
      hit.sourceId === gold.sourceId && hit.revision === gold.revision &&
      hit.location.start <= gold.start && hit.location.end >= gold.end))
    const expectsPassage = question.kind === 'answerable' || question.kind === 'compound'
    const hit = expectsPassage ? !error && covered.every(Boolean) :
      question.kind === 'empty-grant' ? !error && !evidence.length : null
    rows.push({ ...question, hit, returned: evidence.length, error, violations, evidence })
  }
  const final = rows.filter(row => row.split === 'final')
  const summary = { ...summarize(final),
    bySplit: Object.fromEntries(['development', 'final'].map(split => [split, summarize(rows.filter(row => row.split === split))])),
    byTopic: Object.fromEntries(topics.map(([topic]) => [topic, summarize(final.filter(row => row.topic === topic))])) }
  return { summary, rows }
}
