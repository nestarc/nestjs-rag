import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'

// Latency corpus. The gold-labelled quality set is deliberately separate.
const topics = [
  ['배송 조회', '배송 출발 알림을 받은 다음 날부터 주문 내역에서 운송장 번호를 조회할 수 있습니다.', '택배가 어디에 있는지 확인할 수 있을까요?'],
  ['반품 접수', '상품을 받은 날부터 7일 이내에 주문 번호와 반품 사유를 접수해 주세요.', '수령한 물건을 다시 보내려면 어떻게 하나요?'],
  ['구독 갱신', '자동 갱신을 중단하려면 다음 결제일 전날까지 구독 관리에서 해지를 선택하세요.', '다음 달 자동 결제를 취소하고 싶습니다.'],
  ['계정 복구', '기존 이메일에 접근할 수 없는 경우 가입 시 등록한 전화번호로 본인 확인을 진행하세요.', '가입 메일을 잃어버려 로그인할 수 없어요.'],
  ['영수증 발행', '결제 완료 후 청구 기록에서 거래별 영수증을 내려받아 비용 처리를 신청할 수 있습니다.', '회사에 낼 결제 증빙은 어디서 받죠?'],
  ['환불 처리', '환불 승인 이후 결제에 사용한 카드로 금액이 반환되기까지 최대 5영업일이 걸립니다.', '승인된 환불이 카드에 언제 들어오나요?'],
  ['배송지 변경', '출고 대기 상태인 주문은 받는 분의 주소와 연락처를 주문 상세에서 수정할 수 있습니다.', '잘못 적은 주소를 발송 전에 고치고 싶어요.'],
  ['이중 청구', '같은 주문에 승인 번호가 두 개 있는 경우 두 거래 내역을 첨부해 상담을 신청하세요.', '한 번 샀는데 두 번 결제됐어요.'],
  ['좌석 추가', '관리자는 팀 설정의 멤버 메뉴에서 좌석을 늘린 다음 초대 메일을 보낼 수 있습니다.', '새 팀원에게 사용 권한을 주려면요?'],
  ['계정 양도', '조직 소유권을 이전하려면 새 관리자가 이미 그 조직의 멤버로 등록되어 있어야 합니다.', '다른 사람이 조직 관리를 맡게 됐어요.'],
  ['기기 분실', '기기를 분실했다면 보안 설정에서 등록된 세션을 종료하고 복구 코드를 갱신하세요.', '휴대폰을 분실했는데 접속을 막아주세요.'],
  ['수량 변경', '포장 작업을 시작하기 전에는 주문 상세에서 수량을 줄이고 차액을 환불받을 수 있습니다.', '아직 준비 중인 상품 수량을 줄일 수 있나요?'],
  ['예약 변경', '방문 시간 변경은 예약 확정 문자에 포함된 링크를 통해 하루 전까지 신청할 수 있습니다.', '예약한 시간을 옮길 수 있나요?'],
  ['포인트 사용', '보유 포인트는 주문서의 혜택 항목에서 사용할 수 있고 소멸 예정분부터 차감됩니다.', '곧 사라질 적립금을 먼저 쓰고 싶어요.'],
  ['물품 파손', '파손된 물품과 포장 상태를 촬영한 후 접수하면 검토 결과를 메일로 안내합니다.', '택배 상자가 찌그러지고 물건이 깨졌어요.'],
  ['장애 알림', '서비스 이용에 영향을 주는 장애는 상태 페이지에서 구독하면 복구 시점까지 이메일로 안내합니다.', '서비스가 복구되면 알려 줄 수 있나요?'],
]
const plans = ['개인', '가족', '소규모 팀', '교육', '비영리', '기업', '해외', '제휴']
const templates = plans.flatMap(plan => topics.map(([title, body]) => ({
  title: `${plan} 고객 ${title} 지침`,
  text: `${plan} 고객을 위한 ${title} 안내입니다. ${body} 문의 시 고객 번호와 신청 날짜를 함께 알려주세요.`,
})))

