# 고객지원 검색 벤치마크

직접 구현과 패키지 소비 앱이 같은 고객 권한, 문서 수명주기, 상위 5개 근거 반환 계약을 만족하는지 검사하고, 한국어 질문 적중률과 HTTP 지연을 비교한다. [실측 비교표](results/short/result.md) · [개별 측정값](results/short/load-runs.json)

## 측정한 구현

A는 `direct.mjs`에 전용 SQL 테이블, 문서·리비전 관리, 워커와 검색을 구현한다. B는 이 저장소에서 빌드하고 별도 소비 앱에 실제 설치한 0.1.0 tarball을 `package-adapter.mjs`에서 로드한다. 두 앱은 동일한 Nest 애플리케이션 컨텍스트, HTTP 서버, 서버 측 Bearer 권한 매핑, Redis/BullMQ 큐 어댑터와 워커 동시성 2를 사용한다. 검색 DB 풀은 각각 최대 8개 연결이다. 권한 검사는 공통 핸들러에서 파생한 scope를 각 구현에 넘겨 수행한다. 직접 구현 담당자는 이 저장소와 요구사항을 열람할 수 있었다.

코드량은 각 방식 전용 파일과 공통 호스트에 포함된 전용 코드의 물리 줄 수를 합산한다. 최초 작성 구간은 에이전트가 전용 모듈을 작성해 구문 검사를 마칠 때까지 본 시계 시간이다. 공통 작업, 통합, 수동 리뷰를 포함하는 개발자 인시는 별도 실험이 필요하다. [비용 계측 범위](results/short/implementation-cost.json)

## 재실행

저장소 루트에서 `.nvmrc`의 Node.js 24.23.0을 사용한다. Compose 파일은 PostgreSQL 16에 pgvector를 포함하고 Redis 7을 띄운다. DB 사용자는 벤치마크용 데이터베이스를 생성할 수 있어야 한다.

```sh
npm ci
mkdir -p benchmark/.runtime/consumer
npm pack --pack-destination benchmark/.runtime
npm install --prefix benchmark/.runtime/consumer --legacy-peer-deps --no-audit --no-fund --ignore-scripts ./benchmark/.runtime/nestarc-rag-0.1.0.tgz
docker compose -p nestarc-support-bench -f test/compose.yml up -d --wait
```

