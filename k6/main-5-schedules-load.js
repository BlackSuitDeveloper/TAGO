import http from 'k6/http';
import { check, sleep } from 'k6';
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';
import { Counter } from 'k6/metrics';

// ============================================================================
// 시나리오 E: 메인페이지 실제 최근접 5개 열차 3분 체류형 동시 부하 테스트
// - GET /api/v1/schedule?upcoming=true&size=5 로 조회한 실제 5개 열차에 N명 동시 진입
// - 페이지 진입 후 더미 유저들이 최대 ~3분(30~170초) 동안 자연스럽게 체류하며 행동
//   (체류 중 20초마다 큐 상태 폴링으로 유령 토큰 방지 -> 실제 사용자 대기열 체험 가능!)
// - 행동 패턴 비율 (80% / 10% / 5% / 5%):
//   * 80%: 좌석 탐색·결제창 체류(30~170초) -> 결제 성공(approved) 후 이탈
//   * 10%: 각 열차의 1개 인기 좌석(1호차 1A) 동시 경합 -> 승자 결제, 패자(409) 이탈
//   *  5%: 체류(40~150초) -> 결제 실패(mockResult='FAIL', declined)
//   *  5%: 결제 시도 중 체류(30~150초) -> 브라우저 종료(POST /reservation/leave)
// ============================================================================

const BASE_URL = __ENV.BASE_URL || 'http://host.docker.internal:80';
const JWT_SECRET = __ENV.JWT_SECRET || '';
const VUS = Number(__ENV.VUS || '300');
const MAX_POLL_SECONDS = 240;

const ePayApproved = new Counter('e_pay_approved');
const eRaceWin = new Counter('e_race_win');
const eRaceConflict = new Counter('e_race_conflict');
const ePayFailed = new Counter('e_pay_failed_declined');
const eBrowserClosed = new Counter('e_browser_closed_leave');
const eErrors5xx = new Counter('e_5xx_errors');

export const options = {
  scenarios: {
    main_5_schedules_3min_stay: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: '6m',
    },
  },
  thresholds: {
    e_5xx_errors: ['count==0'],
    e_pay_approved: ['count>=1'],
  },
};

function createJwt(memberId) {
  const header = encoding.b64encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'rawurl');
  const now = Math.floor(Date.now() / 1000) - 60; // PC-AWS 시계 오차 방지
  const payload = encoding.b64encode(
    JSON.stringify({ sub: memberId, role: 'USER', iat: now, exp: now + 3660 }),
    'rawurl'
  );
  const signingInput = `${header}.${payload}`;
  const signature = crypto.hmac('sha256', JWT_SECRET, signingInput, 'base64rawurl');
  return `${signingInput}.${signature}`;
}

// 체류 중 유령 토큰으로 정리되지 않도록 20초마다 큐 상태를 확인하며 대기
function stayWithHeartbeat(totalSeconds, queueToken, authHeaders) {
  let remaining = Math.max(0, Math.round(totalSeconds));
  while (remaining > 0) {
    const chunk = Math.min(20, remaining);
    sleep(chunk);
    remaining -= chunk;
    if (remaining > 0 && queueToken) {
      http.get(`${BASE_URL}/api/v1/queue/${queueToken}`, {
        headers: authHeaders,
        tags: { name: '2b. GET /api/v1/queue/:token (heartbeat)' },
      });
    }
  }
}

// 열차별 고유 좌석 (5~18호차 일반실 1A~14D = 열차당 784석, 5개 열차 총 3,920석)
function uniqueSeatForTrainSlot(slotIdx) {
  const cols = ['A', 'B', 'C', 'D'];
  const idx = slotIdx % 784;
  const carNo = 5 + Math.floor(idx / 56);
  const row = 1 + Math.floor((idx % 56) / 4);
  const col = cols[idx % 4];
  return { carNo, seatNo: `${row}${col}` };
}

// 80% 결제 성공 / 10% 1A 경합 / 5% 결제 실패 / 5% 브라우저 종료
function classifyPattern(vu) {
  const bucket = (vu - 1) % 20;
  if (bucket < 16) return 'PAY_OK';        // 0..15 -> 80%
  if (bucket < 18) return 'SEAT_RACE';     // 16,17 -> 10%
  if (bucket === 18) return 'PAY_FAIL';    // 18    -> 5%
  return 'BROWSER_CLOSE';                  // 19    -> 5%
}