const tenantFor = index => index % 2 === 0 ? 0 : 1 + Math.floor(index % 38 / 2)
const tenantName = tenant => `bench-load-${tenant}`
const knowledgeBase = index => Math.floor(index / 38) % 5 === 0 ? 'restricted' : 'support'
const templateFor = index => templates[index % templates.length]
const tokenFor = (tenant, role) => `load-${tenant}-${role}`

export function makeLoadGrants() {
  const principals = {}
  for (let tenant = 0; tenant < 20; tenant++) {
    for (const role of ['narrow', 'wide', 'writer']) {
      principals[tokenFor(tenant, role)] = {
        tenantId: tenantName(tenant),
        knowledgeBaseIds: role === 'narrow' ? ['support'] : ['support', 'restricted'],
        writable: role === 'writer',
      }
    }
  }
  const queries = Array.from({ length: 38 * 16 }, (_, i) => ({
    token: tokenFor(tenantFor(i), (i + Math.floor(i / 38)) % 2 ? 'narrow' : 'wide'),
    query: topics[(i + Math.floor(i / 38)) % topics.length][2],
  }))
  return { principals, queries }
}

export function makeLoadUpdate(index, count = 10_000) {
  const span = Math.min(count, 2000)
  const ordinal = index % span
  const tenant = tenantFor(ordinal)
  const revision = 2 + Math.floor(index / span)
  const { title, text } = templateFor(ordinal)
  return {
    token: tokenFor(tenant, 'writer'),
    doc: {
      tenantId: tenantName(tenant), knowledgeBaseId: knowledgeBase(ordinal),
      sourceId: `article-${ordinal}`, revision, title, format: 'text',
      text: `${text} 개정 ${revision}에서는 문의 내역에 처리 일자를 기재합니다.`,
    },
  }
}

const schemas = {
  A: ['direct_documents', 'direct_versions', 'direct_chunks', 'latest_id', 'active_id'],
  B: ['rag_documents', 'rag_document_versions', 'rag_chunks', 'latest_version_id', 'active_version_id'],
}