CPU에서 실제 다국어 E5-small 모델을 실행한다. Python 3.11 이상이 필요하다. `e5_worker.py`가 모델과 토크나이저의 SHA-256을 검사하고 E5 질의·본문 접두사를 적용한다. 이 실행의 모델과 토크나이저는 고정 리비전에서 받았다. [모델 파일](https://huggingface.co/Xenova/multilingual-e5-small/tree/761b726dd34fb83930e26aab4e9ac3899aa1fa78)

```sh
python3 -m venv benchmark/.runtime/e5-venv
benchmark/.runtime/e5-venv/bin/pip install onnxruntime==1.23.2 tokenizers==0.22.1 numpy==2.3.5
export BENCH_MODEL_PYTHON="$PWD/benchmark/.runtime/e5-venv/bin/python"
export BENCH_MODEL_DIR="$PWD/benchmark/.runtime/e5-model"
mkdir -p "$BENCH_MODEL_DIR"
model_base='https://huggingface.co/Xenova/multilingual-e5-small/resolve/761b726dd34fb83930e26aab4e9ac3899aa1fa78'
curl --fail --location "$model_base/onnx/model_quantized.onnx" --output "$BENCH_MODEL_DIR/model_quantized.onnx"
curl --fail --location "$model_base/tokenizer.json" --output "$BENCH_MODEL_DIR/tokenizer.json"
```

다음 예시는 실측 자료를 보존하고 새 디렉터리에 결과를 만든다. `implementation-cost.json`은 이 소스 버전을 처음 작성한 기록이므로 구현을 변경하면 새 범위와 비용을 기록한다. 환경변수 `RAG_TEST_DATABASE_URL`, `RAG_TEST_REDIS_URL`로 기본 로컬 포트 55432와 56379를 변경할 수 있다. `BENCH_PG_CONTAINER`는 DB 컨테이너 CPU 누적 사용량도 수집할 때만 필요하다.

```sh
export BENCH_OUT="$PWD/benchmark/.runtime/rerun"
mkdir -p "$BENCH_OUT"
cp benchmark/results/short/implementation-cost.json "$BENCH_OUT/"
node benchmark/check.mjs "$BENCH_OUT/acceptance.json"
node benchmark/score.mjs "$BENCH_OUT/quality.json"
node benchmark/run.mjs
node benchmark/summarize.mjs "$BENCH_OUT"
docker compose -p nestarc-support-bench -f test/compose.yml down
```

검색 통계 마이그레이션을 검증할 때는 위 절차에서 부하 실행 명령을 `node benchmark/run.mjs --representative`로 바꾼다. 10만 구절에서 실제 임베딩으로 초당 20건을 보내며, 검색 단독과 분당 30건 개정 병행을 직접 구현과 패키지 각각 한 회씩 측정한다. 회차마다 120초 예열 후 300초를 기록한다. `--full --representative`는 같은 두 조건을 다섯 회씩 반복한다. 패키지의 스냅샷을 만든 직후 버전의 모델·차원과 구절의 실제 차원 통계가 채워졌는지 확인하고 `planner-statistics.json`에 기록한다.

PostgreSQL 병렬 검색의 공유 메모리 영향을 비교할 때는 기본 64MiB로 첫 실행을 마치고 테스트 컨테이너를 종료한다. 두 번째 실행에서는 Compose 명령에 `-f test/compose.yml -f benchmark/compose.shm.yml`을 함께 지정한다. 이 설정은 테스트용 PostgreSQL의 `/dev/shm` 한도를 256MiB로 지정한다. 결과는 각각 다른 `BENCH_OUT`에 기록한다.

## 표를 읽는 방법

- 품질 평가는 검색 전에 고정한 한국어 정책과 정답 구절을 사용한다. `quality-fixture.json`에 원문·권한·정답 범위가, `quality.json`에 매 질문의 실제 검색 결과가 있다. 같은 개정판의 최소 근거 범위를 완전히 포함하는 구절이 있을 때 적중이다. 답이 없는 질문, 빈 권한, 복합 질문을 나눠 집계한다.
- 부하용 DB는 20개 고객사에 128종의 한국어 본문과 벡터를 반복 배치한다. 독립 원본 ID를 가진 문서 하나가 활성 구절 하나이며 가장 큰 고객사가 절반을 차지한다. 검색 순위 평가에는 별도 품질 코퍼스를 사용한다. 각 회차는 같은 기준 DB의 물리 복제본과 새 큐에서 시작한다. `snapshots.json`의 해시와 그룹별 활성 구절 수로 A/B 일치를 확인한다.
- 단축 프로필은 워밍업 3초 후 12초를 측정하고 조건별로 A/B를 각각 3회 실행한다. 회차별로 실행 순서를 바꾼다. 1만·10만 구절에 벡터 재생으로 초당 5·20·50개 요청을 보낸다. 실제 모델 검색은 두 규모에서 초당 20개로 측정한다. 10만에서는 2초마다 문서 하나를 개정하는 부하도 벡터 재생과 실제 모델로 각각 실행한다. `node benchmark/run.mjs --full`은 설계서의 120초 워밍업·300초 측정·5회 반복을 사용한다.
- 검색 지연은 별도 스레드에서 HTTP 요청을 시작한 시점부터 본문 전체를 수신할 때까지다. 실시간 모드에서는 384차원 임베딩을 매 요청마다 새로 계산한다. 벡터 재생 모드에서는 동일 모델의 미리 계산한 질의 벡터를 전달한다. 각 성공 요청의 임베딩·DB 풀 대기·SQL 지연과 예정·실제 발송 간격을 `raw/*.jsonl.gz`에 남긴다. 인덱싱 대기 시간, 갱신 건수와 오류도 `load-runs.json`에 있다.
- p95는 성공 요청 기준이다. 오류·타임아웃·미발송 수를 같은 조건에서 함께 읽는다. 보고서의 지연은 회차별 p95의 중앙값, B/A는 같은 회차의 지연 비율 중앙값이다. 포화된 조건에서는 빠르게 끝난 요청이 성공 p95에 더 많이 남을 수 있다.