export function setup() {
  const res = http.get(`${BASE_URL}/api/v1/schedule?upcoming=true&size=5`);
  if (res.status !== 200) {
    throw new Error(`메인 일정 5개 조회 실패 (HTTP ${res.status}): ${res.body}`);
  }
  const list = (res.json().data || []).slice(0, 5);
  if (list.length === 0) {
    throw new Error('메인페이지에 표시할 출발 전 열차 일정이 없습니다.');
  }

  const schedules = list.map((s) => ({
    scheduleSeq: s.scheduleSeq,
    trainNo: s.trainNo,
    dep: s.depStationName || s.depPlaceName,
    arr: s.arrStationName || s.arrPlaceName,
    depTime: s.depPlandTime,
    unitPrice: (s.standardPrice && s.standardPrice > 0) ? s.standardPrice : 54400,
  }));

  console.log(`[SETUP 완료] 시나리오 E (3분 체류형): 총 ${VUS}명 -> 메인 최근접 ${schedules.length}개 열차 동시 진입`);
  schedules.forEach((s, i) => {
    console.log(`  [${i + 1}] scheduleSeq=${s.scheduleSeq} | KTX ${s.trainNo} (${s.dep}->${s.arr}, ${s.depTime})`);
  });
  return { schedules };
}

export default function (data) {
  const schedules = data.schedules;
  const trainIdx = (__VU - 1) % schedules.length;
  const slotInTrain = Math.floor((__VU - 1) / schedules.length);
  const target = schedules[trainIdx];
  const scheduleSeq = target.scheduleSeq;

  const memberId = `k6_dummy_${__VU}`;
  const jwt = createJwt(memberId);
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${jwt}`,
  };

  // 1. N명 한꺼번에 5개 열차 대기열 동시 진입 (0~2초 미세 분산)
  sleep(Math.random() * 2);
  const qRes = http.post(
    `${BASE_URL}/api/v1/queue`,
    JSON.stringify({ scheduleSeq }),
    { headers: authHeaders, tags: { name: '1. POST /api/v1/queue' } }
  );
  if (qRes.status !== 201) {
    if (qRes.status >= 500) eErrors5xx.add(1);
    return;
  }

  const queueToken = qRes.json().data.queueToken;
  let admitted = qRes.json().data.isAvailable === true;

  for (let i = 0; i < MAX_POLL_SECONDS && !admitted; i++) {
    sleep(1);
    const rankRes = http.get(`${BASE_URL}/api/v1/queue/${queueToken}`, {
      headers: authHeaders,
      tags: { name: '2. GET /api/v1/queue/:token' },
    });
    if (rankRes.status >= 500) eErrors5xx.add(1);
    if (rankRes.status === 200 && rankRes.json().data.isAvailable === true) {
      admitted = true;
    }
  }
  if (!admitted) return;

  const holdHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${jwt}`,
    'X-Queue-Token': queueToken,
  };

  const pattern = classifyPattern(__VU);

  // ==========================================================================
  // 패턴: 10% — 각 열차의 단 1개 좌석(1호차 1A)을 두고 동시 경합
  // ==========================================================================
  if (pattern === 'SEAT_RACE') {
    // 좌석 선택 화면 진입 후 5~20초 뒤 1A 광클
    stayWithHeartbeat(5 + Math.random() * 15, queueToken, authHeaders);

    const holdRes = http.post(
      `${BASE_URL}/api/v1/reservation`,
      JSON.stringify({ scheduleSeq, seats: [{ carNo: 1, seatNo: '1A' }] }),
      { headers: holdHeaders, tags: { name: '3-RACE. POST /api/v1/reservation (1A)' } }
    );

    if (holdRes.status === 201) {
      eRaceWin.add(1);
      // 승자는 결제 화면에서 60~150초 체류 후 결제 완료
      stayWithHeartbeat(60 + Math.random() * 90, queueToken, authHeaders);
      const total = (holdRes.json().data && holdRes.json().data.totalPrice) || target.unitPrice;
      const payRes = http.post(
        `${BASE_URL}/api/v1/payment`,
        JSON.stringify({ payMethod: 'CARD', totalPrice: total, scheduleSeq }),
        {
          headers: { ...authHeaders, 'Idempotency-Key': `k6-idem-e-race-${scheduleSeq}-${__VU}-${Date.now()}` },
          tags: { name: '4-RACE. POST /api/v1/payment' },
        }
      );
      if (payRes.status >= 500) eErrors5xx.add(1);
      else if (payRes.status === 200) ePayApproved.add(1);
    } else if (holdRes.status === 409) {
      eRaceConflict.add(1);
      // 패자는 실패 확인 후 15~45초 머물다 이탈
      stayWithHeartbeat(15 + Math.random() * 30, queueToken, authHeaders);
      http.post(`${BASE_URL}/api/v1/reservation/leave?scheduleSeq=${scheduleSeq}`, null, {
        headers: { Authorization: `Bearer ${jwt}` },
        tags: { name: '4-RACE. POST /api/v1/reservation/leave' },
      });
    } else if (holdRes.status >= 500) {
      eErrors5xx.add(1);
    }

    check(holdRes, { '[10% RACE] 1A status 201 or 409': (r) => r.status === 201 || r.status === 409 });
    return;
  }

  // ==========================================================================
  // 나머지 90% (80% 결제 성공 / 5% 결제 실패 / 5% 브라우저 종료):
  // 좌석 선택 화면에서 20~90초 머물며 좌석 탐색 후 선점
  // ==========================================================================
  stayWithHeartbeat(20 + Math.random() * 70, queueToken, authHeaders);

  const seat = uniqueSeatForTrainSlot(slotInTrain);
  const holdRes = http.post(
    `${BASE_URL}/api/v1/reservation`,
    JSON.stringify({ scheduleSeq, seats: [seat] }),
    { headers: holdHeaders, tags: { name: `3-${pattern}. POST /api/v1/reservation` } }
  );
  if (holdRes.status !== 201) {
    if (holdRes.status >= 500) eErrors5xx.add(1);
    return;
  }

  // 패턴: 5% — 결제 시도 중 30~90초 고민하다 브라우저 종료 (sendBeacon -> leave)
  if (pattern === 'BROWSER_CLOSE') {
    stayWithHeartbeat(30 + Math.random() * 60, queueToken, authHeaders);
    const leaveRes = http.post(
      `${BASE_URL}/api/v1/reservation/leave?scheduleSeq=${scheduleSeq}`,
      null,
      { headers: { Authorization: `Bearer ${jwt}` }, tags: { name: '4-CLOSE. POST /api/v1/reservation/leave' } }
    );
    if (leaveRes.status >= 500) eErrors5xx.add(1);
    else if (leaveRes.status === 200) eBrowserClosed.add(1);
    return;
  }

  const total = (holdRes.json().data && holdRes.json().data.totalPrice) || target.unitPrice;
  const idemKey = `k6-idem-e-${scheduleSeq}-${__VU}-${Date.now()}`;

  // 패턴: 5% — 결제 화면에서 30~80초 체류 후 결제 실패 (mockResult='FAIL')
  if (pattern === 'PAY_FAIL') {
    stayWithHeartbeat(30 + Math.random() * 50, queueToken, authHeaders);
    const failRes = http.post(
      `${BASE_URL}/api/v1/payment`,
      JSON.stringify({ payMethod: 'CARD', totalPrice: total, scheduleSeq, mockResult: 'FAIL' }),
      { headers: { ...authHeaders, 'Idempotency-Key': idemKey }, tags: { name: '4-FAIL. POST /api/v1/payment' } }
    );
    if (failRes.status >= 500) eErrors5xx.add(1);
    else if (failRes.status >= 400 && failRes.status < 500) ePayFailed.add(1);
    check(failRes, { '[5% FAIL] declined cleanly (4xx)': (r) => r.status >= 400 && r.status < 500 });
    return;
  }

  // 패턴: 80% — 결제 화면에서 30~90초 체류 후 결제 성공 및 이탈 (총 체류 약 1~3분)
  stayWithHeartbeat(30 + Math.random() * 60, queueToken, authHeaders);
  const payRes = http.post(
    `${BASE_URL}/api/v1/payment`,
    JSON.stringify({ payMethod: 'CARD', totalPrice: total, scheduleSeq }),
    { headers: { ...authHeaders, 'Idempotency-Key': idemKey }, tags: { name: '4-OK. POST /api/v1/payment' } }
  );
  if (payRes.status >= 500) {
    eErrors5xx.add(1);
    return;
  }
  if (check(payRes, { '[80% OK] payment approved (200)': (r) => r.status === 200 })) {
    ePayApproved.add(1);
  }
}