export async function seedLoad({ pool, variant, count, indexing, embedder }) {
  if (!schemas[variant] || !Number.isSafeInteger(count) || count < 1) throw new Error('Invalid snapshot configuration')
  if (templates.some(item => item.text.length > indexing.chunkSize)) throw new Error('Snapshot bodies must fit a single chunk')
  const [docs, versions, chunks, latest, active] = schemas[variant]
  const vectors = []
  for (let i = 0; i < templates.length; i += 32) {
    const batch = templates.slice(i, i + 32)
    const values = await embedder.embedDocuments(batch.map(item => item.text), indexing)
    if (values.length !== batch.length) throw new Error('Snapshot embedder returned an incomplete batch')
    for (const value of values) {
      if (value.length !== indexing.dimensions || !Array.from(value).every(Number.isFinite) || !value.some(x => x !== 0)) {
        throw new Error('Snapshot embedder returned an invalid vector')
      }
      vectors.push(JSON.stringify(Array.from(value)))
    }
  }
  const client = await pool.connect()
  const tenantNames = Array.from({ length: 20 }, (_, i) => tenantName(i))
  try {
    await client.query('BEGIN')
    // A dedicated schema makes restoration independent of dead rows and FK cascade cost.
    // Refuse to reset a database that contains other tenants or non-fixture document IDs.
    await client.query(`LOCK TABLE ${docs}, ${versions}, ${chunks} IN ACCESS EXCLUSIVE MODE`)
    const foreign = await client.query(`SELECT 1 FROM ${docs}
      WHERE tenant_id <> ALL($1::text[]) OR source_id !~ '^article-[0-9]+$'
         OR id <> md5('load-doc-' || substring(source_id from 9))::uuid LIMIT 1`, [tenantNames])
    if (foreign.rowCount) throw new Error('Load snapshots require an isolated schema containing only load fixture documents')
    await client.query(`TRUNCATE ${docs}, ${versions}, ${chunks}`)
    await client.query('CREATE TEMP TABLE bench_templates(id int primary key, title text, body text, embedding vector, length_utf16 int) ON COMMIT DROP')
    await client.query(`INSERT INTO bench_templates
      SELECT (ord - 1)::int, title, body, embedding::vector, len FROM
      unnest($1::text[], $2::text[], $3::text[], $4::int[]) WITH ORDINALITY AS t(title,body,embedding,len,ord)`,
    [templates.map(t => t.title), templates.map(t => t.text), vectors, templates.map(t => t.text.length)])
    await client.query('CREATE TEMP TABLE bench_seed (n int, id uuid, version_id uuid, tenant text, kb text, template_id int) ON COMMIT DROP')
    await client.query(`INSERT INTO bench_seed
      SELECT n, md5('load-doc-' || n)::uuid, md5('load-version-' || n)::uuid,
             'bench-load-' || CASE WHEN n % 2 = 0 THEN 0 ELSE 1 + (n % 38) / 2 END AS tenant,
             CASE WHEN (n / 38) % 5 = 0 THEN 'restricted' ELSE 'support' END AS kb,
             n % $2::int AS template_id
        FROM generate_series(0, $1::int - 1) AS series(n)`, [count, templates.length])
    await client.query(`INSERT INTO ${docs} (id,tenant_id,knowledge_base_id,source_id)
      SELECT id, tenant, kb, 'article-' || n FROM bench_seed`)
    await client.query(`INSERT INTO ${versions} (id,document_id,revision,title,format,body,indexing,state)
      SELECT s.version_id, s.id, 1, t.title, 'text', t.body, $1::jsonb, 'ready'
        FROM bench_seed s JOIN bench_templates t ON t.id = s.template_id`, [JSON.stringify(indexing)])
    await client.query(`INSERT INTO ${chunks} (version_id,start_offset,end_offset,content,embedding)
      SELECT s.version_id, 0, t.length_utf16, t.body, t.embedding
        FROM bench_seed s JOIN bench_templates t ON t.id = s.template_id`)
    await client.query(`UPDATE ${docs} d SET ${active}=s.version_id, ${latest}=s.version_id FROM bench_seed s WHERE s.id=d.id`)
    await client.query('COMMIT')
    for (const table of [docs, versions, chunks]) await client.query(`ANALYZE ${table}`)
    const result = await client.query(`SELECT tenant_id, knowledge_base_id, count(*)::int AS chunks
      FROM ${docs} d JOIN ${chunks} c ON c.version_id = d.${active}
      WHERE tenant_id = ANY($1::text[]) GROUP BY 1,2 ORDER BY 1,2`, [tenantNames])
    if (result.rows.reduce((sum, row) => sum + row.chunks, 0) !== count) throw new Error('Snapshot count mismatch')
    const hash = createHash('sha256').update(JSON.stringify({ count, indexing, templates, vectors })).digest('hex')
    return { ...makeLoadGrants(), count, prototypes: templates.length, snapshotHash: hash, groups: result.rows }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

// A dedicated thread runs the HTTP client, independent of the server event loop.
export async function runLoad({ update, ...options }) {
  const worker = new Worker(new URL('./load-worker.mjs', import.meta.url), {
    workerData: { ...options, mixed: Boolean(update) },
  })
  const pending = []
  const updateRecords = []
  let measurements
  await new Promise((resolve, reject) => {
    worker.on('message', message => {
      if (message.kind === 'result') measurements = message.summary
      if (message.kind !== 'update') return
      const record = { index: message.index, phase: message.phase, submittedAt: new Date().toISOString() }
      updateRecords.push(record)
      pending.push(Promise.resolve().then(() => update(message.index)).then(value => {
        record.ok = true
        if (value !== undefined) record.result = value
      }, error => {
        record.ok = false
        record.error = String(error?.message ?? error)
      }).finally(() => { record.finishedAt = new Date().toISOString() }))
    })
    worker.once('error', reject)
    worker.once('exit', code => code === 0 && measurements ? resolve() : reject(new Error(`Load generator exited with code ${code}`)))
  })
  await Promise.all(pending)
  return { ...measurements, updates: updateRecords }
}
