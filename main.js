const { app, BrowserWindow, shell, ipcMain, net, dialog, Notification, session: electronSession, clipboard, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── 통합 로그 기록 (2026-07-14 명칭 정리: 실제로는 INFO/WARN/ERROR 전부 기록됨) ──
// 로그 파일: userData/error_log.txt (파일명·IPC 채널명은 기존 그대로 유지,
// 사용자에게 보이는 UI 라벨만 "로그 기록"으로 정리함 — [[log-naming-cleanup]])
let LOG_FILE = null;

function getLogFile() {
  if (!LOG_FILE) {
    LOG_FILE = path.join(app.getPath('userData'), 'error_log.txt');
  }
  return LOG_FILE;
}

// ── 자동화 루프 전용 로그 (2026-07-05 신규) ──────────────────
// 오류 로그와는 별도 파일에 LOOP 컨텍스트만 함께 기록 — 시스템 탭에서
// "자동화 루프 로그"로 따로 열람할 수 있게 하기 위함(전체 로그에 섞이면
// 나중에 "왜 이렇게 발행했지" 추적이 번거로움).
let LOOP_LOG_FILE = null;

function getLoopLogFile() {
  if (!LOOP_LOG_FILE) {
    LOOP_LOG_FILE = path.join(app.getPath('userData'), 'automation_loop_log.txt');
  }
  return LOOP_LOG_FILE;
}

// ── 오류 전용 로그 (2026-07-14 신규) ──────────────────────────
// 기존 "오류 로그"라는 이름의 파일은 사실 INFO/WARN/ERROR가 전부 섞인
// 전체 로그였음(사용자 지적으로 확인). 이름은 "로그 기록"으로 정리하고,
// 진짜 ERROR 레벨만 모으는 파일을 이 아래에 새로 둔다 — LOOP 전용 로그와
// 동일한 "조건부 이중 기록" 패턴을 재사용.
let ERROR_ONLY_LOG_FILE = null;

function getErrorOnlyLogFile() {
  if (!ERROR_ONLY_LOG_FILE) {
    ERROR_ONLY_LOG_FILE = path.join(app.getPath('userData'), 'error_only_log.txt');
  }
  return ERROR_ONLY_LOG_FILE;
}

function writeLog(level, context, message, detail = '') {
  try {
    // 로컬 시간 (한국 시간대 자동 반영)
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())} ` +
               `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const detailStr = detail ? `\n    ${String(detail).split('\n').join('\n    ')}` : '';
    const line = `[${ts}] [${level.padEnd(5)}] [${context}] ${message}${detailStr}\n`;
    // 최신 로그가 상단에 오도록 파일 맨 앞에 기록
    const file = getLogFile();
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    fs.writeFileSync(file, line + existing, 'utf8');

    // LOOP 컨텍스트는 전용 로그 파일에도 동일하게 기록
    if (context === 'LOOP') {
      const loopFile = getLoopLogFile();
      const loopExisting = fs.existsSync(loopFile) ? fs.readFileSync(loopFile, 'utf8') : '';
      fs.writeFileSync(loopFile, line + loopExisting, 'utf8');
    }

    // ERROR 레벨은 오류 전용 로그 파일에도 동일하게 기록 (2026-07-14 신규)
    if (level === 'ERROR') {
      const errFile = getErrorOnlyLogFile();
      const errExisting = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : '';
      fs.writeFileSync(errFile, line + errExisting, 'utf8');
    }
  } catch { /* 로그 쓰기 실패는 무시 */ }
}

// 전역 예외 캐치
process.on('uncaughtException',  (err) => writeLog('ERROR', 'PROCESS', 'UncaughtException', err.stack || err.message));
process.on('unhandledRejection', (reason) => writeLog('ERROR', 'PROCESS', 'UnhandledRejection', String(reason)));

// ── electron-store (설정 영속화) ─────────────────────────────
let _store = null;
function getStore() {
  if (_store) return _store;
  const { default: Store } = require('electron-store');
  _store = new Store();
  return _store;
}

const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;

// ── Firebase 원격 로그 (문의하기 + 라이선스 활성화 기록, 2026-07-14 신규) ──
// Realtime Database REST API에 직접 PUT/POST하는 방식 — firebase npm 패키지를
// 추가하지 않아 크로스 플랫폼 빌드에 영향 없음(기존 AI 호출과 동일하게
// Electron net 모듈만 재사용). apiKey는 클라이언트 공개 식별자일 뿐이라
// 비밀값이 아니며, 실제 접근 제어는 Realtime Database 보안 규칙에서 처리한다
// (쓰기 전용, 읽기는 콘솔 로그인 상태에서만 규칙과 무관하게 항상 가능).
const FIREBASE_DB_URL = 'https://naver-blog-automation-4d9d6-default-rtdb.asia-southeast1.firebasedatabase.app';

// 콘솔에서 읽기 쉬운 "YYYY-MM-DD HH:mm:ss" 형태로 변환 (writeLog()의 로컬
// 시간 포맷과 동일한 방식) — 파이어베이스에는 유닉스 타임스탬프(ms) 대신
// 이 문자열을 저장해 콘솔에서 바로 읽을 수 있게 한다. 정렬 순서는 파이어베이스
// push 키 자체가 이미 시간순으로 생성되므로 원본 숫자값 없이도 유지된다.
function formatKoreanTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ` +
         `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// 실패해도 앱 동작에 영향이 없어야 하므로 절대 throw하지 않고 항상
// { success, error? }를 resolve한다 — 호출부에서 await는 하되 실패를
// 신경 쓸 필요 없게(오프라인이어도 라이선스 검증/앱 실행 자체는 계속됨).
// method: 'POST'(push, 자동 생성 키로 계속 추가) 또는 'PUT'(지정한 경로에
// 그대로 저장/덮어쓰기 — 2026-07-14 신규, activations를 라이선스ID/기기ID로
// 묶어서 보여주기 위해 추가).
function firebasePush(path, data, method = 'POST') {
  return new Promise((resolve) => {
    try {
      const body = JSON.stringify(data);
      // 2026-07-20: 경로 이름을 한글로 바꾸면서(라이선스발급/기기활성화 등)
      // 비ASCII 문자가 URL에 그대로 들어가게 됨 — Node의 URL 클래스로 감싸서
      // 퍼센트 인코딩을 확실히 적용한 뒤 net.request에 넘긴다.
      const url = new URL(`${FIREBASE_DB_URL}/${path}.json`);
      const req = net.request({ method, url: url.href });
      req.setHeader('Content-Type', 'application/json');
      let respBody = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { respBody += chunk.toString(); });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ success: true });
          } else {
            writeLog('WARN', 'FIREBASE', `${path} 전송 실패 HTTP ${res.statusCode}`, respBody.slice(0, 200));
            resolve({ success: false, error: `HTTP ${res.statusCode}` });
          }
        });
      });
      req.on('error', (err) => {
        writeLog('WARN', 'FIREBASE', `${path} 전송 네트워크 오류`, err.message);
        resolve({ success: false, error: err.message });
      });
      req.write(body);
      req.end();
    } catch (err) {
      writeLog('WARN', 'FIREBASE', `${path} 전송 예외`, err.message);
      resolve({ success: false, error: err.message });
    }
  });
}

// Realtime Database 키에 못 쓰는 문자(. # $ [ ] /)를 방어적으로 치환 —
// licenseId는 발급 도구에서 사용자가 자유 텍스트로 입력할 수도 있어 필요.
function sanitizeFirebaseKey(str) {
  return String(str || '').replace(/[.#$\[\]/]/g, '_');
}

// 2026-07-20 신규: 기기활성화를 파이어베이스로 전송한 뒤 "성공" 여부를 로컬에
// 남겨두기 위한 헬퍼. 실패(네트워크 오류, 배포 전환기의 일시적 규칙/경로
// 불일치 등)했을 때 다음 라이선스 확인 시점에 자동으로 재시도할 수 있게
// syncedHwids 배열을 갱신한다. 저장 시점 사이에 다른 값이 바뀌었을 수 있어
// 클로저로 캡처한 값이 아니라 항상 store에서 다시 읽어와 반영한다.
function markHwidSynced(licenseId, hwid) {
  try {
    const store = getStore();
    const cur = store.get('settings._licenseActivation', null);
    if (!cur || cur.licenseId !== licenseId) return;
    const synced = Array.isArray(cur.syncedHwids) ? cur.syncedHwids : [];
    if (!synced.includes(hwid)) {
      store.set('settings._licenseActivation', { ...cur, syncedHwids: [...synced, hwid] });
    }
  } catch (e) {
    writeLog('WARN', 'LICENSE', '파이어베이스 동기화 상태 저장 중 오류', e.message);
  }
}

// 읽기 전용 GET — /blocked 확인용(2026-07-14 신규). 이 경로는 보안 규칙에서
// 누구나 읽을 수 있게(.read:true) 열어둘 예정이라 인증 없이 조회 가능.
// firebasePush와 마찬가지로 절대 throw하지 않고, 실패 시 null을 resolve —
// 호출부에서 "확인 실패 = 차단 아님(통과)"으로 처리하기 위함.
function firebaseGet(path) {
  return new Promise((resolve) => {
    try {
      const url = new URL(`${FIREBASE_DB_URL}/${path}.json`);
      const req = net.request({ method: 'GET', url: url.href });
      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { resolve(JSON.parse(body)); } catch { resolve(null); }
          } else {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.end();
    } catch {
      resolve(null);
    }
  });
}

// 차단 여부 확인 — 5분 캐시(getTierLimits의 _tierLimitsCache와 동일한 이유:
// 매 발행/체크마다 네트워크 왕복이 생기면 유료 사용자 경험이 나빠짐).
// 네트워크 실패/오프라인이면 "차단 아님"으로 통과시킨다(fail-open) — 이
// 세션 내내 유지해 온 원칙과 동일하게, 오프라인 때문에 정상 결제 고객이
// 막히는 일은 없어야 한다는 판단. 대신 signature+HWID 검증(오프라인에서도
// 항상 동작)이 여전히 1차 방어선이고, 이 차단 기능은 "온라인일 때 추가로
// 걸러내는" 보조 장치로 취급한다.
let _blockedCache = new Map(); // licenseId -> { value, ts }
const BLOCKED_CACHE_TTL_MS = 5 * 60 * 1000;

async function checkLicenseBlocked(licenseId) {
  if (!licenseId) return false;
  const now = Date.now();
  const cached = _blockedCache.get(licenseId);
  if (cached && (now - cached.ts) < BLOCKED_CACHE_TTL_MS) return cached.value;
  const data = await firebaseGet(`차단목록/${sanitizeFirebaseKey(licenseId)}`);
  const blocked = !!(data && data['차단']);
  _blockedCache.set(licenseId, { value: blocked, ts: now });
  return blocked;
}

// 문의하기 — 사용자가 입력한 문의 내용 + 최근 오류 로그(최대 50줄)를 함께
// /inquiries에 전송. 오류 로그는 파일 전체가 아니라 최근 항목만 잘라 보내
// 전송량과 노출 범위를 최소화한다.
async function sendInquiry(message) {
  try {
    const errFile = getErrorOnlyLogFile();
    const errorLogTail = fs.existsSync(errFile)
      ? fs.readFileSync(errFile, 'utf8').split('\n').slice(0, 50).join('\n')
      : '';
    const license = await getLicenseStatus();
    const payload = {
      '시각': formatKoreanTimestamp(),
      '문의내용': String(message || '').slice(0, 5000),
      '오류로그': errorLogTail.slice(0, 20000),
      '라이선스ID': license.licenseId || null,
      '이메일': license.userEmail || null,
      '등급': license.tier || 'standard',
      '앱버전': app.getVersion(),
      '플랫폼': process.platform,
    };
    const result = await firebasePush('문의내역', payload);
    if (result.success) writeLog('INFO', 'INQUIRY', '문의 전송 완료');
    return result;
  } catch (err) {
    writeLog('WARN', 'INQUIRY', '문의 전송 처리 중 오류', err.message);
    return { success: false, error: err.message };
  }
}

// ── 라이선스 (오프라인 서명 키, 2026-07-04 신규 / 2026-07-13 HWID+시간방어 추가) ─
// license/licenseCore.js: 공개키 내장 검증 모듈 (개인키는 포함되어 있지 않음,
// 발급은 tools/generate-license.js로 개발자가 직접 수행)
const { verifyLicenseKey, getHardwareId } = require('./license/licenseCore');
const { checkTimeIntegrity } = require('./license/timeGuard');

// 2026-07-13: 키가 있는데 문제(서명무효/만료/기기불일치/시간조작)가 있을
// 때만 실행을 차단하기로 함(키가 아예 없으면 지금처럼 스탠다드로 계속
// 동작 — 이 분기는 그대로 유지). HWID는 "첫 실행 자동 등록" 방식 —
// 발급 시점에 미리 박아넣지 않고, 이 키가 이 기기에서 처음 적용되는
// 순간의 HWID를 electron-store에 저장해두고 이후 대조한다. isDev(개발
// 모드)에서는 실수로 개발자 본인이 막히는 것을 막기 위해 devBypass를
// 함께 반환해 렌더러가 차단 화면을 건너뛸 수 있게 한다.
async function getLicenseStatus() {
  const store = getStore();
  const key = store.get('settings.licenseKey', '');
  if (!key) {
    return {
      hasKey: false, valid: true, expired: false,
      tier: 'standard', maxDevices: 1,
      expiresAt: null, issuedAt: null, licenseId: null,
      userEmail: null, daysRemaining: null, reason: null,
      hwidMismatch: false, timeTampered: false, devBypass: isDev,
    };
  }

  const result = verifyLicenseKey(key);
  if (!result.valid) {
    // 서명 자체가 무효거나(위조/손상) 순수 날짜 비교로 이미 만료된 경우 —
    // HWID/시간조작 검사를 더 할 필요 없이 바로 반환.
    return {
      hasKey: true, ...result, tier: result.tier || 'standard',
      hwidMismatch: false, timeTampered: false, devBypass: isDev,
    };
  }

  // 서명은 유효 — HWID 대조(첫 등록 시 자동 저장, maxDevices까지 다중 기기
  // 허용 — 2026-07-13 수정: 원래 기기 1대만 저장하던 것을 배열로 바꿔
  // maxDevices 값만큼 여러 대에서 같은 키를 쓸 수 있게 함) + 시간조작
  // 검사를 추가로 수행.
  let hwidMismatch = false;
  try {
    const myHwid = getHardwareId();
    const activation = store.get('settings._licenseActivation', null);
    const maxDevices = Number.isFinite(result.maxDevices) ? result.maxDevices : 1;

    // 2026-07-20 신규: 파이어베이스 기기활성화 전송이 실패해도(네트워크 문제,
    // 배포 전환기의 일시적 규칙/경로 불일치 등) 조용히 무시만 하던 것을 보완 —
    // 성공 여부를 markHwidSynced()로 로컬에 남기고, 아래에서 아직 동기화
    // 안 된 기기가 있으면 매 실행마다 다시 시도한다. PUT 방식이라 여러 번
    // 다시 보내도 데이터가 꼬이지 않는다.
    const pushDeviceActivation = (licenseId, hwid, eventLabel) => {
      firebasePush(
        `라이선스발급/${sanitizeFirebaseKey(licenseId)}/기기활성화/${sanitizeFirebaseKey(hwid)}`,
        {
          '시각': formatKoreanTimestamp(), '이메일': result.userEmail || null,
          '등급': result.tier, '앱버전': app.getVersion(), '플랫폼': process.platform,
          '이벤트': eventLabel,
        },
        'PUT'
      ).then((res) => {
        if (res && res.success) markHwidSynced(licenseId, hwid);
      });
    };

    if (result.licenseId) {
      if (!activation || activation.licenseId !== result.licenseId) {
        // 이 licenseId를 이 기기에서 처음 보는 경우 — 첫 번째 자리로 자동 등록
        store.set('settings._licenseActivation', { licenseId: result.licenseId, hwids: [myHwid], syncedHwids: [] });
        // 2026-07-14 신규: 활성화 이벤트를 파이어베이스에도 기록(실패해도 무시,
        // await 안 함 — 오프라인이어도 라이선스 검증 자체는 계속 진행돼야 함)
        pushDeviceActivation(result.licenseId, myHwid, '최초활성화');
      } else {
        const hwids = Array.isArray(activation.hwids) ? activation.hwids : (activation.hwid ? [activation.hwid] : []);
        const syncedHwids = Array.isArray(activation.syncedHwids) ? activation.syncedHwids : [];
        if (!hwids.includes(myHwid)) {
          if (hwids.length < maxDevices) {
            // 아직 정원이 남아있으면 이 기기를 새 자리로 등록
            store.set('settings._licenseActivation', { licenseId: activation.licenseId, hwids: [...hwids, myHwid], syncedHwids });
            pushDeviceActivation(activation.licenseId, myHwid, '신규기기등록');
          } else {
            // 이미 maxDevices만큼 다 등록된 상태에서 등록 안 된 새 기기 — 차단
            hwidMismatch = true;
          }
        } else if (!syncedHwids.includes(myHwid)) {
          // 2026-07-20 신규: 로컬엔 이미 등록되어 있지만 파이어베이스 전송이
          // 이전에 실패해 기록이 안 남은 경우 — 매 실행마다 재시도.
          pushDeviceActivation(activation.licenseId, myHwid, '재전송');
        }
        // hwids.includes(myHwid) && syncedHwids.includes(myHwid)면 이미 등록/동기화 완료 — 통과
      }
    }
  } catch (e) {
    writeLog('WARN', 'LICENSE', 'HWID 대조 중 오류 — 이번 실행은 통과 처리', e.message);
  }

  let timeTampered = false;
  let finalExpired = result.expired;
  try {
    const timeCheck = await checkTimeIntegrity(store, result.expiresAt);
    timeTampered = timeCheck.tampered;
    finalExpired = result.expired || timeCheck.effectiveExpired;
  } catch (e) {
    writeLog('WARN', 'LICENSE', '시간조작 검사 중 오류 — 이번 실행은 통과 처리', e.message);
  }

  // 2026-07-14 신규 — 원격 차단(환불/부정사용 대응) 확인. 실패해도(오프라인
  // 등) false로 통과 처리되므로 위 시간조작 검사와 동일한 성격의 "보조" 체크.
  let blocked = false;
  try {
    blocked = await checkLicenseBlocked(result.licenseId);
  } catch (e) {
    writeLog('WARN', 'LICENSE', '원격 차단 확인 중 오류 — 이번 실행은 통과 처리', e.message);
  }

  const valid = !finalExpired && !hwidMismatch && !timeTampered && !blocked;
  let reason = null;
  if (blocked) reason = '환불 처리되었거나 부정 사용으로 차단된 라이선스입니다';
  else if (hwidMismatch) reason = '등록 가능한 기기 대수를 초과했습니다';
  else if (timeTampered) reason = '시스템 시간 조작이 감지되었습니다';
  else if (finalExpired) reason = '라이선스 기간 만료';

  return {
    hasKey: true,
    valid,
    expired: finalExpired,
    tier: result.tier || 'standard',
    maxDevices: result.maxDevices,
    expiresAt: result.expiresAt,
    issuedAt: result.issuedAt,
    licenseId: result.licenseId,
    userEmail: result.userEmail || null,
    daysRemaining: result.daysRemaining,
    hwidMismatch,
    timeTampered,
    blocked,
    devBypass: isDev,
    reason,
  };
}

// ── 등급별 사용 제한 (Phase 2, 2026-07-14 신규) ────────────────
// getLicenseStatus()의 tier를 실제 기능 차단으로 연결하는 중앙 모듈.
// 스탠다드/프리미엄 등급별 제한값을 한 곳에서 정의해, main.js 곳곳의
// IPC 핸들러가 이 함수 하나만 호출하면 되도록 한다(값이 여러 곳에
// 흩어져 있으면 나중에 등급 정책이 바뀔 때 일부만 고쳐지는 사고가
// 나기 쉬움).
//
// 등급 판정 기준: 키가 없거나(hasKey:false) 유효하지 않으면(valid:false —
// 만료/기기초과/시간조작 등) 무조건 'standard'로 취급한다. 프리미엄
// 라이선스가 만료된 경우에도 프리미엄 기능이 계속 열려있으면 안 되기
// 때문 — hasKey 여부와 무관하게 valid && tier==='premium'일 때만 프리미엄.
//
// 캐시: getLicenseStatus()는 유효한 키가 있을 때 온라인 시간조작 검사
// (checkTimeIntegrity)를 포함해 최대 ~2초까지 걸릴 수 있다. 즉시발행처럼
// 사용자가 클릭할 때마다 이 함수를 호출하는 지점에서 매번 2초씩 걸리면
// 유료 사용자 경험이 나빠지므로, 짧은 TTL로 캐시해 반복 호출 비용을
// 줄인다. 라이선스 키를 새로 적용/해제하는 시점(license:set)에는
// invalidateTierLimitsCache()로 캐시를 즉시 무효화해 새 등급이 바로
// 반영되게 한다.
let _tierLimitsCache = { value: null, ts: 0 };
const TIER_LIMITS_CACHE_TTL_MS = 5 * 60 * 1000; // 5분

function invalidateTierLimitsCache() {
  _tierLimitsCache = { value: null, ts: 0 };
}

// 하루 최대 발행 횟수 계산 — 스탠다드는 10회 고정(사용자 설정 무시).
// 프리미엄은 settings.maxDailyPosts에 저장된 숫자를 상한으로 쓰되, 값이
// 0이거나(기본값) 비어있으면 무제한으로 취급한다(2026-07-14: 별도
// "무제한" 체크박스를 없애고 값 자체로만 표현하도록 단순화 — 사용자 판단:
// 프리미엄은 원래 기본이 무제한이라 토글이 불필요했음).
function computeMaxDailyPosts(isPremium, store) {
  if (!isPremium) return 10;
  const n = Number(store.get('settings.maxDailyPosts', 0));
  return Number.isFinite(n) && n > 0 ? n : Infinity;
}

// ── 일일 최대 발행 체크 — 계정별 + 3단계 정책 (2026-07-23 재설계) ──
// 이전에는 프로그램 전체(모든 계정 합산) 기준으로 카운트했으나, 사용자
// 요청으로 "계정 1개당" 별도로 카운트하도록 변경(accountId로 필터).
// 정책도 3단으로 정리:
//  - 스탠다드: 초과 시 실제로 차단(기존 동작 유지, "지금 뜨는 차단 기능은
//    스탠다드에서만 작동해야 한다"는 요청)
//  - 프리미엄: 초과해도 차단하지 않고 경고 메시지만 반환 — 본인이 직접
//    설정한 숫자이므로 강제로 막을 필요는 없다는 사용자 판단.
//  - 개발자 버전: 등급 판정 결과(tierLimits.isPremium)에 기대지 않고
//    isDev 플래그를 직접 확인해 무조건 통과시킨다 — "개발" 토글이 선택된
//    상태에서도 실제로 표준 10회 제한에 걸리는 사고가 있었는데, 정확한
//    원인을 100% 특정하지 못했으므로 등급 계산 결과와 무관하게 확실히
//    뚫려있도록 독립적인 안전장치로 둔다.
async function checkDailyPostLimit(accountId, tierLimits) {
  const { getDB } = require('./src/db');
  const db = getDB();
  const todayStr = new Date().toISOString().slice(0, 10);
  const maxDailyPosts = tierLimits.maxDailyPosts;
  const todayCount = db.prepare(
    "SELECT COUNT(*) as cnt FROM posts WHERE status IN ('publishing','published') AND DATE(published_at) = ? AND account_id = ?"
  ).get(todayStr, accountId)?.cnt || 0;
  if (todayCount < maxDailyPosts) {
    return { blocked: false, warning: null, todayCount, maxDailyPosts };
  }
  if (isDev) {
    return {
      blocked: false,
      warning: `오늘 발행 가능 횟수를 초과했습니다 (${todayCount}/${maxDailyPosts}회) — 개발자 모드라 계속 진행합니다.`,
      todayCount, maxDailyPosts,
    };
  }
  if (tierLimits.isPremium) {
    return {
      blocked: false,
      warning: `오늘 설정하신 최대 발행 횟수를 초과했습니다 (${todayCount}/${maxDailyPosts}회). 계속 발행합니다.`,
      todayCount, maxDailyPosts,
    };
  }
  return {
    blocked: true,
    warning: `오늘 발행 가능 횟수를 초과했습니다 (${todayCount}/${maxDailyPosts}회)`,
    todayCount, maxDailyPosts,
  };
}

async function getTierLimits(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && _tierLimitsCache.value && (now - _tierLimitsCache.ts) < TIER_LIMITS_CACHE_TTL_MS) {
    return _tierLimitsCache.value;
  }
  const store = getStore();

  // 2026-07-14 신규 — 개발자 전용 등급 강제 오버라이드. 실제 라이선스 키를
  // 매번 새로 발급/적용하지 않고도 스탠다드/프리미엄 화면을 즉시 오갈 수
  // 있게 하기 위한 개발 편의 기능(사이드바의 ST/PR/개발 토글에서 설정).
  // *** 배포판 유출 방지 이중 장치 ***
  //   ① 이 값을 설정하는 dev:setTierOverride IPC 자체가 맨 위에서 isDev를
  //      확인해 거부하므로, 패키징된 앱에서는 애초에 저장될 수 없다.
  //   ② 설사 store에 값이 남아있어도(예: 개발 중 저장된 electron-store를
  //      패키징 앱이 재사용하는 극단적 경우), 여기서 다시 한번 isDev를
  //      확인하지 않으면 절대 읽지 않는다 — isDev가 false인 실제 배포판
  //      에서는 이 줄 자체가 항상 null이 되어 아래 실제 라이선스 로직만 탄다.
  const devOverride = isDev ? store.get('settings._devTierOverride', null) : null;

  let isPremium;
  if (isDev) {
    // 2026-07-14 보강 — 사용자 명시적 요청: "개발" 모드(토글 미선택,
    // devOverride=null 기본값)에서는 실제 라이선스 유무와 무관하게 항상
    // 모든 기능이 열려 있어야 한다(테스트 키를 안 넣어도 자유롭게 개발
    // 가능해야 함). 처음 구현은 "개발"을 눌렀을 때 실제 라이선스 로직으로
    // 폴백시켰는데, 그러면 키가 없는 개발 PC에서는 여전히 스탠다드로
    // 잠기는 버그였음(사용자가 스크린샷으로 확인). 그래서 개발 환경에서는
    // "ST"를 명시적으로 선택했을 때만 스탠다드로 잠그고, 그 외(PR 선택 또는
    // 미선택="개발" 기본값)는 전부 잠금 해제로 바꿈.
    isPremium = devOverride !== 'standard';
  } else {
    const license = await getLicenseStatus();
    isPremium = !!(license.valid && license.tier === 'premium');
  }
  const limits = {
    tier: isPremium ? 'premium' : 'standard',
    isPremium,
    maxAccounts: isPremium ? Infinity : 1,
    automationLoop: isPremium,
    reservation: isPremium,
    thumbnail: isPremium,
    keywordResearch: isPremium,
    maxDailyPosts: computeMaxDailyPosts(isPremium, store),
    // 프론트(사이드바 토글)가 현재 어떤 버튼을 활성 표시할지 판단하는 용도.
    // isDev가 아니면 항상 null(배포판에는 이 개념 자체가 없음).
    devTierOverride: isDev ? devOverride : null,
  };
  _tierLimitsCache = { value: limits, ts: now };
  return limits;
}

// ── 암호화 유틸 ─────────────────────────────────────────────
// AES-256-CBC: 쿠키 암호화 / 복호화
const CIPHER_KEY = crypto.scryptSync('naver-blog-automation-v1', 'nblog-salt-2024', 32);

function encrypt(text) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', CIPHER_KEY, iv);
  let enc = cipher.update(text, 'utf8', 'hex');
  enc += cipher.final('hex');
  return iv.toString('hex') + ':' + enc;
}

function decrypt(text) {
  try {
    const colonIdx = text.indexOf(':');
    const ivHex = text.slice(0, colonIdx);
    const enc = text.slice(colonIdx + 1);
    const iv = Buffer.from(ivHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-cbc', CIPHER_KEY, iv);
    let dec = decipher.update(enc, 'hex', 'utf8');
    dec += decipher.final('utf8');
    return dec;
  } catch {
    return null;
  }
}

// ── 유효한 네이버 ID 검증 ────────────────────────────────────
function isValidNaverId(id) {
  return id && /^[a-z0-9][a-z0-9_.-]{2,19}$/i.test(id) &&
    !['naver', 'search', 'blog', 'cafe', 'news', 'main', 'my', 'help', 'api'].includes(id.toLowerCase());
}

// 2026-07-17 제거: extractIdFromPage(전략2, 현재 페이지 JS 추출) — 실사용
// 테스트에서 매번 예외 없이 null만 반환해 완전히 제거함. GNB 셀렉터들이
// 현재 네이버 화면 구조와 더 이상 맞지 않는 것으로 추정.

// ── 네이버 ID 추출: 전략 2 — 숨겨진 창으로 블로그 리다이렉트 확인 ──
async function extractIdViaHiddenWindow(ses) {
  return new Promise((resolve) => {
    let hiddenWin;
    try {
      hiddenWin = new BrowserWindow({
        show: false,
        webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true },
      });
    } catch (err) {
      writeLog('WARN', 'LOGIN', 'hiddenWin 생성 실패', err.message);
      return resolve(null);
    }

    // 2026-07-17: 내부 재시도 로직이 최대 약 17초까지 걸릴 수 있어(5초 +
    // 3초x4회), 기존 25초 전체 타임아웃과 너무 빠듯해질 수 있어 32초로 확대.
    const timeout = setTimeout(() => {
      writeLog('WARN', 'LOGIN', 'hiddenWin ID 추출 타임아웃');
      if (!hiddenWin.isDestroyed()) hiddenWin.destroy();
      resolve(null);
    }, 32000);

    // 2026-07-17 발견: cleanup(id)가 hiddenWin.destroy()를 호출하면 'closed'
    // 이벤트가 동기적으로 발생하고, 그 핸들러가 다시 cleanup(null)을
    // 호출한다 — resolve(id)가 실행되기 전에 이 중첩 호출의 resolve(null)이
    // 먼저 실행되어, 실제로는 ID 추출에 성공했는데도 최종 결과가 null로
    // 덮어써지는 문제가 실사용 로그로 확인됨(hiddenWin redirect에서 ID
    // 추출 성공 직후 곧바로 "전략3(hiddenWin) null"로 이어짐). settled
    // 플래그로 첫 호출만 유효하게 만들어 해결.
    let settled = false;
    const cleanup = (id) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { if (!hiddenWin.isDestroyed()) hiddenWin.destroy(); } catch {}
      resolve(id);
    };

    const BLOCKED_PATHS = new Set([
      'my', 'prologue', 'postwrite', 'blogmain', 'section', 'postview', 'main',
      'naver', 'my.naver', 'search', 'api', 'blog', 'help', 'tag', 'category',
      'postlist.naver', 'write', 'admin', 'postlist', 'gonaver',
      // 2026-07-17 추가: 블로그 마켓 광고 배너 링크(blog.naver.com/market)를
      // 실제 아이디로 잘못 추출한 사례가 실사용 로그로 확인되어 차단.
      'market',
    ]);

    function extractIdFromUrl(url) {
      const m1 = url.match(/(?:m\.)?blog\.naver\.com\/([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})\/?(?:\?|#|$|\/)/);
      if (m1 && !BLOCKED_PATHS.has(m1[1].toLowerCase()) && isValidNaverId(m1[1]) && !m1[1].includes('.')) return m1[1].toLowerCase();
      try {
        const u = new URL(url);
        const blogId = u.searchParams.get('blogId') || u.searchParams.get('targetId');
        if (blogId && isValidNaverId(blogId)) return blogId.toLowerCase();
      } catch {}
      return null;
    }

    const onNavigate = (_, url) => {
      writeLog('INFO', 'LOGIN', 'hiddenWin navigate', url);
      const id = extractIdFromUrl(url);
      if (id) { writeLog('INFO', 'LOGIN', 'hiddenWin에서 ID 추출 성공', id); cleanup(id); }
    };

    hiddenWin.webContents.on('did-navigate', onNavigate);
    hiddenWin.webContents.on('did-navigate-in-page', onNavigate);
    hiddenWin.webContents.on('did-redirect-navigation', (_, url) => {
      writeLog('INFO', 'LOGIN', 'hiddenWin redirect', url);
      const id = extractIdFromUrl(url);
      if (id) { writeLog('INFO', 'LOGIN', 'hiddenWin redirect에서 ID 추출', id); cleanup(id); }
    });

    // 로드 완료 후 현재 URL 재확인 + JS로 추가 시도
    hiddenWin.webContents.on('did-finish-load', async () => {
      const url = hiddenWin.webContents.getURL();
      writeLog('INFO', 'LOGIN', 'hiddenWin did-finish-load', url);
      const id = extractIdFromUrl(url);
      if (id) { cleanup(id); return; }
      // 2026-07-17 변경: 기존엔 5초 딱 한 번만 기다린 뒤 한 번만 확인했음.
      // 실사용 로그에서 htmlLen이 비정상적으로 작고(2566자) 화면에 보이는
      // 텍스트도 없는(bodyText 없음) "빈 껍데기" 상태가 계속 확인되어,
      // 이게 아직 실제 콘텐츠로 리다이렉트/렌더링되기 전 중간 상태일
      // 가능성을 보고 최대 15초까지 3초 간격으로 여러 번 재확인하도록
      // 변경. 예전 방식(5초 후 1회 확인)과 첫 시도는 동일하게 동작하고,
      // 그때 못 찾으면 추가로 3번 더 재시도한다.
      let htmlResult = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        await new Promise(r => setTimeout(r, attempt === 0 ? 5000 : 3000));
        if (hiddenWin.isDestroyed()) return;

        // ── 방법 A: 렌더링된 DOM HTML 전체에서 blogId 패턴 파싱 ──
        try {
          htmlResult = await hiddenWin.webContents.executeJavaScript(`
            (function() {
              var BLOCKED = ['my','naver','my.naver','blog','search','api','help','main','section','start','tag','category','recommendation','write','undefined','null','market'];
              var ok = function(v) {
                return v && typeof v === 'string' && v.length >= 3 && v.length <= 20 &&
                  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,19}$/.test(v.trim()) &&
                  BLOCKED.indexOf(v.trim().toLowerCase()) === -1 &&
                  !v.trim().toLowerCase().endsWith('.naver');
              };
              // 2026-07-17 추가 — 방법 0(최우선): "내 블로그" 링크의 href에서
              // 직접 추출. blog.naver.com(파라미터 없이)으로 들어가면
              // section.blog.naver.com/BlogHome.naver로 리다이렉트되는데,
              // 그 화면 우측 프로필 영역에 "내 블로그"라는 실제 링크
              // (href="https://blog.naver.com/{내아이디}")가 있는 것을
              // 실사용 확인으로 발견함. 클릭 없이 href만 읽으면 됨 —
              // 지금까지 의존해온 blog.naver.com/write 리다이렉트가 더
              // 이상 정상 동작하지 않는 것으로 확인되어 이 방법으로 대체.
              var idRe = /blog\\.naver\\.com\\/([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})(?:[\\/?#]|$)/;
              var links = Array.from(document.querySelectorAll('a[href*="blog.naver.com/"]'));
              var myBlogLink = links.find(function(a) { return (a.textContent||'').indexOf('내 블로그') !== -1; });
              if (myBlogLink) {
                var mLink = myBlogLink.href.match(idRe);
                if (mLink && ok(mLink[1])) return {id: mLink[1].toLowerCase(), src: 'myblog_link_text'};
              }
              // 2026-07-17 변경: "아무 blog.naver.com/{id} 링크나" 폴백은
              // 화면의 다른 배너(예: 블로그 마켓 광고)를 잘못 집는 사고가
              // 실사용 확인됨(id: "market" 오추출) — 제거.
              // 대신 "내 블로그" 버튼이 진짜 <a href>가 아니라 React
              // 클릭 핸들러로 동작하는 경우를 대비해, 텍스트가 정확히
              // "내 블로그"인 요소를 찾아 React fiber onClick을 직접
              // 호출(실패 시 일반 click())한다. 클릭 이후 실제로 이동한
              // 주소를 바깥(Node) 쪽에서 별도로 확인한다.
              function reactClick(el) {
                var key = Object.keys(el).find(function(k){ return k.indexOf('__reactFiber') === 0 || k.indexOf('__reactInternalInstance') === 0; });
                if (!key) return false;
                var fiber = el[key];
                while (fiber) {
                  if (fiber.memoizedProps && fiber.memoizedProps.onClick) {
                    try { fiber.memoizedProps.onClick({ preventDefault: function(){}, stopPropagation: function(){} }); return true; } catch(e) {}
                  }
                  fiber = fiber.return;
                }
                return false;
              }
              var target = Array.from(document.querySelectorAll('*')).find(function(el) {
                return el.children.length === 0 && (el.textContent||'').trim() === '내 블로그';
              });
              if (target) {
                var clicked = reactClick(target);
                if (!clicked) { try { target.click(); clicked = true; } catch(e) {} }
                if (clicked) return { id: null, clicked: true };
              }
              // 1. window 전역 변수 우선
              var candidates = [window.naver_id, window.blogId, window.ownerId, window.ownerBlogId, window.__BLOG_ID__, window.currentBlogId];
              try { var ps = window.__PRELOADED_STATE__; if (ps) candidates.push(ps.blogId, ps.ownerId, ps.blog && ps.blog.blogId); } catch(e) {}
              for (var i = 0; i < candidates.length; i++) {
                if (ok(candidates[i])) return {id: candidates[i].trim().toLowerCase(), src: 'window'};
              }
              // 2. 전체 HTML에서 패턴 검색
              var html = document.documentElement.outerHTML;
              var patterns = [
                /"blogId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
                /"ownerId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
                /"logName"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
                /data-blog-id="([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
                /data-blogid="([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
              ];
              for (var j = 0; j < patterns.length; j++) {
                var m = html.match(patterns[j]);
                if (m && ok(m[1])) return {id: m[1].toLowerCase(), src: 'html_pattern_' + j};
              }
              return {
                id: null,
                htmlLen: html.length,
                title: document.title || '',
                bodyText: (document.body ? document.body.innerText : '').trim().slice(0, 500),
                preview: html.substring(0, 300)
              };
            })()
          `);
          writeLog('INFO', 'LOGIN', `hiddenWin DOM 파싱 결과 (시도${attempt + 1})`, JSON.stringify({
            id: htmlResult.id, src: htmlResult.src, htmlLen: htmlResult.htmlLen, title: htmlResult.title, clicked: htmlResult.clicked
          }));
          if (htmlResult.bodyText) writeLog('INFO', 'LOGIN', `hiddenWin 화면 텍스트 (시도${attempt + 1})`, htmlResult.bodyText);
          if (htmlResult.preview) writeLog('INFO', 'LOGIN', `hiddenWin HTML 미리보기 (시도${attempt + 1})`, htmlResult.preview);
          if (htmlResult.id && isValidNaverId(htmlResult.id)) {
            writeLog('INFO', 'LOGIN', 'hiddenWin DOM에서 ID 추출', htmlResult.id);
            cleanup(htmlResult.id);
            return;
          }
          // 2026-07-17 추가: "내 블로그" 요소를 클릭했다는 신호를 받으면,
          // 실제 페이지 이동이 반영될 시간을 준 뒤 현재 주소창 URL에서
          // 직접 아이디를 추출한다 (blog.naver.com/{아이디} 형태로
          // 이동하는 것을 실사용으로 확인함).
          if (htmlResult.clicked) {
            await new Promise(r => setTimeout(r, 1500));
            if (hiddenWin.isDestroyed()) return;
            const clickedUrl = hiddenWin.webContents.getURL();
            writeLog('INFO', 'LOGIN', `'내 블로그' 클릭 후 이동한 URL (시도${attempt + 1})`, clickedUrl);
            const idFromClick = extractIdFromUrl(clickedUrl);
            if (idFromClick && isValidNaverId(idFromClick)) {
              writeLog('INFO', 'LOGIN', "'내 블로그' 클릭으로 ID 추출", idFromClick);
              cleanup(idFromClick);
              return;
            }
          }
        } catch (e) { writeLog('WARN', 'LOGIN', `hiddenWin DOM 파싱 오류 (시도${attempt + 1})`, e.message); }
      }
    });

    hiddenWin.on('closed', () => { writeLog('WARN', 'LOGIN', 'hiddenWin 닫힘'); cleanup(null); });

    // 2026-07-17 변경: blog.naver.com/write가 더 이상 "로그인한 사용자의
    // 블로그"로 이어지지 않고 write라는 글자를 존재하지 않는 블로그
    // 아이디처럼 취급하는 빈 페이지로 이어지는 것을 실사용 로그로 확인.
    // 대신 blog.naver.com(파라미터 없음)으로 이동 — 이 경우 네이버가
    // section.blog.naver.com/BlogHome.naver로 리다이렉트하며, 그 화면에
    // "내 블로그" 링크가 실제 아이디를 담은 채로 존재함(위의 방법 0 참고).
    hiddenWin.loadURL('https://blog.naver.com').catch(err => {
      writeLog('WARN', 'LOGIN', 'hiddenWin URL 로드 실패', err.message);
      cleanup(null);
    });
  });
}

// 2026-07-17 제거: extractIdFromCookies(nid_inf 쿠키 파싱) — 실사용
// 테스트에서 매번 예외 없이 null만 반환해 완전히 제거함. nid_inf 쿠키
// 인코딩/필드 구조가 바뀐 것으로 추정.

// ── 네이버 ID 추출: net.request로 리다이렉트 URL 추적
// (발행 시점 재확인(needsIdRefresh)에서 계속 사용됨 — 로그인 흐름에서는 제거) ──
async function extractIdViaNetRedirect(ses) {
  const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
  const BLOCKED = new Set(['my', 'naver', 'my.naver', 'blog', 'search', 'api', 'help', 'main', 'section', 'start', 'tag', 'category', 'recommendation', 'rank', 'popular', 'notice']);
  const isSystemPath = (id) => id.endsWith('.naver') || id.endsWith('.com');

  const checkId = (id) =>
    id && !BLOCKED.has(id.toLowerCase()) && !isSystemPath(id.toLowerCase()) && isValidNaverId(id);

  // body에서 blogId 추출 패턴
  const extractFromBody = (body) => {
    const patterns = [
      /"blogId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
      /blogId\s*=\s*['"]([ a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})['"]/,
      /window\.naver_id\s*=\s*['"]([ a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})['"]/,
      /data-blogid="([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
      /"ownerId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
      /"userId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
    ];
    for (const p of patterns) {
      const m = body.match(p);
      if (m && checkId(m[1].trim())) return m[1].trim().toLowerCase();
    }
    return null;
  };

  // 전략 A: blog.naver.com/my.naver 응답 body 파싱
  const idFromBody = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 10000);
    let done = false;
    const finish = (val) => { if (!done) { done = true; clearTimeout(timer); resolve(val); } };

    try {
      const req = net.request({ method: 'GET', url: 'https://blog.naver.com/my.naver', session: ses });
      req.setHeader('User-Agent', UA);
      req.setHeader('Accept', 'text/html,application/xhtml+xml');

      req.on('response', (res) => {
        writeLog('INFO', 'LOGIN', `net body 응답 (${res.statusCode})`, 'blog.naver.com/my.naver');
        let body = '';
        res.on('data', (chunk) => {
          body += chunk.toString();
          // 일찍 ID 발견되면 수집 중단
          if (body.length > 500000) finish(extractFromBody(body));
        });
        res.on('end', () => finish(extractFromBody(body)));
        res.on('error', () => finish(null));
      });
      req.on('error', (e) => { writeLog('WARN', 'LOGIN', 'net body 오류', e.message); finish(null); });
      req.end();
    } catch (e) {
      writeLog('WARN', 'LOGIN', 'net body 생성 실패', e.message);
      finish(null);
    }
  });

  if (idFromBody) { writeLog('INFO', 'LOGIN', 'net body ID 추출 성공', idFromBody); return idFromBody; }

  // 전략 A-2: my.naver.com 리다이렉트 → 사용자 ID 직접 획득
  const idFromMyNaver = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 6000);
    let done = false;
    const finish = (val) => { if (!done) { done = true; clearTimeout(timer); resolve(val); } };

    try {
      const req = net.request({ method: 'GET', url: 'https://my.naver.com/', session: ses, redirect: 'manual' });
      req.setHeader('User-Agent', UA);
      req.setHeader('Accept', 'text/html,application/xhtml+xml');

      req.on('redirect', (statusCode, method, redirectUrl) => {
        writeLog('INFO', 'LOGIN', `my.naver redirect (${statusCode})`, redirectUrl);
        // my.naver.com/{userId} 패턴
        const m = redirectUrl.match(/my\.naver\.com\/([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})\/?(?:\?|#|$)/);
        if (m && checkId(m[1])) { finish(m[1].toLowerCase()); }
        else { try { req.followRedirect(); } catch {} }
      });
      req.on('response', (res) => {
        writeLog('INFO', 'LOGIN', `my.naver 응답 (${res.statusCode})`);
        finish(null);
      });
      req.on('error', (e) => { writeLog('WARN', 'LOGIN', 'my.naver 오류', e.message); finish(null); });
      req.end();
    } catch (e) { finish(null); }
  });

  if (idFromMyNaver) { writeLog('INFO', 'LOGIN', 'my.naver에서 ID 추출 성공', idFromMyNaver); return idFromMyNaver; }

  // 전략 A-2b: my.naver.com body에서 blogId/loginId 파싱
  const idFromMyNaverBody = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 8000);
    let done = false;
    const finish = (val) => { if (!done) { done = true; clearTimeout(timer); resolve(val); } };

    try {
      const req = net.request({ method: 'GET', url: 'https://my.naver.com/', session: ses });
      req.setHeader('User-Agent', UA);
      req.setHeader('Accept', 'text/html,application/xhtml+xml');

      req.on('response', (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          writeLog('INFO', 'LOGIN', `my.naver body 길이`, body.length.toString());
          // JSON 패턴 우선 (내 계정 정보)
          const jsonPatterns = [
            /"loginId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
            /"userId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
            /"blogId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
            /data-nid="([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
          ];
          for (const p of jsonPatterns) {
            const m = body.match(p);
            if (m && checkId(m[1])) { return finish(m[1].toLowerCase()); }
          }
          // blog.naver.com/{id} 링크 — 가장 많이 등장하는 ID 선택
          const blogLinkRe = /["'(]https?:\/\/blog\.naver\.com\/([a-zA-Z0-9][a-zA-Z0-9_]{2,19})\/?["')\/]/g;
          const counts = {};
          let mm;
          while ((mm = blogLinkRe.exec(body)) !== null) {
            const c = mm[1].toLowerCase();
            if (checkId(c)) counts[c] = (counts[c] || 0) + 1;
          }
          const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
          writeLog('INFO', 'LOGIN', 'my.naver blog 링크 후보', JSON.stringify(sorted.slice(0, 5)));
          // 2026-07-17 추가: 링크 후보가 0개일 때 원인 파악을 위해
          // 페이지 제목과 본문 미리보기를 남긴다 (지금까지는 body.length만
          // 남아 실제로 무슨 페이지였는지 확인할 방법이 없었음).
          if (!sorted.length) {
            const titleMatch = body.match(/<title[^>]*>([^<]*)<\/title>/i);
            writeLog('INFO', 'LOGIN', 'my.naver 응답 제목', titleMatch ? titleMatch[1].trim() : '(제목 없음)');
            writeLog('INFO', 'LOGIN', 'my.naver 응답 미리보기', body.slice(0, 500));
          }
          finish(sorted.length ? sorted[0][0] : null);
        });
        res.on('error', () => finish(null));
      });
      req.on('error', (e) => { finish(null); });
      req.end();
    } catch (e) { finish(null); }
  });

  if (idFromMyNaverBody) { writeLog('INFO', 'LOGIN', 'my.naver body에서 ID 추출 성공', idFromMyNaverBody); return idFromMyNaverBody; }

  // 전략 A-3: www.naver.com HTML에서 loginId JSON 패턴 검색
  const idFromNaver = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 8000);
    let done = false;
    const finish = (val) => { if (!done) { done = true; clearTimeout(timer); resolve(val); } };

    try {
      const req = net.request({ method: 'GET', url: 'https://www.naver.com', session: ses });
      req.setHeader('User-Agent', UA);
      req.setHeader('Accept', 'text/html,application/xhtml+xml');

      req.on('response', (res) => {
        writeLog('INFO', 'LOGIN', `naver.com body 응답 (${res.statusCode})`);
        let body = '';
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          // 1순위: loginId / userId JSON 패턴 (내 계정)
          const JSON_PATTERNS = [
            /"loginId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
            /"userId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
            /"id"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})".*?"type"\s*:\s*"user"/,
            /data-nid="([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})"/,
          ];
          for (const p of JSON_PATTERNS) {
            const m = body.match(p);
            if (m && checkId(m[1])) {
              writeLog('INFO', 'LOGIN', 'naver.com loginId 패턴 발견', m[1]);
              return finish(m[1].toLowerCase());
            }
          }
          finish(null);
        });
        res.on('error', () => finish(null));
      });
      req.on('error', (e) => { writeLog('WARN', 'LOGIN', 'naver.com body 오류', e.message); finish(null); });
      req.end();
    } catch (e) { finish(null); }
  });

  if (idFromNaver) { writeLog('INFO', 'LOGIN', 'naver.com에서 ID 추출 성공', idFromNaver); return idFromNaver; }

  // 전략 B: 302 리다이렉트로 blogId 추출 (Gemini 제안 URL 포함)
  const REDIRECT_URLS = [
    'https://blog.naver.com/PostList.naver?from=blog_menu',  // ← Gemini 권장 (가장 확실)
    'https://admin.blog.naver.com/',                          // ← 관리자 페이지 리다이렉트
    'https://blog.naver.com/write',
    'https://blog.naver.com/BlogMain.naver',
  ];
  for (const startUrl of REDIRECT_URLS) {
    const id = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 6000);
      let done = false;
      const finish = (val) => { if (!done) { done = true; clearTimeout(timer); resolve(val); } };

      try {
        const req = net.request({ method: 'GET', url: startUrl, session: ses, redirect: 'manual' });
        req.setHeader('User-Agent', UA);
        req.setHeader('Accept', 'text/html,application/xhtml+xml');

        req.on('redirect', (statusCode, method, redirectUrl) => {
          writeLog('INFO', 'LOGIN', `net redirect (${statusCode}) [${new URL(startUrl).pathname}]`, redirectUrl);
          // blog.naver.com/{userId} 패턴
          const m = redirectUrl.match(/(?:(?:admin|m)\.)?blog\.naver\.com\/([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})\/?(?:\?|#|$)/);
          if (m && checkId(m[1])) { finish(m[1].toLowerCase()); return; }
          // blogId= 쿼리 파라미터
          try {
            const u = new URL(redirectUrl);
            const bid = u.searchParams.get('blogId') || u.searchParams.get('targetId') || u.searchParams.get('blogid');
            if (bid && checkId(bid)) { finish(bid.toLowerCase()); return; }
          } catch {}
          try { req.followRedirect(); } catch {}
        });

        req.on('response', (res) => {
          writeLog('INFO', 'LOGIN', `net response (${res.statusCode}) [${new URL(startUrl).pathname}]`);
          finish(null);
        });
        req.on('error', (e) => { writeLog('WARN', 'LOGIN', 'net redirect 오류', e.message); finish(null); });
        req.end();
      } catch (e) { finish(null); }
    });

    if (id) { writeLog('INFO', 'LOGIN', 'net redirect ID 추출 성공', id); return id; }
  }

  return null;
}

// ── 네이버 로그인 창 ──────────────────────────────────────────
async function openNaverLogin() {
  return new Promise((resolve) => {
    const partition = `persist:naver-${Date.now()}`;

    const loginWin = new BrowserWindow({
      width: 500,
      height: 800,
      title: '네이버 로그인',
      resizable: true,
      webPreferences: {
        partition,
        preload: path.join(__dirname, 'login-preload.js'),
        nodeIntegration: false,
        contextIsolation: true,
      },
    });

    loginWin.setMenuBarVisibility(false);

    // ★ 창 생성 후 세션 획득 (가장 확실한 방법)
    const ses = loginWin.webContents.session;

    const LOGIN_URL = 'https://nid.naver.com/nidlogin.login?mode=form&url=https%3A%2F%2Fwww.naver.com';
    loginWin.loadURL(LOGIN_URL).catch(err => {
      writeLog('ERROR', 'LOGIN', '로그인 URL 로드 실패', err.message);
    });

    let resolved = false;
    let processingLogin = false;
    let cookieTimer = null;
    let pollInterval = null;
    let capturedLoginId = null; // 로그인 과정 중 URL에서 캡처한 실제 네이버 ID (2026-07-04 신규)

    // 로그인 과정 중 nid.naver.com URL(기기 확인/finalize 등)에 실제 로그인 ID가
    // 평문 쿼리 파라미터(id=...)로 노출되는 경우가 있어, 이를 최우선으로 캡처한다.
    // (매 로그인마다 새 partition을 쓰므로 네이버가 항상 "새 기기"로 판단해
    // 이 확인 단계가 거의 매번 발생함 — 기존 4가지 전략보다 신뢰도가 높음)
    function extractIdFromLoginNavUrl(url) {
      try {
        if (!url.includes('nid.naver.com')) return null;
        // 1) 최상위 쿼리 파라미터로 바로 존재하는 경우 (예: deviceConfirm)
        try {
          const u = new URL(url);
          const id = u.searchParams.get('id');
          if (id && isValidNaverId(id)) return id.toLowerCase();
        } catch {}
        // 2) 다른 파라미터(url=...) 안에 인코딩되어 중첩된 경우 (예: finalize) —
        //    원문 문자열에서 id=/id%3D 패턴(이중 인코딩된 %26id%3D 포함)을 직접 탐색
        const m = url.match(/(?:[?&]id(?:=|%3D)|%26id%3D)([a-zA-Z0-9][a-zA-Z0-9_.-]{2,19})(?=[&%]|$)/i);
        if (m && isValidNaverId(m[1])) return m[1].toLowerCase();
      } catch {}
      return null;
    }

    // 전체 쿠키 조회 후 naver.com 포함으로 필터
    const getNaverCookies = async () => {
      const all = await ses.cookies.get({});
      const naverNames = all.filter(c => (c.domain || '').includes('naver')).map(c => c.name).join(',');
      writeLog('INFO', 'LOGIN', `전체 쿠키 ${all.length}개, naver: [${naverNames}]`);
      return all.filter(c => (c.domain || '').includes('naver.com'));
    };

    const completeLogin = async (trigger) => {
      if (resolved || processingLogin) return;
      processingLogin = true;
      writeLog('INFO', 'LOGIN', `로그인 처리 시작 (trigger: ${trigger})`);

      try {
        // ★ 도메인 필터 없이 전체 조회 후 naver.com 포함으로 걸러냄
        const naverCookies = await getNaverCookies();
        const hasAuth = naverCookies.some(c => c.name === 'NID_AUT');
        const hasSes  = naverCookies.some(c => c.name === 'NID_SES');

        if (!hasAuth || !hasSes) {
          writeLog('INFO', 'LOGIN', `쿠키 미완성 (NID_AUT=${hasAuth}, NID_SES=${hasSes}), 대기`);
          processingLogin = false;
          return;
        }

        if (pollInterval) { clearInterval(pollInterval); pollInterval = null; }
        resolved = true;
        const allCookies = naverCookies;
        writeLog('INFO', 'LOGIN', `인증 쿠키 확인 완료 (naver 쿠키 ${allCookies.length}개)`);

        writeLog('INFO', 'LOGIN', '현재 URL', loginWin.isDestroyed() ? '(destroyed)' : loginWin.webContents.getURL());

        // ID 추출 — 전략0(로그인 URL 캡처) + 전략3(hiddenWin, "내 블로그" 클릭)
        // 2026-07-17 정리: 기존 전략1(net.request/my.naver)·전략2(현재 페이지
        // JS 추출)·전략4(쿠키 파싱)는 실사용 테스트에서 매번 예외 없이
        // null만 반환하는 것이 확인됨 — 특히 전략1은 my.naver가 최신
        // 프레임워크(클라이언트 렌더링 SPA) 구조로 바뀌면서 서버가 주는
        // 원본 HTML만으로는 구조적으로 절대 ID를 찾을 수 없게 되어 더
        // 이상 의미가 없음. 매 로그인마다 불필요한 네트워크 요청만
        //늘리고 있어 제거. (extractIdViaNetRedirect 함수 자체는 발행
        // 시점 재확인(needsIdRefresh)에서 별도로 계속 쓰이므로 남겨둠.)
        let naverId = null;

        // 전략0: 로그인 과정 중 URL에서 미리 캡처된 실제 ID가 있으면 최우선 사용
        // (네이버 기기 확인 절차의 URL에 로그인 ID가 평문으로 노출되는 것을 활용 —
        // 2026-07-04: 기존 4가지 전략이 모두 null이 되는 사례 확인 후 추가)
        if (capturedLoginId && isValidNaverId(capturedLoginId)) {
          naverId = capturedLoginId;
          writeLog('INFO', 'LOGIN', '전략0(로그인URL캡처)', naverId);
        }

        if (!naverId) {
          naverId = await extractIdViaHiddenWindow(ses);
          writeLog('INFO', 'LOGIN', '전략3(hiddenWin)', naverId || 'null');
        }

        // 전략0 재확인 (2026-07-04): 위 1~4번이 진행되는 수 초~수십 초 동안
        // 네비게이션에서 뒤늦게 ID가 캡처됐을 수 있음 — 맨 위의 전략0 체크는
        // completeLogin 시작 시점에 딱 한 번만 확인하므로, 그 순간 아직
        // capturedLoginId가 비어 있었다면(로그인 URL 리다이렉트가 조금 늦게
        // 도착하는 경우) 놓칠 수 있었음. 임시 ID로 넘어가기 직전에 한 번 더
        // 확인해 이 타이밍 문제를 보완한다.
        if (!naverId && capturedLoginId && isValidNaverId(capturedLoginId)) {
          naverId = capturedLoginId;
          writeLog('INFO', 'LOGIN', '전략0-재확인(로그인URL캡처, 지연)', naverId);
        }

        if (!naverId) {
          naverId = `naver_${Date.now()}`;
          writeLog('WARN', 'LOGIN', 'ID 추출 실패 → 임시 ID', naverId);
        } else {
          writeLog('INFO', 'LOGIN', '최종 ID', naverId);
        }

        if (!loginWin.isDestroyed()) loginWin.close();
        resolve({ success: true, naverId, cookies: allCookies, partition });

      } catch (err) {
        writeLog('ERROR', 'LOGIN', '처리 오류', err.stack || err.message);
        processingLogin = false;
        resolved = true;
        if (!loginWin.isDestroyed()) loginWin.close();
        resolve({ success: false, error: err.message });
      }
    };

    // ★ 방법 1: NID_AUT 쿠키 저장 이벤트 감지
    ses.cookies.on('changed', (event, cookie, cause, removed) => {
      if (removed) return;
      writeLog('INFO', 'LOGIN', `쿠키 변경: ${cookie.name} @ ${cookie.domain}`);
      if (cookie.name === 'NID_AUT') {
        writeLog('INFO', 'LOGIN', 'NID_AUT 감지 → 1.5초 후 처리');
        if (cookieTimer) clearTimeout(cookieTimer);
        cookieTimer = setTimeout(() => completeLogin('cookie-event'), 1500);
      }
    });

    // ★ 방법 2: 2초 간격 폴링 (가장 확실한 백업)
    pollInterval = setInterval(async () => {
      if (resolved) { clearInterval(pollInterval); pollInterval = null; return; }
      try {
        const cookies = await ses.cookies.get({});
        const hasAuth = cookies.some(c => c.name === 'NID_AUT');
        const hasSes  = cookies.some(c => c.name === 'NID_SES');
        if (hasAuth && hasSes) {
          writeLog('INFO', 'LOGIN', `폴링 감지: NID_AUT+NID_SES 확인 (전체쿠키 ${cookies.length}개)`);
          clearInterval(pollInterval); pollInterval = null;
          completeLogin('polling');
        }
      } catch (e) {
        writeLog('WARN', 'LOGIN', '폴링 오류', e.message);
      }
    }, 2000);

    // 방법 3: 내비게이션 이벤트
    const handleNav = (_, url) => {
      writeLog('INFO', 'LOGIN', 'navigate', url);

      if (!capturedLoginId) {
        const idFromUrl = extractIdFromLoginNavUrl(url);
        if (idFromUrl) {
          capturedLoginId = idFromUrl;
          writeLog('INFO', 'LOGIN', '로그인 URL에서 실제 ID 캡처', capturedLoginId);
        }
      }

      const isPostLogin =
        url.startsWith('https://www.naver.com') ||
        url.startsWith('https://m.naver.com') ||
        url.startsWith('https://blog.naver.com') ||
        url.startsWith('https://m.blog.naver.com') ||
        (url.includes('.naver.com') &&
         !url.includes('nid.naver.com') &&
         !url.includes('static.naver') &&
         !url.includes('nidlogin'));
      if (isPostLogin) completeLogin(`navigate:${url}`);
    };

    loginWin.webContents.on('did-navigate', handleNav);
    loginWin.webContents.on('did-navigate-in-page', handleNav);

    // 방법 4: 페이지 로드 완료 + 버튼 주입
    loginWin.webContents.on('did-finish-load', async () => {
      const url = loginWin.webContents.getURL();
      writeLog('INFO', 'LOGIN', 'did-finish-load', url);

      // 모든 페이지에 "로그인 완료 확인" 버튼 주입
      try {
        await loginWin.webContents.executeJavaScript(`
          (function() {
            if (document.getElementById('__nba_done_btn__')) return;
            var btn = document.createElement('button');
            btn.id = '__nba_done_btn__';
            btn.textContent = '✅ 로그인 완료 확인';
            btn.style.cssText = [
              'position:fixed', 'bottom:16px', 'right:16px', 'z-index:2147483647',
              'padding:11px 18px', 'background:#03c75a', 'color:#fff',
              'border:none', 'border-radius:8px', 'font-size:14px',
              'font-weight:700', 'cursor:pointer',
              'box-shadow:0 2px 12px rgba(0,0,0,0.35)',
              'font-family:-apple-system,sans-serif'
            ].join(';');
            btn.onclick = function() {
              if (window.__NBA && window.__NBA.loginDone) {
                btn.textContent = '처리 중…';
                btn.disabled = true;
                window.__NBA.loginDone();
              }
            };
            document.body && document.body.appendChild(btn);
          })();
        `);
      } catch(e) {
        writeLog('WARN', 'LOGIN', '버튼 주입 실패', e.message);
      }

      // 2026-07-22 신규: "로그인 상태 유지" 체크박스 강조 + 안내 문구.
      // 배경 — 계정 세션이 예상보다 빨리 만료되는 사례가 실사용으로 확인
      // 됐고(카테고리 로드 실패 → 계정관리에서 재로그인 필요), 로그인 시
      // "로그인 상태 유지"를 체크해두면 도움이 될 수 있다는 사용자 판단.
      // 고정 좌표가 아니라 "로그인 상태 유지" 텍스트를 페이지에서 직접
      // 찾아 그 옆에 표시 — 이 텍스트가 있는 페이지(실제 로그인 폼)에서만
      // 자연스럽게 동작하고, 다른 페이지(QR·2FA 등)에서는 못 찾으면 조용히
      // 아무 것도 안 함(우리 페이지가 아니라 네이버 페이지라 클릭 강제는
      // 불가능, 안내만 가능).
      try {
        await loginWin.webContents.executeJavaScript(`
          (function() {
            if (document.getElementById('__nba_keep_login_style__')) return;
            var all = document.querySelectorAll('body *');
            var target = null;
            for (var i = 0; i < all.length; i++) {
              var el = all[i];
              if (el.children.length === 0 && el.textContent &&
                  el.textContent.replace(/\\s/g, '') === '로그인상태유지') {
                target = el;
                break;
              }
            }
            if (!target) return;
            var container = target.closest('label') || target.parentElement || target;

            var styleTag = document.createElement('style');
            styleTag.id = '__nba_keep_login_style__';
            styleTag.textContent =
              '@keyframes nba_pulse { 0%,100%{ box-shadow:0 0 0 0 rgba(239,68,68,0.55);} 50%{ box-shadow:0 0 0 7px rgba(239,68,68,0);} }';
            document.head.appendChild(styleTag);

            container.style.outline = '3px solid #ef4444';
            container.style.outlineOffset = '5px';
            container.style.borderRadius = '6px';
            container.style.animation = 'nba_pulse 1.3s ease-in-out infinite';

            if (!document.getElementById('__nba_keep_login_text__')) {
              var hint = document.createElement('span');
              hint.id = '__nba_keep_login_text__';
              // 2026-07-22 수정: 한 줄로 두면 옆의 "로그인 상태 유지" 라벨이
              // 폭이 좁아져 두 줄로 밀리는 문제가 실제 화면에서 확인됨 —
              // 안내문구 자체를 2줄로 나눠 폭을 줄임.
              // 2026-07-22 재수정: <br>만 쓰면 두 번째 줄이 브라우저 기본
              // 동작으로 왼쪽 끝(테두리 쪽)까지 붙어버려 첫 줄과 시작
              // 위치가 안 맞는 문제가 실사용으로 확인됨 — 각 줄을
              // display:block인 별도 span으로 만들어 부모(hint)의
              // margin-left 기준으로 둘 다 같은 시작 위치에서 시작하게 함.
              // 2026-07-22 3차 수정: block으로 나눠도 1번째 줄은 "←" 화살표
              // 만큼 "반드시" 글자가 뒤로 밀려있어, 2번째 줄("(세션...")과
              // 시작점이 여전히 안 맞는 문제가 실사용으로 재확인됨 — 화살표
              // 자리를 고정폭 스페이서로 만들어 2번째 줄에도 똑같이 넣어서
              // "반드시"와 "(세션"의 시작 x좌표를 맞춤.
              hint.innerHTML =
                '<span style="display:block;">' +
                  '<span style="display:inline-block;width:16px;">←</span>반드시 체크해 주세요' +
                '</span>' +
                '<span style="display:block;">' +
                  '<span style="display:inline-block;width:16px;"></span>(세션 유지에 도움됩니다)' +
                '</span>';
              hint.style.cssText = [
                'color:#ef4444', 'font-weight:700', 'font-size:12px',
                'margin-left:10px', 'line-height:1.35',
                'font-family:-apple-system,sans-serif'
              ].join(';');
              var parent = container.parentElement;
              if (parent) parent.insertBefore(hint, container.nextSibling);
            }
          })();
        `);
      } catch(e) {
        writeLog('WARN', 'LOGIN', '로그인 상태 유지 강조 주입 실패', e.message);
      }

      const isPostLogin =
        url.startsWith('https://www.naver.com') ||
        url.startsWith('https://m.naver.com') ||
        (url.includes('.naver.com') &&
         !url.includes('nid.naver.com') &&
         !url.includes('static.naver') &&
         !url.includes('nidlogin'));
      if (isPostLogin) setTimeout(() => completeLogin(`finish-load:${url}`), 1200);
    });

    // ★ 방법 5: 버튼 클릭 시 수동 완료 (가장 확실한 폴백)
    ipcMain.once('naver:login-done', () => {
      writeLog('INFO', 'LOGIN', '사용자가 로그인 완료 버튼 클릭');
      completeLogin('manual-button');
    });

    loginWin.on('closed', () => {
      if (cookieTimer) clearTimeout(cookieTimer);
      if (pollInterval) { clearInterval(pollInterval); pollInterval = null; }
      ipcMain.removeAllListeners('naver:login-done');
      if (!resolved) {
        resolved = true;
        writeLog('INFO', 'LOGIN', '사용자가 로그인 창 닫음');
        resolve({ success: false, cancelled: true });
      }
    });
  });
}

// ── 메인 윈도우 ─────────────────────────────────────────────
function createWindow() {
  // 마지막 창 위치/크기 복원
  const store = getStore();
  const savedBounds = store.get('windowBoundsV3', {});
  const { x, y, width = 960, height = 860 } = savedBounds;

  // 저장된 좌표가 현재 디스플레이 안에 있는지 검증
  const { screen } = require('electron');
  const allDisplays = screen.getAllDisplays();
  const isOnScreen = (typeof x === 'number' && typeof y === 'number') &&
    allDisplays.some(d =>
      x >= d.bounds.x - 100 &&
      y >= d.bounds.y - 100 &&
      x < d.bounds.x + d.bounds.width &&
      y < d.bounds.y + d.bounds.height
    );

  const mainWindow = new BrowserWindow({
    width,
    height,
    ...(isOnScreen ? { x, y } : {}),
    minWidth: 860,
    minHeight: 720,
    backgroundColor: '#0f1117',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 11 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  // 2026-07-13: Windows에서 간헐적으로 창은 보이지만 키보드 포커스를
  // 못 받아 입력이 전혀 안 되는 증상 발견(재현 조건 불명, 발행과 무관하게
  // 발생). Alt+Tab으로 전환했다 돌아오면 해결되는 것으로 보아 OS 포커스
  // 전달 누락으로 추정 — 창이 화면에 표시될 준비가 됐을 때 포커스를
  // 명시적으로 한 번 더 요청해 방어. 부작용 없는 조치(이미 포커스가
  // 있으면 아무 효과 없음).
  mainWindow.once('ready-to-show', () => mainWindow.focus());

  // 2026-07-14 추가 — 위 ready-to-show 조치는 앱 최초 실행 시 딱 한 번만
  // 발동해서, 실제 사용 중(백그라운드 자동화 창이 열렸다 닫힌 뒤 등) 반복
  // 재발하는 입력 불가 증상에는 무력했음(사용자가 "해결된 줄 알았는데 또
  // 발생한다"고 재보고). 이 앱은 로그인/카테고리 조회/글감 수집/썸네일
  // 렌더링/발행 자동화/트렌드 스크래핑용으로 화면에 안 보이는 BrowserWindow를
  // 총 7곳에서 만들었다 닫는데, Windows에서는 이런 숨김 창이 닫힐 때 OS
  // 포커스가 메인 창으로 깔끔하게 안 돌아오는 경우가 있어 메인 창은 보이지만
  // 입력을 못 받는 상태가 됨(Alt+Tab 등으로 강제 전환하면 정상화).
  //
  // 처음엔 "숨김 창이 닫힐 때마다 메인 창에 focus()를 강제 호출"하는 방식을
  // 검토했으나, 이러면 완전자동 모드로 백그라운드 자동화가 도는 동안 사용자가
  // 다른 프로그램을 쓰고 있어도 창이 강제로 앞으로 튀어나와 작업을 방해할
  // 위험이 있어 기각(사용자가 "다른 작업 중 절대 방해되면 안 된다"고 명시).
  // 대신 반응형으로 접근 — 메인 창이 "실제로 OS 포커스를 받는 순간"(사용자가
  // 직접 클릭하거나 Alt+Tab으로 돌아왔을 때만 발생하는 focus 이벤트)에 렌더러
  // 내부 입력 포커스도 함께 맞춰준다. 사용자가 다른 앱을 쓰는 동안에는 이
  // 이벤트 자체가 발생하지 않으므로 절대 끼어들지 않고, 정작 사용자가 이
  // 창으로 돌아왔을 때는 "다른 곳 클릭 후 복귀" 없이도 바로 입력이 되게 함
  // (증상 자체를 우회 동작 없이 없애는 방식).
  mainWindow.on('focus', () => {
    try { if (!mainWindow.isDestroyed()) mainWindow.webContents.focus(); } catch {}
  });

  // 창 이동/크기 변경 시 저장 (debounce 500ms)
  let boundsTimer = null;
  const saveBounds = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!mainWindow.isDestroyed() && !mainWindow.isMaximized() && !mainWindow.isMinimized()) {
        store.set('windowBoundsV3', mainWindow.getBounds());
      }
    }, 500);
  };
  mainWindow.on('move', saveBounds);
  mainWindow.on('resize', saveBounds);

  if (isDev) {
    mainWindow.loadURL('http://localhost:3000');
    // 2026-07-16: 개발자 도구 자동 오픈을 끔(기본값 꺼짐) — 필요할 때만
    // Ctrl+Alt+I로 직접 켜고 끌 수 있도록 아래 단축키로 대체.
    // mainWindow.webContents.openDevTools({ mode: 'detach' });

    // 2026-07-16 추가: Ctrl+Alt+I로 개발자 도구 켜기/끄기 토글.
    // 개발자 전용 기능이라 isDev 안에서만 등록 — 배포판(일반 사용자용
    // 패키징 빌드)에는 이 단축키 자체가 아예 존재하지 않는다.
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (
        input.type === 'keyDown' &&
        input.control &&
        input.alt &&
        !input.shift &&
        !input.meta &&
        input.key.toLowerCase() === 'i'
      ) {
        mainWindow.webContents.toggleDevTools();
        event.preventDefault();
      }
    });
  } else {
    mainWindow.loadFile(path.join(__dirname, 'build', 'index.html'));
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

// ── 자동 업데이트 (2026-07-04) ────────────────────────────────
// electron-updater가 package.json build.publish(GitHub Releases)에 설정된
// 배포 전용 공개 저장소(SH8952/naver-blog-automation-releases)를 확인해
// 새 버전이 있으면 자동으로 다운로드하고, 앱 종료 시 자동 설치한다.
// 소스코드는 별도의 비공개 저장소에 두고, 이 저장소에는 빌드된 설치 파일만
// 올라가므로 Public이어도 안전하고, 사용자가 별도 토큰을 입력할 필요가 없다.
// electron-updater가 아직 설치되지 않은 상태(npm install electron-updater 필요)
// 에서도 앱이 죽지 않도록 require를 try/catch로 감싸 실패 시 조용히 건너뛴다.
function checkForAppUpdates() {
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (e) {
    writeLog('INFO', 'UPDATE', 'electron-updater 미설치 — 업데이트 확인 건너뜀 (npm install electron-updater 필요)');
    return;
  }

  autoUpdater.autoDownload = true;          // 새 버전 발견 시 자동 다운로드
  autoUpdater.autoInstallOnAppQuit = true;  // 앱을 종료할 때 자동 설치(작업 중 강제 재시작 없음)

  autoUpdater.on('update-available', (info) => {
    writeLog('INFO', 'UPDATE', '새 버전 발견 — 자동 다운로드 시작', info?.version || '');
    dialog.showMessageBox({
      type: 'info',
      title: '업데이트 확인',
      message: `새 버전(${info?.version || ''})을 다운로드합니다.`,
      detail: '다운로드가 완료되면 다시 알려드립니다. 앱은 계속 사용하셔도 됩니다.',
      buttons: ['확인'],
    }).catch(() => {});
  });

  autoUpdater.on('update-not-available', () => {
    writeLog('INFO', 'UPDATE', '최신 버전 사용 중 — 업데이트 없음');
  });

  autoUpdater.on('error', (err) => {
    writeLog('WARN', 'UPDATE', '업데이트 확인/다운로드 실패', err?.message || String(err));
  });

  autoUpdater.on('update-downloaded', (info) => {
    writeLog('INFO', 'UPDATE', '업데이트 다운로드 완료', info?.version || '');
    dialog.showMessageBox({
      type: 'info',
      title: '업데이트 준비 완료',
      message: `새 버전(${info?.version || ''})이 다운로드되었습니다.`,
      detail: '지금 재시작해서 설치하거나, 나중에 앱을 종료할 때 자동으로 설치할 수 있습니다.',
      buttons: ['나중에', '지금 재시작'],
      defaultId: 1,
      cancelId: 0,
    }).then((result) => {
      if (result.response === 1) autoUpdater.quitAndInstall();
    }).catch(() => {});
  });

  autoUpdater.checkForUpdatesAndNotify().catch((err) => {
    writeLog('WARN', 'UPDATE', '업데이트 확인 중 오류', err?.message || String(err));
  });
}

app.whenReady().then(() => {
  // 앱 시작 구분선 — writeLog를 통해 기록 (파일 경로 초기화 포함)
  writeLog('INFO', 'SYSTEM', '━━━━━━━━━━━━━━━━━━ 앱 시작 ━━━━━━━━━━━━━━━━━━');
  // 2026-07-13(Windows 전용): Windows는 OS 전역 메뉴바가 없어 Electron 기본
  // 메뉴(File/Edit/View/Window/Help)가 창 안에 그대로 렌더링되어 불필요한
  // 세로 공간을 차지함. macOS는 이 메뉴가 화면 상단 OS 메뉴바에 표시되고
  // 창 내부 공간을 전혀 차지하지 않으므로 그대로 유지(영향 없음).
  if (process.platform === 'win32') {
    Menu.setApplicationMenu(null);
  }
  createWindow();
  startScheduler();
  // 앱 시작 화면이 먼저 뜨도록 약간 지연 후 업데이트 확인
  setTimeout(checkForAppUpdates, 3000);
  // 2026-07-22 신규: 등록된 계정들의 네이버 세션이 실제로 살아있는지
  // 앱 시작 후 백그라운드에서 순차 확인(사용자 요청) — 화면 뜨는 속도에
  // 영향 안 주도록 5초 지연 후 시작, await 없이 fire-and-forget.
  setTimeout(() => { runStartupSessionCheck(); }, 5000);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// 2026-08-07 수정: macOS 기본 동작(창을 닫아도 앱은 독에 남아있음)은
// 배포판(고객용)에서 그대로 유지해야 하지만, 개발자가 build_app.command로
// npm start를 돌릴 때는 창을 닫는 것 = 앱을 완전히 끄는 것으로 취급해야
// 터미널 자동 종료(package.json의 --kill-others)가 동작한다. isDev일
// 때만 플랫폼 무관하게 항상 app.quit() — 배포판(app.isPackaged=true)에는
// 전혀 영향 없음.
app.on('window-all-closed', () => {
  if (isDev || process.platform !== 'darwin') app.quit();
});


// ── IPC: 로그 파일 관련 ──────────────────────────────────────
// (2026-07-03) app:getLogPath 제거 — 렌더러에서 호출하는 곳이 없었음.
// 로그 경로는 app:readLog 응답의 path 필드로 이미 함께 반환되고 있음.
ipcMain.handle('app:openLog', async () => {
  const file = getLogFile();
  if (!fs.existsSync(file)) fs.writeFileSync(file, '', 'utf8');
  await shell.openPath(file);
  return { success: true };
});

ipcMain.handle('app:clearLog', () => {
  try {
    fs.writeFileSync(getLogFile(), '', 'utf8');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('app:readLog', () => {
  try {
    const file = getLogFile();
    if (!fs.existsSync(file)) return { success: true, content: '' };
    // 최신이 상단 — 앞에서 1000줄 반환 (2026-07-17: 200 -> 1000으로 확대,
    // 계정 2개 이상을 완전자동으로 연달아 돌리면 한 사이클만으로도 200줄을
    // 훌쩍 넘겨 최근 것만 보이고 그 앞 계정 기록이 잘리는 문제가 있었음 —
    // 여러 계정 발행 결과를 서로 비교하려는 실사용 요청으로 확대함)
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    return { success: true, content: lines.slice(0, 1000).join('\n'), path: file };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 자동화 루프 전용 로그 (2026-07-05 신규) ────────────
ipcMain.handle('app:openLoopLog', async () => {
  const file = getLoopLogFile();
  if (!fs.existsSync(file)) fs.writeFileSync(file, '', 'utf8');
  await shell.openPath(file);
  return { success: true };
});

ipcMain.handle('app:clearLoopLog', () => {
  try {
    fs.writeFileSync(getLoopLogFile(), '', 'utf8');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('app:readLoopLog', () => {
  try {
    const file = getLoopLogFile();
    if (!fs.existsSync(file)) return { success: true, content: '' };
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    return { success: true, content: lines.slice(0, 1000).join('\n'), path: file };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 오류 전용 로그 (2026-07-14 신규) ────────────────────
ipcMain.handle('app:openErrorLog', async () => {
  const file = getErrorOnlyLogFile();
  if (!fs.existsSync(file)) fs.writeFileSync(file, '', 'utf8');
  await shell.openPath(file);
  return { success: true };
});

ipcMain.handle('app:clearErrorLog', () => {
  try {
    fs.writeFileSync(getErrorOnlyLogFile(), '', 'utf8');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('app:readErrorLog', () => {
  try {
    const file = getErrorOnlyLogFile();
    if (!fs.existsSync(file)) return { success: true, content: '' };
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    return { success: true, content: lines.slice(0, 1000).join('\n'), path: file };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 문의하기 (2026-07-14 신규) ───────────────────────────
ipcMain.handle('app:sendInquiry', (event, message) => sendInquiry(message));

// ── IPC: 공통 ────────────────────────────────────────────────
ipcMain.handle('get-app-version', () => app.getVersion());

// ── IPC: 계정 조회 ───────────────────────────────────────────
ipcMain.handle('account:getAll', () => {
  try {
    const { getDB } = require('./src/db');
    const accounts = getDB()
      .prepare(
        // 2026-07-17 변경: 사용자가 드래그로 지정한 순서(sort_order)를
        // 우선 따르고, 값이 같은 경우(예: 아직 한 번도 재정렬 안 한
        // 신규 계정들)에는 기존처럼 최신 등록 순으로 표시.
        'SELECT id, naver_id, nickname, memo, last_login, status, loop_enabled, loop_category, naver_category, sort_order FROM accounts ORDER BY sort_order DESC, id DESC'
      )
      .all();
    // 진단용 로그 (2026-07-05 추가) — 계정 목록 조회 결과(개수) + 실제 DB 파일 위치 추적용
    writeLog('INFO', 'ACCOUNT', `account:getAll 조회 성공 — ${accounts.length}개`, `userData: ${app.getPath('userData')}`);
    return { success: true, accounts };
  } catch (err) {
    // 진단용 로그 (2026-07-05 추가) — 계정 목록 조회 실패 원인 추적용
    writeLog('ERROR', 'ACCOUNT', 'account:getAll 조회 실패', err.stack || err.message);
    return { success: false, error: err.message };
  }
});

// ── IPC: 계정 순서 변경 (2026-07-17 신규) ──────────────────────
// 계정 관리 화면에서 드래그로 순서를 바꾸면, 새로 정렬된 전체 계정
// id 배열(위에서 아래 순서)을 통째로 받아 sort_order를 다시 매긴다.
// 맨 위(배열의 첫 번째)가 가장 큰 값을 갖도록 해서, account:getAll의
// "ORDER BY sort_order DESC"와 그대로 맞물리게 한다. 매번 전체를
// 다시 매기는 방식이라, 몇 번을 반복해도 값이 어긋나거나 밀리지 않는다.
ipcMain.handle('account:reorder', (event, orderedIds) => {
  try {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      return { success: false, error: '잘못된 순서 목록입니다.' };
    }
    const { getDB } = require('./src/db');
    const db = getDB();
    const total = orderedIds.length;
    const update = db.prepare('UPDATE accounts SET sort_order = ? WHERE id = ?');
    const runAll = db.transaction((ids) => {
      ids.forEach((id, idx) => {
        update.run(total - idx, id); // 맨 위 = total, 맨 아래 = 1
      });
    });
    runAll(orderedIds);
    writeLog('INFO', 'ACCOUNT', '계정 순서 변경 완료', `${total}개`);
    return { success: true };
  } catch (err) {
    writeLog('ERROR', 'ACCOUNT', '계정 순서 변경 실패', err.stack || err.message);
    return { success: false, error: err.message };
  }
});

// ── IPC: 계정 추가 (로그인 창 열기) ─────────────────────────
ipcMain.handle('account:add', async () => {
  writeLog('INFO', 'ACCOUNT', '계정 추가 시작');
  try {
    const result = await openNaverLogin();

    if (!result.success) {
      if (result.cancelled) {
        writeLog('INFO', 'ACCOUNT', '사용자가 로그인 취소');
      } else {
        writeLog('ERROR', 'ACCOUNT', '로그인 실패', result.error);
      }
      return { success: false, cancelled: result.cancelled, error: result.error };
    }

    const { naverId, cookies } = result;
    writeLog('INFO', 'ACCOUNT', `로그인 성공: ${naverId}, 쿠키 ${cookies.length}개`);

    const cookiesEncrypted = encrypt(JSON.stringify(cookies));
    const lastLogin = new Date().toISOString();

    const { getDB } = require('./src/db');
    const db = getDB();

    const existing = db.prepare('SELECT id FROM accounts WHERE naver_id = ?').get(naverId);

    if (existing) {
      db.prepare(
        "UPDATE accounts SET cookies_encrypted = ?, last_login = ?, status = 'active' WHERE naver_id = ?"
      ).run(cookiesEncrypted, lastLogin, naverId);
      writeLog('INFO', 'ACCOUNT', `기존 계정 업데이트: ${naverId}`);
    } else {
      // 2026-07-14: 등급별 계정 수 제한 — 이미 등록된 계정(existing)의
      // 재로그인은 여기 도달하지 않고 위 UPDATE 분기로 빠지므로 영향 없음.
      // 여기 도달하는 건 "새로운" naver_id일 때뿐이라, 정말 계정을 추가로
      // 등록하려는 시도에만 제한이 걸린다. 로그인 자체는 이미 끝난 뒤라
      // 아깝지만, 최종 등록 직전(가장 확실한 시점)에 막는다.
      const tierLimits = await getTierLimits();
      const currentCount = db.prepare('SELECT COUNT(*) as c FROM accounts').get().c;
      if (currentCount >= tierLimits.maxAccounts) {
        writeLog('WARN', 'ACCOUNT', '계정 등록 차단 — 등급별 최대 계정 수 초과', `${currentCount}/${tierLimits.maxAccounts}, tier=${tierLimits.tier}`);
        return {
          success: false,
          error: `스탠다드 등급은 계정 ${tierLimits.maxAccounts}개까지 등록할 수 있습니다. 여러 계정을 등록하려면 프리미엄으로 업그레이드하세요.`,
        };
      }
      db.prepare(
        'INSERT INTO accounts (naver_id, nickname, memo, cookies_encrypted, last_login, status) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(naverId, naverId, '', cookiesEncrypted, lastLogin, 'active');
      writeLog('INFO', 'ACCOUNT', `신규 계정 등록: ${naverId}`);
    }

    const account = db
      .prepare('SELECT id, naver_id, nickname, memo, last_login, status FROM accounts WHERE naver_id = ?')
      .get(naverId);

    return { success: true, account };
  } catch (err) {
    writeLog('ERROR', 'ACCOUNT', '계정 추가 오류', err.stack || err.message);
    return { success: false, error: err.message };
  }
});

// ── 카테고리 캐시 (accountId → string[]) ─────────────────────
const categoryCache = new Map();

// ── IPC: 계정 삭제 ───────────────────────────────────────────
ipcMain.handle('account:delete', (event, id) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('DELETE FROM accounts WHERE id = ?').run(id);
    categoryCache.delete(id); // 캐시도 함께 삭제
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 닉네임·메모 수정 ────────────────────────────────────
ipcMain.handle('account:update', async (event, { id, nickname, memo, naver_id }) => {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const existing = db.prepare('SELECT naver_id, status, cookies_encrypted FROM accounts WHERE id = ?').get(id);
    const idChanged = naver_id !== undefined && naver_id.trim() !== (existing?.naver_id || '');

    if (naver_id !== undefined) {
      db.prepare('UPDATE accounts SET nickname = ?, memo = ?, naver_id = ? WHERE id = ?')
        .run(nickname ?? '', memo ?? '', naver_id.trim(), id);
    } else {
      db.prepare('UPDATE accounts SET nickname = ?, memo = ? WHERE id = ?')
        .run(nickname ?? '', memo ?? '', id);
    }

    let newStatus = existing?.status || 'active';

    // 2026-07-19 신규: 사용자가 아이디 칸을 직접 수정했을 때, 실제로
    // 저장된 쿠키(로그인 세션)로 접속되는 진짜 블로그 아이디와 일치하는지
    // 확인. 예를 들어 "skysmogs66"으로 로그인했는데 아이디 칸을
    // "skysmogs69"처럼 잘못 고치면, 실제 블로그/카테고리를 전혀 다른
    // (또는 존재하지 않는) 곳에서 찾게 되어 여러 기능이 조용히 실패함.
    // 로그인 캡처 때 검증된 "내 블로그 클릭해서 진짜 아이디 확인" 로직
    // (extractIdViaHiddenWindow)을 그대로 재사용해 즉시 일치 여부를 확인.
    if (idChanged && existing?.cookies_encrypted) {
      writeLog('INFO', 'ACCOUNT', '아이디 수정 감지 — 실제 블로그와 일치 확인 시작', `accountId=${id}, 입력값=${naver_id}`);
      try {
        const cookies = JSON.parse(decrypt(existing.cookies_encrypted) || '[]');
        const partition = `verify-id-${id}-${Date.now()}`; // 매번 새로운 임시 세션(발행 기능과 동일한 방식)
        const ses = electronSession.fromPartition(partition);
        for (const cookie of cookies) {
          try {
            const urlBase = cookie.domain?.startsWith('.')
              ? `https://www${cookie.domain}`
              : `https://${cookie.domain || 'naver.com'}`;
            await ses.cookies.set({
              url: urlBase, name: cookie.name, value: cookie.value,
              domain: cookie.domain, path: cookie.path || '/',
              secure: !!cookie.secure, httpOnly: !!cookie.httpOnly,
              expirationDate: cookie.expirationDate,
            });
          } catch {}
        }
        const realId = await extractIdViaHiddenWindow(ses);
        const matches = !!realId && realId.toLowerCase() === naver_id.trim().toLowerCase();
        newStatus = matches ? 'active' : 'error';
        db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run(newStatus, id);
        writeLog(matches ? 'INFO' : 'WARN', 'ACCOUNT', '아이디 일치 확인 결과', `accountId=${id}, 입력값=${naver_id}, 실제값=${realId}, 일치=${matches}`);
      } catch (verifyErr) {
        // 검증 자체가 실패한 경우(네트워크 오류 등)는 오류로 단정하지 않고
        // 기존 상태를 유지 — 잘못된 오류 표시를 방지
        writeLog('WARN', 'ACCOUNT', '아이디 일치 확인 중 오류(검증 보류)', verifyErr.message);
      }
    }

    return { success: true, status: newStatus };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 계정별 자동화 루프 포함/제외 토글 (2026-07-05 신규) ──
ipcMain.handle('account:setLoopEnabled', (event, { id, enabled }) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('UPDATE accounts SET loop_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 계정별 자동화 루프 카테고리 배정 (2026-07-05 신규) ──
ipcMain.handle('account:setLoopCategory', (event, { id, category }) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('UPDATE accounts SET loop_category = ? WHERE id = ?').run((category || '').trim(), id);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 계정별 네이버 블로그 발행 카테고리 지정 (2026-07-06 신규) ──
// loop_category(글감 필터)와 별개 — 이 값은 자동화 루프 완전자동 발행 시
// publishToNaver에 그대로 전달되어 실제 네이버 블로그 카테고리 선택
// 자동화(3266행 근처 if(category) 블록)를 동작시키는 데 쓰인다.
ipcMain.handle('account:setNaverCategory', (event, { id, category }) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('UPDATE accounts SET naver_category = ? WHERE id = ?').run((category || '').trim(), id);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 계정별 추가 배정/네이버 카테고리 쌍 (2026-07-06 신규, 파일럿:
// skysmoga 계정만 UI 노출) — accounts.loop_category/naver_category(1번째
// 쌍)과 별개로, 계정당 최대 4개까지 추가 쌍을 저장/조회/수정/삭제한다.
const MAX_EXTRA_CATEGORY_PAIRS = 4; // 기본 1쌍 + 추가 4쌍 = 최대 5쌍

ipcMain.handle('account:getCategoryPairs', (event, accountId) => {
  try {
    const { getDB } = require('./src/db');
    const rows = getDB().prepare(
      'SELECT id, account_id, sort_order, loop_category, naver_category FROM account_category_pairs WHERE account_id = ? ORDER BY sort_order ASC, id ASC'
    ).all(accountId);
    return { success: true, pairs: rows };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('account:addCategoryPair', (event, accountId) => {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const existing = db.prepare('SELECT COUNT(*) as cnt, COALESCE(MAX(sort_order), 0) as maxOrder FROM account_category_pairs WHERE account_id = ?').get(accountId);
    if ((existing?.cnt || 0) >= MAX_EXTRA_CATEGORY_PAIRS) {
      return { success: false, error: `최대 ${MAX_EXTRA_CATEGORY_PAIRS + 1}개(기본 1 + 추가 ${MAX_EXTRA_CATEGORY_PAIRS})까지만 추가할 수 있습니다.` };
    }
    const info = db.prepare(
      'INSERT INTO account_category_pairs (account_id, sort_order, loop_category, naver_category) VALUES (?, ?, ?, ?)'
    ).run(accountId, (existing?.maxOrder || 0) + 1, '', '');
    return { success: true, id: info.lastInsertRowid };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('account:removeCategoryPair', (event, pairId) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('DELETE FROM account_category_pairs WHERE id = ?').run(pairId);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('account:setCategoryPairCategory', (event, { pairId, category }) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('UPDATE account_category_pairs SET loop_category = ? WHERE id = ?').run((category || '').trim(), pairId);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('account:setCategoryPairNaverCategory', (event, { pairId, category }) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('UPDATE account_category_pairs SET naver_category = ? WHERE id = ?').run((category || '').trim(), pairId);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 설정 조회 ───────────────────────────────────────────
const SETTINGS_DEFAULTS = {
  geminiKey: '', groqKey: '', unsplashKey: '',
  // 2026-08-20 신규(개발자 전용): Pexels/Pixabay 이미지 검색 비교 테스트용.
  // imagePlatform: 'unsplash'|'pexels'|'pixabay'|'mixed'(복합선택). isDev가
  // 아니면 항상 'unsplash'로만 동작(searchImagesMultiProvider 참고) —
  // 배포판 동작은 이 값과 무관하게 100% 기존과 동일.
  pexelsKey: '', pixabayKey: '', imagePlatform: 'unsplash',
  // 2026-09-13 신규: 스톡 사진(Unsplash 등 원격 다운로드 사진) 자동 가공
  // (무작위 크롭/좌우반전/색감조정) 켜고 끄는 스위치. 기본값 true — 다른
  // 블로그와 동일한 스톡 사진을 그대로 쓰면 네이버가 유사(중복) 이미지로
  // 인식해 노출에 불리할 수 있다는 사용자 우려에 따라 기본 활성화. 로컬
  // 업로드 사진(사용자 원본)에는 이 설정과 무관하게 적용되지 않음.
  stockPhotoAutoProcess: true,
  aiProvider: 'gemini',
  geminiModel: 'gemini-3.5-flash-lite',
  groqModel: 'openai/gpt-oss-120b',
  sentenceStyle: 'auto', writingStyle: 'auto', personalExp: 'auto', tone: 'info',
  // 2026-07-14: 프리미엄 등급의 하루 최대 발행 기본값 0 = 무제한
  // (computeMaxDailyPosts 참고). 스탠다드는 등급 자체가 10회 고정이라
  // 이 값을 아예 보지 않는다. 별도 "무제한" 체크박스는 없고 값 자체로만
  // 표현한다(사용자 판단: 프리미엄은 원래 기본이 무제한이라 불필요).
  maxDailyPosts: 0, intervalMin: 30, intervalMax: 120, similarityThreshold: 70,
  // 2026-07-16 추가: "글 생성" 화면의 브라우저 표시 체크박스가 지금까지는
  // 수동 발행에만 적용되고, 반자동(예약 발행 포함)·완전자동 루프에는
  // headless 값 자체가 전달되지 않아 항상 창이 숨겨진 채로 발행되던
  // 문제를 해결하기 위한 전역 설정. 프론트엔드에서 이 체크박스 상태를
  // settings.autoShowPublishWindow로 저장하면, 반자동/완전자동 경로도
  // 이 값을 그대로 따르게 된다(기본값 false = 기존과 동일하게 숨김).
  autoShowPublishWindow: false,
  // 2026-07-23 신규: 제휴 광고(쿠팡파트너스/알리익스프레스) — 사용자 확인
  // 완료된 설계: 글 톤이 "리뷰형"일 때만 동작, 삽입 위치는 아래에서 선택.
  // [[naver-se3-publish-fixes]] 참고 — iframe 위젯 대신 실제 상품 1개를
  // 검색해 이미지+텍스트로 삽입(기존 이미지 삽입 방식과 동일하게 안전).
  affiliatePlatform: 'coupang', // 'coupang' | 'aliexpress' (라디오, 하나만 활성)
  coupangAccessKey: '', coupangSecretKey: '',
  // 2026-07-24 신규: aliTrackingId — 실사용 테스트 결과 이 값 없이는 API가
  // 상품을 정상 검색해도 광고가 조용히(예외도 로그도 없이) 삽입 안 되는
  // 문제가 확인됨(원인 추정: 알리익스프레스 어필리에이트 상품검색 API가
  // tracking_id 없이는 유효한 프로모션 링크를 못 만들어 결과가 비거나
  // error_response로 돌아오는데, 기존 코드가 이 경우를 예외로 인식하지
  // 못해 로그도 안 남기고 있었음).
  aliAppKey: '', aliAppSecret: '', aliTrackingId: '',
  affiliateAdPosition: 'body', // 'none' | 'intro' | 'body' | 'both' — 기본값 "본문 아래"(사용자 확인 2026-07-23)
};

ipcMain.handle('settings:get', () => {
  try {
    const store = getStore();
    return { success: true, settings: { ...SETTINGS_DEFAULTS, ...store.get('settings', {}) } };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 설정 저장 ───────────────────────────────────────────
ipcMain.handle('settings:set', (event, settings) => {
  try {
    const store = getStore();
    store.set('settings', settings);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 라이선스 조회/적용 (2026-07-04 신규 / 2026-07-13 비동기화) ──
// settings 객체 안의 licenseKey 필드로 저장하되, dot-path set을 써서
// settings:set(전체 저장)이 별도로 호출돼도 서로 값을 지우지 않게 한다.
// getLicenseStatus()가 시간조작 검사(온라인 시각 조회 포함)를 위해
// 2026-07-13부터 async가 되어, 두 핸들러 모두 await로 바꿨다.
ipcMain.handle('license:get', async () => {
  try {
    return { success: true, status: await getLicenseStatus() };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('license:set', async (event, keyString) => {
  try {
    const trimmed = String(keyString || '').trim();
    const store = getStore();
    if (!trimmed) {
      store.set('settings.licenseKey', '');
      invalidateTierLimitsCache();
      return { success: true, status: await getLicenseStatus() };
    }
    const result = verifyLicenseKey(trimmed);
    if (!result.valid && !result.expired) {
      // 서명 자체가 무효/손상된 키는 저장하지 않고 오류만 반환
      return { success: false, error: result.reason || '유효하지 않은 라이선스 키입니다.' };
    }
    store.set('settings.licenseKey', trimmed);
    invalidateTierLimitsCache();
    writeLog('INFO', 'LICENSE',
      `라이선스 키 적용 — 등급:${result.tier}, 최대기기:${result.maxDevices}대, 만료:${result.expiresAt || '없음'}${result.expired ? ' (이미 만료됨)' : ''}`);
    return { success: true, status: await getLicenseStatus() };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// 2026-07-13 신규 — 사용자가 문의할 때 알려줄 "내 기기 식별값" 조회용.
// 이 값 자체로는 아무 것도 바뀌지 않는 읽기 전용 IPC.
ipcMain.handle('license:getHwid', () => {
  try {
    return { success: true, hwid: getHardwareId() };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// 2026-07-14 신규 — 등급별 사용 제한값 조회(렌더러가 버튼 비활성화 여부를
// 판단하는 데 사용). 실제 차단은 각 IPC 핸들러 내부에서도 별도로 수행하므로
// (백엔드가 최종 보안 경계), 이 IPC는 어디까지나 프론트 UI 표시용이다.
ipcMain.handle('license:getLimits', async () => {
  try {
    return { success: true, limits: await getTierLimits() };
  } catch (err) {
    // 조회 실패 시에도 UI가 깨지지 않도록 가장 보수적인(스탠다드) 기본값 반환
    return {
      success: false, error: err.message,
      limits: {
        tier: 'standard', isPremium: false, maxAccounts: 1,
        automationLoop: false, reservation: false, thumbnail: false,
        keywordResearch: false, maxDailyPosts: 10,
      },
    };
  }
});

// ── 개발자 전용 등급 강제 전환 (2026-07-14 신규) ────────────────
// 사이드바의 ST/PR/개발 토글에서 사용. main.js가 패키징된 배포판으로
// 실행될 때는 isDev가 항상 false이므로, 아래 두 핸들러는 무조건
// success:false로 즉시 거부한다 — 배포판에서는 이 기능 자체가 존재하지
// 않는 것과 동일하게 동작(프론트 UI도 process.env.NODE_ENV==='development'
// 가드로 빌드 자체에서 빠지므로 애초에 이 IPC를 호출할 코드가 없음 —
// 이건 그 위에 얹는 2차 방어선).
ipcMain.handle('dev:getTierOverride', () => {
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  try {
    return { success: true, override: getStore().get('settings._devTierOverride', null) };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('dev:setTierOverride', (event, value) => {
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  try {
    const allowed = ['standard', 'premium', null];
    const v = allowed.includes(value) ? value : null;
    getStore().set('settings._devTierOverride', v);
    invalidateTierLimitsCache();
    writeLog('INFO', 'DEV', `등급 강제 오버라이드 변경: ${v === null ? '개발(실제 라이선스 로직)' : v}`);
    return { success: true, override: v };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── [개발용] URL 글 가져오기 (2026-07-29 신규, 개발자 전용 테스트 기능) ──
// "글 가져오기" 버튼(PostCreate.jsx, isDev 전용)에서 사용 — 사용자가 입력한
// URL의 페이지를 가져와 본문으로 보이는 텍스트만 단순 추출해서 반환한다.
// 반환된 텍스트는 generatePostContent()의 referenceItems(2026-07-22 "글감
// 수집" 그라운딩 기능)에 합류시켜, 이미 프롬프트에 있는 "원문을 그대로
// 베끼지 말고 자신의 글로 새로 풀어써서 작성할 것" 지시를 그대로 재사용한다
// (새 프롬프트 지침을 따로 만들지 않음). 단순 HTML 태그 제거 방식이라
// 자바스크립트로 내용을 그려주는 사이트는 정상적으로 추출되지 않을 수
// 있음(테스트 목적 기능이라 별도 렌더링 엔진은 사용하지 않음) — 이 경우
// 텍스트가 너무 짧게 추출되므로 실패로 처리해 사용자에게 안내한다.
function extractMainTextFromHtml(html) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? titleMatch[1].replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
    : '';
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|p|div|li|h[1-6]|tr|table)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
  return { title, text };
}

// 2026-07-29 신규(개발자 전용 테스트 기능): "글 가져오기"로 가져온 원문
// 텍스트를 대표하는 짧은 주제(띄어쓰기 포함 11자 이내)를 AI로 생성.
// 사용자 요청: 주제 입력칸을 수동으로 채우지 않아도 되도록, 원문 내용을
// 바탕으로 자동으로 짧은 주제를 만들어 채운다.
async function generateShortTopicFromText(text) {
  try {
    const prompt = `다음은 어떤 웹페이지에서 가져온 글의 내용입니다. 이 내용을 대표하는 블로그 글 주제를 한글로 아주 짧게 요약해 주세요.

[내용]
${text.slice(0, 2000)}

요구사항:
- 반드시 순수 한국어(한글)만 사용
- 띄어쓰기를 포함해서 반드시 11자 이내로 작성(12자 이상 금지)
- 명사형으로 핵심 주제만 간결하게 (예: "여권 분실 대처법")
- 마크다운, 특수문자, 따옴표 없는 순수 텍스트

다음 JSON 형식으로만 응답하세요: {"topic": "짧은 주제"}`;
    const result = await callAI(prompt, 60);
    let topic = String(result.topic || '')
      .trim()
      .split('\n')[0]
      .replace(/["'.…]/g, '')
      .trim();
    if (topic.length > 11) topic = topic.slice(0, 11); // 안전장치 — AI가 규칙을 못 지켜도 코드에서 강제
    return topic || null;
  } catch (e) {
    writeLog('WARN', 'DEV', '글 가져오기 — 짧은 주제 생성 실패', e.message);
    return null;
  }
}

ipcMain.handle('dev:fetchUrlText', async (event, { url }) => {
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  try {
    const raw = String(url || '').trim();
    if (!raw) return { success: false, error: 'URL을 입력해주세요.' };
    const safeUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let res;
    try {
      res = await fetch(safeUrl, {
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return { success: false, error: `페이지를 가져오지 못했습니다 (${res.status})` };
    const html = await res.text();
    const { title, text } = extractMainTextFromHtml(html);
    if (!text || text.length < 30) {
      return { success: false, error: '본문 텍스트를 추출하지 못했습니다 — 자바스크립트로 내용을 그리는 사이트일 수 있습니다.' };
    }
    // 2026-07-29 신규: 원문을 대표하는 짧은 주제(11자 이내)를 함께 생성해 반환
    // — 프론트엔드가 "주제" 입력칸을 자동으로 채우는 데 사용.
    const shortTopic = await generateShortTopicFromText(text);
    writeLog('INFO', 'DEV', '글 가져오기(URL) 성공(개발자 전용 테스트)', `${safeUrl} — ${text.length}자 추출, 짧은 주제: ${shortTopic || '(생성 실패)'}`);
    return { success: true, url: safeUrl, title, text: text.slice(0, 6000), topic: shortTopic };
  } catch (e) {
    writeLog('WARN', 'DEV', '글 가져오기(URL) 실패(개발자 전용 테스트)', e.message);
    return { success: false, error: `페이지를 가져오지 못했습니다: ${e.message}` };
  }
});

// ── 사용자 문체 학습(2026-08-24 신규, 개발자 전용 기능) ──────────
// "글 가져오기" 모달에 추가된 "파일 가져오기" 버튼에서 호출. 사용자가
// 직접 쓴 글(txt/docx) 파일을 선택하면, AI가 어투・문장 습관・자주 쓰는
// 표현 등을 분석해 writing_style_profile 테이블에 저장한다. 이후 "글
// 톤"에서 "사용자"를 선택하면(재업로드 없이도) 이 요약을 프롬프트에
// 반영한다. callAI()는 JSON 전용 프롬프트만 안정적으로 동작하므로
// (plain-text 프롬프트는 조용히 실패하는 과거 이력 있음) 반드시 JSON
// 응답 형식으로 요청한다.
async function analyzeWritingStyle(text) {
  const prompt = `다음은 어떤 사람이 직접 쓴 블로그 글(또는 글의 일부)입니다. 이 글만의 문체적 특징을 분석해 주세요.

[글 내용]
${text.slice(0, 3000)}

요구사항:
- 어투(예: 친근한 구어체 / 정중한 문어체 등), 문장 길이 습관(짧게 끊는지/길게 이어가는지),
  자주 쓰는 표현이나 말버릇, 이모지・특수문자 사용 여부, 감탄사・구어체 어미 사용 정도를
  중심으로 분석할 것
- 다른 사람이 이 요약만 보고도 비슷한 문체로 글을 쓸 수 있을 만큼 구체적으로 작성할 것
- 순수 한국어로, 3~5문장 정도의 설명 문단으로 작성(마크다운 기호 없이)

다음 JSON 형식으로만 응답하세요: {"styleSummary": "문체 분석 설명"}`;
  const result = await callAI(prompt, 500);
  return String(result.styleSummary || '').trim();
}

ipcMain.handle('style:importFile', async () => {
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  try {
    const result = await dialog.showOpenDialog({
      title: '문체를 학습할 글 파일 선택',
      properties: ['openFile'],
      filters: [{ name: '문서 파일', extensions: ['txt', 'docx'] }],
    });
    if (result.canceled || !result.filePaths.length) {
      return { success: false, canceled: true };
    }
    const filePath = result.filePaths[0];
    const filename = path.basename(filePath);
    const ext = path.extname(filePath).toLowerCase();

    let text = '';
    if (ext === '.txt') {
      text = fs.readFileSync(filePath, 'utf8');
    } else if (ext === '.docx') {
      // mammoth는 순수 JS 구현이라 별도 네이티브 빌드 없이 Mac/Windows
      // 양쪽에서 동일하게 동작함(사용자 요청 — 확장자는 Windows 호환도
      // 고려해서 정할 것).
      const mammoth = require('mammoth');
      const { value } = await mammoth.extractRawText({ path: filePath });
      text = value || '';
    } else {
      return { success: false, error: '지원하지 않는 파일 형식입니다 (.txt, .docx만 가능)' };
    }

    text = String(text || '').trim();
    if (!text || text.length < 20) {
      return { success: false, error: '파일에서 텍스트를 충분히 추출하지 못했습니다.' };
    }

    const [styleSummary, shortTopic] = await Promise.all([
      analyzeWritingStyle(text),
      generateShortTopicFromText(text),
    ]);
    if (!styleSummary) {
      return { success: false, error: '문체 분석에 실패했습니다. 다시 시도해주세요.' };
    }

    const sampleText = text.slice(0, 6000);

    // 프로필은 1개만 유지(단순화) — 새로 가져오면 이전 것을 대체.
    const db = require('./src/db').getDB();
    db.prepare('DELETE FROM writing_style_profile').run();
    db.prepare(
      `INSERT INTO writing_style_profile (style_summary, sample_text, sample_filename)
       VALUES (?, ?, ?)`
    ).run(styleSummary, sampleText, filename);

    writeLog('INFO', 'DEV', '문체 학습 완료(개발자 전용 테스트)', `${filename} — ${text.length}자 분석`);
    return { success: true, filename, styleSummary, sampleText, topic: shortTopic };
  } catch (e) {
    writeLog('WARN', 'DEV', '문체 학습 실패(개발자 전용 테스트)', e.message);
    return { success: false, error: `파일을 가져오지 못했습니다: ${e.message}` };
  }
});

ipcMain.handle('style:getProfile', async () => {
  try {
    const db = require('./src/db').getDB();
    const row = db.prepare('SELECT style_summary, sample_filename, updated_at FROM writing_style_profile ORDER BY id DESC LIMIT 1').get();
    return { success: true, profile: row || null };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('style:resetProfile', async () => {
  try {
    const db = require('./src/db').getDB();
    db.prepare('DELETE FROM writing_style_profile').run();
    writeLog('INFO', 'DEV', '문체 프로필 초기화(개발자 전용 테스트)');
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ── trends:getCreatorAdvisor 핵심 로직 (2026-08-14 신규, 2026-08-14 재수정) ──
// 1~2단계 조사로 확정된 구조를 바탕으로 한 실제 기능. 최초 로그인 계정
// (accounts 테이블 id 최솟값)의 세션으로 크리에이터 어드바이저 트렌드
// 페이지를 열어 "검색 유입 트렌드"(주제별 서브탭 + 성별,연령별 서브탭)와
// "메인 유입 트렌드"(네이버 메인에서 유입된 콘텐츠 순위) 세 묶음을 가져온다.
// 카테고리 캐러셀(u_ni_search_swiper)은 활성 슬라이드 근처만 데이터가
// 채워지는 지연 로딩 구조라, element.swiper.slideTo()를 3칸씩 건너뛰며
// 호출해 전체 카테고리를 순회한다(한 번 호출에 인접 2~3개 카테고리가
// 함께 로드되는 것을 조사로 확인). 새 카테고리가 3회 연속 안 나오면
// 중단(안전장치). 성별,연령별 서브탭 전환 시 u_ni_search_swiper 클래스를
// 가진 요소가 2개(주제별용 숨김 + 성별연령별용 표시) 동시에 존재해,
// offsetParent로 실제 화면에 보이는 쪽을 가려서 사용한다(조사 중 첫 번째
// 매치만 쓰면 주제별 데이터가 잘못 반환되는 버그를 발견해 수정). ipcMain
// 핸들러와 앱 시작 시 백그라운드 미리 불러오기(prefetchCreatorAdvisorTrends)
// 양쪽에서 공유하는 함수로 분리.
async function fetchCreatorAdvisorTrendsCore() {
  let win = null;
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const account = db.prepare('SELECT * FROM accounts ORDER BY id ASC LIMIT 1').get();
    if (!account?.cookies_encrypted) return { success: false, error: '로그인된 계정이 없습니다. 계정 관리에서 먼저 네이버 계정을 로그인해주세요.' };
    const naverId = account.naver_id;
    if (!naverId) return { success: false, error: '계정에 네이버 아이디 정보가 없습니다.' };
    const cookies = JSON.parse(decrypt(account.cookies_encrypted) || '[]');

    const partition = `noinit:creator-advisor-trends-${Date.now()}`;
    const ses = electronSession.fromPartition(partition);
    for (const cookie of cookies) {
      try {
        const urlBase = cookie.domain?.startsWith('.')
          ? `https://www${cookie.domain}`
          : `https://${cookie.domain || 'naver.com'}`;
        await ses.cookies.set({
          url: urlBase, name: cookie.name, value: cookie.value,
          domain: cookie.domain, path: cookie.path || '/',
          secure: !!cookie.secure, httpOnly: !!cookie.httpOnly,
          expirationDate: cookie.expirationDate,
        });
      } catch { /* 개별 쿠키 오류 무시 */ }
    }

    win = new BrowserWindow({
      show: false, width: 1400, height: 1000,
      webPreferences: {
        session: ses, javascript: true, nodeIntegration: false,
        contextIsolation: true, webSecurity: true, backgroundThrottling: false,
      },
    });

    const targetUrl = `https://creator-advisor.naver.com/naver_blog/${naverId}/trends`;
    writeLog('INFO', 'TRENDS', '크리에이터 어드바이저 트렌드 조회 시작', targetUrl);

    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ success: false, error: '타임아웃(120초) — 네이버 서버 응답이 늦거나 로그인 세션이 만료됐을 수 있습니다.' }), 120000);
      win.webContents.loadURL(targetUrl, {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      });
      win.webContents.on('did-finish-load', () => {
        setTimeout(async () => {
          try {
            const isLoginPage = /nid\.naver\.com|login/i.test(win.webContents.getURL());
            if (isLoginPage) {
              clearTimeout(timer);
              resolve({ success: false, error: '로그인 세션이 만료된 것 같습니다. 계정 관리에서 해당 계정을 다시 로그인해주세요.' });
              return;
            }
            const data = await win.webContents.executeJavaScript(`
              (async function() {
                const out = {};
                try {
                  const periodEl = document.querySelector('[class*="menu-sub-menu-tabs"]');
                  const periodMatch = (periodEl?.textContent || '').match(/\\d{4}\\.\\s*\\d{2}\\.\\s*\\d{2}\\./);
                  out.periodLabel = periodMatch ? periodMatch[0] : null;
                } catch { out.periodLabel = null; }

                // 카테고리 캐러셀 하나를 3칸씩 slideTo()로 순회하며 로드된
                // 슬라이드의 제목+키워드 목록을 모으는 공용 함수. 주제별
                // 캐러셀과 성별,연령별 캐러셀 둘 다 같은 마크업을 쓰므로 재사용.
                async function collectSwiperCategories(catEl) {
                  const categories = [];
                  if (catEl && catEl.swiper && typeof catEl.swiper.slideTo === 'function') {
                    const inst = catEl.swiper;
                    const total = inst.slides ? inst.slides.length : 0;
                    const seen = new Set();
                    let stagnant = 0;
                    for (let i = 0; i < total && stagnant < 3; i += 3) {
                      inst.slideTo(i, 200);
                      await new Promise(r => setTimeout(r, 2200));
                      const slideEls = catEl.querySelectorAll('.swiper-slide');
                      let gotNew = false;
                      slideEls.forEach(slideEl => {
                        const h3 = slideEl.querySelector('h3.u_ni_trend_title');
                        if (!h3) return;
                        const name = h3.textContent.trim();
                        if (!name || seen.has(name)) return;
                        const items = Array.from(slideEl.querySelectorAll('li.u_ni_trend_item')).map(li => {
                          const a = li.querySelector('a.u_ni_trend_link');
                          const keyword = (a && a.querySelector('.u_ni_trend_text')) ? a.querySelector('.u_ni_trend_text').textContent.trim() : '';
                          const dataEl = a ? a.querySelector('.u_ni_data') : null;
                          const rank = dataEl ? dataEl.textContent.trim() : '';
                          let direction = 'flat';
                          if (dataEl && dataEl.classList.contains('up')) direction = 'up';
                          else if (dataEl && dataEl.classList.contains('down')) direction = 'down';
                          else if (dataEl && dataEl.classList.contains('new')) direction = 'new';
                          return { keyword, rank, direction };
                        }).filter(it => it.keyword);
                        if (items.length) {
                          seen.add(name);
                          categories.push({ name, items });
                          gotNew = true;
                        }
                      });
                      stagnant = gotNew ? 0 : stagnant + 1;
                    }
                  }
                  return categories;
                }

                try {
                  const catEl = document.querySelector('.u_ni_search_swiper');
                  out.searchInflow = { categories: await collectSwiperCategories(catEl) };
                } catch (e) { out.searchInflowError = e.message; out.searchInflow = { categories: [] }; }

                try {
                  // 2026-08-14 신규/재수정: "성별,연령별 인기유입검색어" 서브탭.
                  // u_ni_search_swiper 클래스를 가진 요소가 항상 2개(주제별용,
                  // 성별연령별용) DOM에 동시 존재하며, 재조사 결과 둘 다
                  // display/visibility/opacity/rect가 완전히 동일해 CSS로는
                  // 구분이 불가능함을 확인(offsetParent 기준은 틀렸었음).
                  // 대신 DOM 순서가 항상 고정(0번=주제별 "맛집", 1번=성별연령별
                  // "30-34세 여자" 형태)임을 실측으로 확인 — 인덱스로 직접 선택.
                  const subNavCandidates = Array.from(document.querySelectorAll(
                    '[class*="depth"] li, [class*="depth"] a, [class*="nav"] li, [class*="nav"] a, [class*="tab"] li, [class*="tab"] a'
                  ));
                  const genderAgeTab = subNavCandidates.find(el => (el.textContent || '').includes('성별,연령별 인기유입검색어'));
                  let genderAgeGroups = [];
                  if (genderAgeTab) {
                    genderAgeTab.click();
                    await new Promise(r => setTimeout(r, 1500));
                    const swiperCandidates = Array.from(document.querySelectorAll('.u_ni_search_swiper'));
                    const targetEl = swiperCandidates[1] || swiperCandidates[swiperCandidates.length - 1] || null;
                    genderAgeGroups = await collectSwiperCategories(targetEl);
                  }
                  out.genderAgeInflow = { groups: genderAgeGroups };
                } catch (e) { out.genderAgeInflowError = e.message; out.genderAgeInflow = { groups: [] }; }

                try {
                  const navCandidates = Array.from(document.querySelectorAll(
                    '[class*="depth1_menu"] li, [class*="depth1_menu"] a, [class*="nav_list"] li, [class*="nav_list"] a'
                  ));
                  const mainTab = navCandidates.find(el => (el.textContent || '').includes('메인 유입 트렌드'));
                  let mainItems = [];
                  if (mainTab) {
                    mainTab.click();
                    await new Promise(r => setTimeout(r, 2500));
                    mainItems = Array.from(document.querySelectorAll('ul.u_ni_realtime_list li.u_ni_realtime_item')).map(li => {
                      const a = li.querySelector('a.u_ni_realtime_link');
                      const rank = li.querySelector('.u_ni_rank_num') ? li.querySelector('.u_ni_rank_num').textContent.trim() : '';
                      const title = li.querySelector('.u_ni_rank_text') ? li.querySelector('.u_ni_rank_text').textContent.trim() : '';
                      const url = a ? a.href : '';
                      return { rank, title, url };
                    }).filter(it => it.title);
                  }
                  out.mainInflow = { items: mainItems };
                } catch (e) { out.mainInflowError = e.message; out.mainInflow = { items: [] }; }

                return out;
              })()
            `);
            clearTimeout(timer);
            resolve({ success: true, naverId, ...data });
          } catch (e) {
            clearTimeout(timer);
            resolve({ success: false, error: e.message });
          }
        }, 4000);
      });
      win.webContents.on('did-fail-load', (e, code, desc) => {
        clearTimeout(timer);
        resolve({ success: false, error: `로드 실패(${code}): ${desc}` });
      });
    });

    if (result.success) {
      writeLog('INFO', 'TRENDS', '크리에이터 어드바이저 트렌드 조회 완료',
        `categories=${result.searchInflow?.categories?.length || 0} genderAgeGroups=${result.genderAgeInflow?.groups?.length || 0} mainItems=${result.mainInflow?.items?.length || 0}`);
    } else {
      writeLog('WARN', 'TRENDS', '크리에이터 어드바이저 트렌드 조회 실패', result.error);
    }
    return result;
  } catch (err) {
    writeLog('WARN', 'TRENDS', '크리에이터 어드바이저 트렌드 조회 예외', err.message);
    return { success: false, error: err.message };
  } finally {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
  }
}

// ── 게시물별 조회수 자동 수집 (2026-08-25 신규, 개발자 전용) ────────────
// 배경: 이 앱은 지금까지 발행한 글이 실제로 얼마나 조회되는지 전혀 추적
// 하지 못해, 어떤 키워드/톤/카테고리가 실제로 효과가 있는지 "감"으로만
// 판단해야 했음(사용자 지적). 크리에이터 어드바이저의 "통합 데이터 > 조회수
// 순위 > 글" 탭이 게시물별 조회수를 보여준다는 것을 사용자가 실제 화면
// 캡처로 확인해줘서(2026-08-25), 그 화면을 자동으로 열어 읽어온다.
// 정확한 DOM 클래스명은 알 수 없으므로(스크린샷만으로 설계), 클래스
// 선택자 대신 화면에 보이는 텍스트 패턴("13 · 2026. 08. 22. 08:31" 같은
// "조회수 · 발행일시" 줄)을 innerText에서 정규식으로 찾고 그 바로 윗줄을
// 제목으로 간주하는 방식으로 스크래핑한다 — 클래스명이 바뀌어도 안 깨지는
// 대신, 화면 문구("조회수 순위"/"글"/"더보기") 자체가 바뀌면 다시 손봐야
// 함(기존 구글 트렌드/크리에이터 어드바이저 트렌드 스크래핑과 동일한 한계).
// 실사용 테스트 전까지는 최초 실행 시 조정이 필요할 수 있음.
async function fetchCreatorAdvisorPostViewsCore(naverId, cookies) {
  let win = null;
  try {
    const partition = `noinit:creator-advisor-views-${Date.now()}`;
    const ses = electronSession.fromPartition(partition);
    for (const cookie of cookies) {
      try {
        const urlBase = cookie.domain?.startsWith('.')
          ? `https://www${cookie.domain}`
          : `https://${cookie.domain || 'naver.com'}`;
        await ses.cookies.set({
          url: urlBase, name: cookie.name, value: cookie.value,
          domain: cookie.domain, path: cookie.path || '/',
          secure: !!cookie.secure, httpOnly: !!cookie.httpOnly,
          expirationDate: cookie.expirationDate,
        });
      } catch { /* 개별 쿠키 오류 무시 */ }
    }

    win = new BrowserWindow({
      show: false, width: 1400, height: 1200,
      webPreferences: {
        session: ses, javascript: true, nodeIntegration: false,
        contextIsolation: true, webSecurity: true, backgroundThrottling: false,
      },
    });

    const targetUrl = `https://creator-advisor.naver.com/naver_blog/${naverId}/integrated-analysis`;
    writeLog('INFO', 'STATS', '게시물별 조회수 조회 시작', targetUrl);

    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ success: false, error: '타임아웃(90초) — 네이버 서버 응답이 늦거나 로그인 세션이 만료됐을 수 있습니다.' }), 90000);
      win.webContents.loadURL(targetUrl, {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      });
      win.webContents.on('did-finish-load', () => {
        setTimeout(async () => {
          try {
            const isLoginPage = /nid\.naver\.com|login/i.test(win.webContents.getURL());
            if (isLoginPage) {
              clearTimeout(timer);
              resolve({ success: false, error: '로그인 세션이 만료된 것 같습니다. 계정 관리에서 해당 계정을 다시 로그인해주세요.' });
              return;
            }
            const data = await win.webContents.executeJavaScript(`
              (async function() {
                // 2026-08-25 후속 수정: 1차 실사용 테스트에서 skysmoga/
                // skysmogs66 둘 다 페이지 로딩·날짜 추출은 성공했는데 항목이
                // 0개였음(로그: items=0, dateLabel은 정상). 원인 후보 1 —
                // "조회수 순위"/"글"/"더보기" 버튼 텍스트 옆에 화살표・아이콘이
                // 붙어있으면 정확히 일치하는 리프 요소가 없어 클릭 자체가
                // 실패했을 가능성. normText로 앞뒤 기호를 떼고 비교 + 리프가
                // 아니어도 직접 텍스트 노드가 일치하면 인정 + 그래도 없으면
                // 자손이 가장 적은 완전일치 요소로 폴백, 3단계로 강화.
                function normText(s) {
                  return (s || '').trim().replace(/^[^가-힣a-zA-Z0-9]+|[^가-힣a-zA-Z0-9]+$/g, '');
                }
                function findClickableByText(text) {
                  const all = Array.from(document.querySelectorAll('button, a, li, div, span, [role="tab"]'));
                  let el = all.find(function(e) { return e.children.length === 0 && normText(e.textContent) === text; });
                  if (el) return el;
                  el = all.find(function(e) {
                    return Array.from(e.childNodes).some(function(n) { return n.nodeType === 3 && normText(n.textContent) === text; });
                  });
                  if (el) return el;
                  const exact = all.filter(function(e) { return normText(e.textContent) === text; });
                  if (exact.length) {
                    exact.sort(function(a, b) { return a.querySelectorAll('*').length - b.querySelectorAll('*').length; });
                    return exact[0];
                  }
                  return null;
                }

                const out = { dateLabel: null, items: [], clicked: {}, debugLines: [] };

                // "조회수 순위" 서브탭 클릭(이미 선택돼 있을 수도 있음)
                const viewRankTab = findClickableByText('조회수 순위');
                if (viewRankTab) { viewRankTab.click(); out.clicked.viewRankTab = true; }
                await new Promise(r => setTimeout(r, 1200));

                // "글" 서브서브탭 클릭(바로 옆에 "주제" 토글이 있는 탭)
                const postTab = findClickableByText('글');
                if (postTab) { postTab.click(); out.clicked.postTab = true; }
                await new Promise(r => setTimeout(r, 1200));

                // 상단에 표시된 기준 날짜(예: "2026. 08. 24.", 시:분 없음) 추출
                try {
                  const dateMatch = document.body.innerText.match(/\\d{4}\\.\\s*\\d{2}\\.\\s*\\d{2}\\.(?!\\s*\\d{2}:)/);
                  out.dateLabel = dateMatch ? dateMatch[0].replace(/\\s+/g, '') : null;
                } catch {}

                // "더보기"를 최대 5회 눌러 목록을 최대한 펼침
                for (let i = 0; i < 5; i++) {
                  const moreBtn = findClickableByText('더보기');
                  if (!moreBtn) break;
                  moreBtn.click();
                  out.clicked.more = (out.clicked.more || 0) + 1;
                  await new Promise(r => setTimeout(r, 900));
                }

                // 화면 텍스트에서 "조회수 · 발행일시" 줄과 그 바로 윗줄(제목)을 추출
                const lines = document.body.innerText.split('\\n').map(function(s) { return s.trim(); }).filter(Boolean);
                // 2026-08-25 후속 수정(2차 실사용 로그로 확인): 화면에 보이는
                // 가운데 점(·)은 실제 텍스트가 아니라 CSS로 그려지는 장식이라
                // innerText에는 나타나지 않음 — "13"과 "2026. 08. 22. 08:31"이
                // 구분자 없이 "132026. 08. 22. 08:31"처럼 그대로 붙어 있었음.
                // 점/공백이 있든 없든 다 받아들이도록 구분자를 전부 선택적으로 변경.
                const metaRe = /^(\\d+?)[\\s·ㆍ]*(\\d{4})\\.\\s*(\\d{2})\\.\\s*(\\d{2})\\.\\s*(\\d{2}):(\\d{2})$/;
                for (let i = 1; i < lines.length; i++) {
                  const m = lines[i].match(metaRe);
                  if (!m) continue;
                  const title = lines[i - 1];
                  const cleanTitle = /^\\d+$/.test(title) ? (lines[i - 2] || '') : title;
                  if (!cleanTitle || cleanTitle.length < 2) continue;
                  out.items.push({
                    title: cleanTitle,
                    views: parseInt(m[1], 10),
                    postDate: m[2] + '-' + m[3] + '-' + m[4] + ' ' + m[5] + ':' + m[6],
                  });
                }

                // 2026-08-25 신규: 항목을 하나도 못 찾았을 때 진단용으로 화면
                // 텍스트 앞부분을 그대로 로그에 남겨, 실제 문구가 예상과
                // 어떻게 다른지 다음 시도 없이 바로 확인할 수 있게 함.
                if (out.items.length === 0) {
                  out.debugLines = lines.slice(0, 40);
                }

                return out;
              })()
            `);
            clearTimeout(timer);
            resolve({ success: true, naverId, ...data });
          } catch (e) {
            clearTimeout(timer);
            resolve({ success: false, error: e.message });
          }
        }, 3500);
      });
      // 2026-08-25 수정: did-fail-load는 메인 페이지가 아니라 페이지 안의
      // 부속 리소스(광고/통계 스크립트 등) 하나만 실패해도 발생한다. 이걸
      // 무조건 전체 실패로 처리하면, 메인 페이지 자체는 정상 로딩 중이어도
      // 성급하게 중단되는 문제가 실사용에서 확인됨(오류: "로드 실패(-3)").
      // isMainFrame이 아니면 무시하고 did-finish-load를 계속 기다린다.
      win.webContents.on('did-fail-load', (e, code, desc, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          writeLog('WARN', 'STATS', '서브 리소스 로드 실패(무시)', `code=${code} url=${validatedURL}`);
          return;
        }
        clearTimeout(timer);
        // 2026-08-25 후속 수정: 세션이 만료된 계정은 로그인 페이지로
        // 리다이렉트되는 도중 원 요청이 취소돼(-3) did-finish-load 없이
        // 곧바로 여기로 와버리는 경우가 실사용으로 확인됨(로그인 리다이렉트가
        // did-finish-load까지 못 가고 중간에 abort됨) — 이 경우 원인을 알 수
        // 없는 "로드 실패"가 아니라 다른 세션만료 안내와 동일한 문구로 표시.
        const isLoginRedirect = /nid\.naver\.com|login/i.test(validatedURL || '');
        resolve(isLoginRedirect
          ? { success: false, error: '로그인 세션이 만료된 것 같습니다. 계정 관리에서 해당 계정을 다시 로그인해주세요.' }
          : { success: false, error: `로드 실패(${code}): ${desc} (${validatedURL})` });
      });
    });

    if (result.success) {
      writeLog('INFO', 'STATS', '게시물별 조회수 조회 완료',
        `items=${result.items?.length || 0} dateLabel=${result.dateLabel} clicked=${JSON.stringify(result.clicked)}`);
      // 2026-08-25 신규: 항목 0개일 때 화면 텍스트 앞부분을 그대로 남겨
      // 다음 실사용 테스트 없이 로그만으로 정규식/선택자를 맞출 수 있게 함.
      if (!result.items?.length && result.debugLines?.length) {
        writeLog('WARN', 'STATS', '항목 0개 — 화면 텍스트 진단', result.debugLines.join(' | '));
      }
    } else {
      writeLog('WARN', 'STATS', '게시물별 조회수 조회 실패', result.error);
    }
    return result;
  } catch (err) {
    writeLog('WARN', 'STATS', '게시물별 조회수 조회 예외', err.message);
    return { success: false, error: err.message };
  } finally {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
  }
}

// 제목 매칭용 정규화 — 공백/문장부호 제거 + 소문자화(대소문자 영향 최소화)
function normalizeTitleForMatch(s) {
  return (s || '').replace(/\s+/g, '').replace(/[·ㆍ.,!?"'()\[\]{}]/g, '').toLowerCase();
}

// 계정 하나의 조회수를 수집해 posts와 제목으로 매칭한 뒤 post_view_stats에
// upsert. 발행 이력 화면의 "조회수 새로고침" 버튼에서 호출.
async function collectPostViewsForAccount(accountId) {
  const { getDB } = require('./src/db');
  const db = getDB();
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account?.cookies_encrypted) return { success: false, error: '로그인된 계정이 없습니다.' };
  const naverId = account.naver_id;
  if (!naverId) return { success: false, error: '계정에 네이버 아이디 정보가 없습니다.' };
  const cookies = JSON.parse(decrypt(account.cookies_encrypted) || '[]');

  const scraped = await fetchCreatorAdvisorPostViewsCore(naverId, cookies);
  if (!scraped.success) return scraped;

  const statDate = (() => {
    const m = (scraped.dateLabel || '').match(/(\d{4})\.(\d{2})\.(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : todayDateStr();
  })();

  // 이 계정의 발행된(또는 네이버 자체 예약 완료된) 글만 매칭 후보로 사용
  const candidates = db.prepare(
    "SELECT id, title FROM posts WHERE account_id = ? AND status IN ('published','reserved')"
  ).all(accountId);
  const candidateMap = new Map(candidates.map(p => [normalizeTitleForMatch(p.title), p]));

  const upsert = db.prepare(`
    INSERT INTO post_view_stats (post_id, naver_id, views, stat_date, collected_at)
    VALUES (?, ?, ?, ?, datetime('now','localtime'))
    ON CONFLICT(post_id, stat_date) DO UPDATE SET
      views = excluded.views, collected_at = excluded.collected_at
  `);

  let matched = 0;
  const unmatched = [];
  for (const item of (scraped.items || [])) {
    const key = normalizeTitleForMatch(item.title);
    const post = candidateMap.get(key);
    if (post) {
      upsert.run(post.id, naverId, item.views, statDate);
      matched++;
    } else {
      unmatched.push(item.title);
    }
  }

  writeLog('INFO', 'STATS', `조회수 매칭 완료(계정 ${accountId})`, `matched=${matched}/${scraped.items?.length || 0} statDate=${statDate}`);
  return { success: true, matched, total: scraped.items?.length || 0, statDate, unmatched };
}

// isDev 이중 가드 — 배포판(app.isPackaged)에서는 isDev가 항상 false라
// 이 핸들러는 무조건 차단된다(다른 개발자 전용 기능과 동일한 패턴).
ipcMain.handle('stats:collectPostViews', async (event, { accountId }) => {
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  try {
    return await collectPostViewsForAccount(accountId);
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// 게시물별 조회수 자동 미리 수집(2026-08-25 신규, 개발자 전용) — 트렌드
// 미리 불러오기(prefetchCreatorAdvisorTrends)와 동일한 패턴: 오늘 이미
// 수집했으면 건너뛰고, 아니면 등록된 모든 계정을 순회해 조용히 한 번
// 수집해둔다. 발행 이력 화면(History.jsx)은 이 결과가 이미 반영된 posts
// 조회 결과를 그대로 보여주기만 하면 되므로, 화면 진입 시 "조회수
// 새로고침" 버튼을 누를 필요 없이 바로 보이게 된다(사용자 요청,
// 2026-08-25 — 인기 트렌드 화면과 동일한 사용 경험).
async function prefetchPostViewStats() {
  if (!isDev) return; // 개발자 전용 기능이므로 배포판에서는 조용히 건너뜀
  try {
    const store = getStore();
    const lastDate = store.get('postViewStats.lastCollectedDate', null);
    if (lastDate === todayDateStr()) {
      writeLog('INFO', 'STATS', '오늘 이미 조회수 수집함(재수집 생략)');
      return;
    }
    const { getDB } = require('./src/db');
    const accounts = getDB().prepare('SELECT id, nickname, naver_id FROM accounts').all();
    let totalMatched = 0, totalItems = 0;
    for (const acc of accounts) {
      const res = await collectPostViewsForAccount(acc.id);
      if (res.success) {
        totalMatched += res.matched || 0;
        totalItems += res.total || 0;
      } else {
        writeLog('WARN', 'STATS', `백그라운드 조회수 수집 실패(계정 ${acc.nickname || acc.naver_id})`, res.error);
      }
    }
    store.set('postViewStats.lastCollectedDate', todayDateStr());
    writeLog('INFO', 'STATS', '백그라운드 조회수 미리 수집 완료', `matched=${totalMatched}/${totalItems}`);
  } catch (e) {
    writeLog('WARN', 'STATS', '백그라운드 조회수 미리 수집 예외', e.message);
  }
}

// 백그라운드 미리 불러오기 캐시(2026-08-14 신규, 2026-08-19 디스크 영속화) —
// 원래는 메모리에만 저장돼 앱을 재시작하면(같은 날 안이어도) 무조건 초기화돼
// 매번 느린 스크래핑을 다시 해야 했음(사용자 지적, 2026-08-19). 이제 메모리
// 캐시는 그대로 두되(같은 세션 안에서는 여전히 가장 빠름), electron-store에도
// 날짜와 함께 같이 저장해 "오늘 이미 불러온 적 있으면" 앱을 다시 켜도 재조회
// 없이 바로 보여주도록 함 — 날짜가 바뀌면(자정 지남) 자동으로 무효화되어
// 새로 스크래핑하게 됨. 화면의 "🔄 새로고침" 버튼(handleLoad→
// trends:getCreatorAdvisor)은 이 캐시와 무관하게 항상 실시간으로 재조회함.
let creatorAdvisorTrendsCache = null; // { success, naverId, periodLabel, searchInflow, genderAgeInflow, mainInflow, fetchedAt, date }

function todayDateStr() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 디스크(electron-store)에 저장된 캐시 중 "오늘 날짜"인 것만 유효하게 조회.
// 날짜가 다르면(어제 이전 데이터) 무효로 취급해 null 반환.
function loadPersistedTrendsCache() {
  try {
    const cached = getStore().get('trendsCache', null);
    if (cached && cached.date === todayDateStr()) return cached;
  } catch {}
  return null;
}

function persistTrendsCache(result) {
  const withMeta = { ...result, fetchedAt: Date.now(), date: todayDateStr() };
  creatorAdvisorTrendsCache = withMeta;
  try { getStore().set('trendsCache', withMeta); } catch {}
}

ipcMain.handle('trends:getCreatorAdvisor', async () => {
  const result = await fetchCreatorAdvisorTrendsCore();
  if (result.success) persistTrendsCache(result);
  return result;
});

// 캐시만 조회(백그라운드 미리 불러오기 결과) — 없으면 success:false로
// 응답, 프런트에서 실시간 조회(trends:getCreatorAdvisor)로 자연스럽게
// 폴백하도록 함. 2026-08-19 수정: 메모리 캐시가 없어도(=앱을 오늘 중
// 재시작한 경우) 디스크에 오늘 날짜로 저장된 캐시가 있으면 그걸 대신 씀.
ipcMain.handle('trends:getCached', () => {
  if (creatorAdvisorTrendsCache) return { ...creatorAdvisorTrendsCache, cached: true };
  const persisted = loadPersistedTrendsCache();
  if (persisted) {
    creatorAdvisorTrendsCache = persisted; // 이번 세션 메모리에도 올려 다음 조회부터 더 빠르게
    return { ...persisted, cached: true };
  }
  return { success: false, cached: false, error: '아직 미리 불러온 트렌드가 없습니다.' };
});

// 앱 시작 시 계정 세션 확인이 끝난 뒤 백그라운드에서 트렌드를 미리
// 가져와 캐시해 두는 함수(사용자 요청, 2026-08-14) — runStartupSessionCheck()
// 끝에서 fire-and-forget으로 호출됨. 실패해도 조용히 로그만 남기고
// 넘어감(사용자가 트렌드 페이지에서 직접 새로고침하면 됨).
// 2026-08-19 수정: 오늘 날짜로 이미 디스크에 저장된 캐시가 있으면 굳이
// 다시 느린 스크래핑을 하지 않고 그걸 메모리로 올리기만 하고 끝냄 —
// 오늘 안에 앱을 여러 번 껐다 켜도 최초 1회만 실제로 불러오게 됨.
async function prefetchCreatorAdvisorTrends() {
  const persisted = loadPersistedTrendsCache();
  if (persisted) {
    creatorAdvisorTrendsCache = persisted;
    writeLog('INFO', 'TRENDS', '오늘 저장된 캐시 재사용(재조회 생략)');
    return;
  }
  try {
    writeLog('INFO', 'TRENDS', '백그라운드 트렌드 미리 불러오기 시작');
    const result = await fetchCreatorAdvisorTrendsCore();
    if (result.success) {
      persistTrendsCache(result);
      writeLog('INFO', 'TRENDS', '백그라운드 트렌드 미리 불러오기 완료');
    } else {
      writeLog('WARN', 'TRENDS', '백그라운드 트렌드 미리 불러오기 실패', result.error);
    }
  } catch (e) {
    writeLog('WARN', 'TRENDS', '백그라운드 트렌드 미리 불러오기 예외', e.message);
  }
}

// ── 자동화 루프 설정 (2026-07-05 신규) ────────────────────────
// settings:set(전체 저장)이 별도로 호출돼도 서로 값을 지우지 않도록,
// licenseKey와 마찬가지로 dot-path 전용 IPC로 분리 저장/조회한다.
const DEFAULT_LOOP_SETTINGS = {
  accountMode: 'single',        // 'single' | 'multi'
  singleAccountId: null,        // accountMode='single'일 때 사용할 계정 id
  cycleMode: 'count',           // 'count' | 'duration'
  cycleCount: 3,                 // cycleMode='count'일 때 총 실행 사이클 수
  cycleDurationHours: 4,          // cycleMode='duration'일 때 총 실행 시간(시간)
  keywordExhaustion: 'refill',    // 'refill'(트렌드 자동 보충) | 'notify'(중단+알림)
  pcShutdownOnExhaustion: false,  // 완전자동에서 키워드 소진 시 PC 종료 여부
  // 2026-08-09 신규: 완전자동/반자동 "관련 사이트" 삽입 — 매 글마다 항상
  // 삽입되면 저품질 판정 위험이 있다는 우려로, 활성화 시에만 지정한
  // 비율(%)로 무작위 삽입하도록 함. 기본값은 비활성화(사용자가 직접
  // 확인 후 켜도록).
  relatedLinksEnabled: false,     // 관련 사이트 무작위 삽입 활성화 여부
  relatedLinksRatio: 70,          // 활성화 시 삽입 비율(0~100%)
};
const LOOP_SHUTDOWN_COUNTDOWN_SEC = 60; // 사용자 확인(2026-07-05): 60초 고정

ipcMain.handle('automationLoop:getSettings', () => {
  try {
    const store = getStore();
    return { success: true, settings: { ...DEFAULT_LOOP_SETTINGS, ...store.get('settings.automationLoop', {}) } };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('automationLoop:setSettings', (event, settings) => {
  try {
    const store = getStore();
    const merged = { ...DEFAULT_LOOP_SETTINGS, ...store.get('settings.automationLoop', {}), ...settings };
    store.set('settings.automationLoop', merged);
    return { success: true, settings: merged };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: Gemini API 테스트 ────────────────────────────────────
ipcMain.handle('settings:testGemini', async (event, apiKey) => {
  if (!apiKey) return { ok: false, error: 'API 키 없음' };
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`;
    const res = await fetch(url);
    return { ok: res.ok };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── IPC: Unsplash API 테스트 ──────────────────────────────────
ipcMain.handle('settings:testUnsplash', async (event, apiKey) => {
  if (!apiKey) return { ok: false, error: 'API 키 없음' };
  try {
    const res = await fetch('https://api.unsplash.com/photos/random?count=1', {
      headers: { Authorization: `Client-ID ${apiKey}` },
    });
    return { ok: res.ok };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── IPC: Pexels/Pixabay API 테스트 (2026-08-20 신규, 개발자 전용) ──────
// 이미지 플랫폼 다중화 실험을 위한 키 연결 확인용 — isDev가 아니면 아예
// 차단(다른 개발자 전용 IPC와 동일한 이중 가드 패턴).
ipcMain.handle('settings:testPexels', async (event, apiKey) => {
  if (!isDev) return { ok: false, error: '개발 모드 전용 기능입니다.' };
  if (!apiKey) return { ok: false, error: 'API 키 없음' };
  try {
    const res = await fetch('https://api.pexels.com/v1/curated?per_page=1', {
      headers: { Authorization: apiKey },
    });
    return { ok: res.ok };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('settings:testPixabay', async (event, apiKey) => {
  if (!isDev) return { ok: false, error: '개발 모드 전용 기능입니다.' };
  if (!apiKey) return { ok: false, error: 'API 키 없음' };
  try {
    const res = await fetch(`https://pixabay.com/api/?key=${encodeURIComponent(apiKey)}&q=test&per_page=3`);
    if (!res.ok) return { ok: false };
    const data = await res.json();
    return { ok: Array.isArray(data.hits) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── 글 생성 프롬프트 공통 조각 (2026-07-07: 중복 프롬프트 정리) ───────
// 여러 생성/재생성 분기에 토씨 하나 안 틀리고 반복되던 문구를 상수로 분리.
// 규칙이 여러 곳에 중복될수록 서로 미세하게 어긋난 버전이 늘어나 AI가 헷갈릴
// 여지가 커진다는 판단 하에, 페르소나 문장과 제목 작성 규칙만 공통화함.
// 2026-07-22 신규: AI_PERSONA에 실제 현재 날짜를 주입. 배경 — 실사용
// 테스트에서 실제로는 2026년인데 생성된 글 본문에 "이천이십사년에도",
// "2024년 올해는"처럼 AI 학습 시점 기준의 과거 연도가 "올해"·"최근"이란
// 표현과 함께 그대로 섞여 나오는 문제가 확인됨(수동 모드는 검수로 걸러도
// 완전자동 모드는 그대로 발행되어 품질 저하로 이어짐). AI_PERSONA는 전체
// 생성/섹션 재생성/썸네일 문구/구조·글자수 보정 재시도 등 사실상 모든
// AI 프롬프트 앞에 공통으로 붙는 유일한 지점이라, 여기 한 곳에 현재 날짜와
// 경고 문구를 넣는 것으로 모든 생성 경로를 한 번에 커버함(앱은 매번 완전
// 재시작 후 테스트하는 사용 패턴이라, 모듈 로드 시 1회 계산해도 날짜가
// 오래된 채로 남을 위험은 낮음).
const AI_PERSONA = (() => {
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth() + 1, d = now.getDate();
  return `당신은 한국어로만 글을 쓰는 네이버 블로그 SEO 전문 작가입니다. 반드시 한글만 사용하세요.
- [현재 날짜 - 절대 준수] 오늘은 ${y}년 ${m}월 ${d}일입니다. 글에서 "올해", "최근", "요즘", "이번 해"
  같은 표현이나 특정 연도를 언급할 때는 반드시 이 날짜를 기준으로 정확하게 작성하세요. 당신이
  학습한 시점에 남아있는 오래된 연도(예: 2023년, 2024년, 2025년)를 습관적으로 "올해"인 것처럼
  쓰지 마세요 — "올해"라고 쓰면 반드시 ${y}년을 의미해야 합니다. 연도를 굳이 밝힐 필요가 없다면
  아예 연도를 언급하지 않는 것도 좋은 선택입니다.
- [연도 반복 금지 - 2026-07-22 신규] 연도를 언급하더라도 글 전체에서 반복적으로
  꺼내지 말 것 — 꼭 필요한 경우에도 전체 글에서 딱 1회 정도만 자연스러운
  문맥에 언급하고, 나머지 문장에서는 연도 없이 서술하세요. "2026년 현재",
  "2026년 한 해 동안"처럼 연도를 여러 번 끼워 넣는 것은 부자연스러운
  AI 문체로 보이니 피하세요.`;
})();
// 2026-08-14 수정: "핵심 키워드" 단문 배치 방식 → 롱테일 키워드(3단어 이상
// 구체적 조합) 방식으로 전환. 배경 — 저지수(최근 발행 이력이 짧은) 블로그는
// 경쟁이 치열한 짧은 핵심 키워드로는 상위 노출이 어렵고, 검색 의도가 뚜렷한
// 롱테일 키워드가 신생/저지수 블로그에 유리하다는 SEO 조언에 따라 사용자가
// 요청. 동시에 "AI가 기계적으로 만든 것 같은" 정형화된 제목 패턴("완벽 정리",
// "TOP 10" 등)을 피하고 실제 블로거가 자연스럽게 붙인 듯한 어투로 쓰도록
// 규칙 추가.
// 2026-08-20 수정: 기존 제목 규칙이 "검색엔진이 정확히 찾는 제목"(SEO 롱테일)
// 위주였고 "사람이 클릭하고 싶어지는 제목"(궁금증 유발)은 예시 수준으로만
// 권장돼 실제로는 잘 반영 안 되던 문제 — 사용자가 "블로그 운영자들이 흔히
// 말하는 '읽고 싶은 글을 써라·궁금증을 유발하는 제목을 써라' 원칙에 지금
// 규칙이 부합하는가" 질문, 부족하다고 진단 후 합의. 시의성과 무관해 이슈성/
// 에버그린 어디에나 통하는 후킹 기법 4종(질문형 마무리/정보 격차/구체적
// 수치 대비/상황·시점 긴장감)을 정의해 "최소 1개 이상 필수 반영"으로 격상.
const TITLE_RULE_BLOCK = `- [제목 작성 규칙 - SEO 최적화, 롱테일 키워드]
  · 제목 구성 공식: [롱테일 키워드] + [타겟층·상황] + [매력적인 후킹 포인트] 조합으로 작성
  · [롱테일 키워드 필수] 짧은 단일 키워드(예: "반도체 투자")를 그대로 제목에
    쓰지 말 것. 위에 주어진 키워드와 주제를 조합해, 검색 의도가 뚜렷하게
    드러나는 3단어 이상의 구체적인 조합(예: "반도체 투자 시기 놓쳤을 때
    대처법"처럼 상황·조건·대상이 담긴 형태)으로 만들어 제목 앞부분에 배치할 것
  · 길이는 30~50자
  · [연도 삽입 주의 - 2026-07-22 신규] 키워드에 연도(예: "2026")가 포함되어
    있다는 이유만으로 기계적으로 제목에 넣지 말 것 — 정말 자연스럽게 읽히는
    경우에만 최대 1회 사용하고, 어색하면 연도를 빼고 키워드의 핵심 부분만
    사용할 것(예: "2026 식자재마트 할인" → "식자재마트 할인")
  · [AI스러운 정형화 패턴 금지 - 사람이 쓴 것처럼, 2026-08-14 신규] "완벽 정리",
    "총정리", "TOP 10", "~하는 이유 5가지", "몰랐던 꿀팁", "필수 아이템"처럼
    뻔한 SEO·어그로형 템플릿을 기계적으로 붙이지 말 것. 실제 블로거가 자기
    경험·상황에서 자연스럽게 떠올려 붙인 듯한 어투로 쓸 것
  · [궁금증 유발 기법 - 최소 1개 이상 필수 반영, 2026-08-20 신규] "내가 쓰고
    싶은 글"이 아니라 "남이 읽고 싶은 글"이 되려면 제목만 보고도 클릭하고
    싶어져야 함. 아래 4가지 기법 중 최소 1개 이상을 자연스럽게 녹여 쓸 것
    (전부 시의성과 무관한 기법이라 이슈성·에버그린 주제 어디에나 동일하게
    적용할 것):
    1) 질문형 마무리 — 답을 다 주지 않고 여운을 남기는 질문으로 끝맺기
       (예: "~해도 될까?", "~어떻게 해야 할까?")
    2) 정보 격차 — 제목에 결론·방법·수치를 전부 드러내지 말고, 본문에서
       풀릴 내용을 예고만 할 것(예: "~하는 이유"는 이유를 예고만 하고
       구체적인 내용은 본문에서 밝힐 것 — 제목만 보고 답이 다 유추되게
       하지 말 것)
    3) 구체적 수치를 통한 대비 — "TOP 10"류 리스트형은 계속 금지하되,
       "2주 만에", "3번째 시도에서"처럼 문장 속에 자연스럽게 녹인 구체적
       숫자는 신빙성과 궁금증을 동시에 주므로 허용/권장
    4) 상황·시점 기반 긴장감 — 위 "타겟층·상황" 요소를 살려 "이게 내
       얘기인가?" 하는 긴장감이 들도록 구체적인 순간·조건을 짚을 것
       (예: "~때", "~시기", "~직전/직후")
  · 예: "반도체 투자 시기 놓쳤을 때 대처법, 지금 시작해도 될까?"`;

// 2026-07-08 신규: 제목/도입부/본문/마무리/썸네일 문구 전체에 공통으로
// 적용되는 "AI스러운 표현 금지" 규칙. 사용자가 실제 생성 결과에서 "모든
// 것" 같은 상투적 표현이 반복된다고 지적 — 기존에는 "~해드릴게요",
// "물론입니다" 정도만 예시로 들었는데 너무 짧아 효과가 약했던 것으로
// 판단, 구체적인 금지어 목록을 늘리고 모든 프롬프트 분기(전체 생성,
// 제목 재생성, 썸네일 문구 재생성, intro/body/conclusion 재생성)에서
// 공유하도록 모듈 레벨 상수로 승격.
const AI_CLICHE_BAN = `- [AI스러운 상투적 표현 금지 - 절대 준수] 아래와 같은 AI 특유의 뻔하고 과장된
  표현은 사용하지 말 것 — 실제 경험자가 구체적으로 설명하듯 자연스럽게 작성
  · 금지 표현(예시): "모든 것", "여러분", "이 글을 통해", "다시 한 번 강조하지만",
    "정리해보면", "결론적으로", "무엇보다도", "~해드릴게요", "물론입니다",
    "다양한 방법이 있습니다", "다양하게 활용할 수 있습니다"
  · 위 표현을 쓰고 싶어질 때는 대신 구체적인 대상・숫자・사례・방법을 직접 언급할 것`;

// 본문(body)의 3단계 구조 개수 고정 규칙 — 전체 생성 / 본문 단독 재생성에만
// 사용. intro·conclusion 재생성 시에는 "## 소제목 1개 + 문단"만 허용되므로
// 이 규칙까지 같이 보내면 서로 맞지 않는 지시가 섞여 혼란을 줄 수 있어
// commonInstructions에서 분리함(2026-07-07, 중복/불필요 프롬프트 정리).
// 2026-07-07 추가: generatePostContent()의 구조 보정 재시도 프롬프트에서도
// 재사용하기 위해 buildPrompt() 밖 모듈 레벨 상수로 승격.
const structureCountRule = `
  · [필수 - 구조 개수 고정, 반드시 지킬 것 — 2026-07-07 개수 재조정]
    - 본문은 대분류(##)를 정확히 2개로 구성
    - 각 대분류(##) 바로 아래에는 중분류(###)를 정확히 2개
    - 각 중분류(###) 바로 아래에는 소분류(####)를 정확히 1개
    - [필수] 대분류(##) 제목 바로 다음 줄에는 중분류(###)로 넘어가기 전에
      반드시 최소 1문장 이상의 짧은 도입 문단(마크다운 기호 없는 순수
      텍스트)을 먼저 작성할 것 — 대분류 제목 바로 아래에서 곧바로
      중분류가 시작되는 구조는 금지
    - 각 소분류(####) 바로 아래에는 반드시 최소 2문장 이상의 본문 문단
      (마크다운 기호 없는 순수 텍스트, 필요시 불릿 ▪ 병행 가능)이 뒤따라야 함
    - [SEO] 대분류/중분류 제목에는 가능한 한 관련 키워드(연관 검색어)를
      자연스럽게 포함시킬 것 (예: "○○란 무엇인가요?", "○○ 활용하는 핵심
      방법" 형태 — 단순 주제어 나열이 아니라 키워드가 포함된 문장형으로 작성)
  · [중요] 대분류(##)/중분류(###)/소분류(####) 제목은 절대로 내용 없이
    다음 제목으로 바로 넘어가지 말 것 — 제목만 덩그러니 있고 그 아래
    아무 내용 없이 다음 제목이 시작되는 구조는 금지
  · [정보 밀도 강화 - 필수, 2026-07-22 신규] 본문 안에 최소 1곳 이상,
    ▪ 불릿을 활용한 "단계별 절차"(예: "▪ 1단계: ...", "▪ 2단계: ...") 또는
    "항목별 비교"(예: "▪ A 방법 — 장점: ..., 단점: ...", "▪ B 방법 — 장점:
    ..., 단점: ...")를 반드시 포함해 정보를 구조화할 것. 실제 표(table)
    형식은 사용하지 말 것 — 대신 ▪ 불릿을 줄 단위로 나열하는 방식으로
    비교/절차를 표현할 것(표는 발행 시 정상적으로 렌더링되지 않음).
    "이러면 좋고 저러면 좋습니다"처럼 막연하고 겉도는 서술로 뭉뚱그리지
    말고, 독자가 바로 실행할 수 있는 구체적인 절차나 명확한 비교 기준으로
    제시할 것.`;

// ── Gemini 프롬프트 빌더 ─────────────────────────────────────
function buildPrompt({ topic, keywords, tone, writingStyle, personalExp, sentenceStyle, targetMin, targetMax, section, currentResult, referenceItems, customStyleSummary }) {
  // 2026-07-22 신규: 사용자가 "감성형으로 설정했는데 정보형처럼 딱딱하게
  // 나온다"고 지적 — 기존엔 "감성형(감정 표현 풍부)" 한 줄뿐이라 AI에게
  // 실제로 문체를 바꿀 구체적 지침이 없었음. 각 톤에 실행 가능한 구체적
  // 작성 지침을 추가해 보강.
  // 2026-08-25 재정리: 실사용 결과 일상형/감성형이 거의 구분되지 않고
  // 모든 톤이 "-습니다/-했다"체로 딱딱하게 나온다는 지적 — 원인은 종결
  // 어미(말투) 결정을 톤이 아니라 별도의 "문체"(writingStyle) 설정에
  // 맡기고 있었고 그 기본값(자동 혼합)이 구체적 기준 없이 AI에게 위임돼
  // 있었기 때문. 이제 각 톤 정의 안에 기본 종결어미까지 직접 지정하고,
  // 일상형(사실 위주 대화체)과 감성형(감정·분위기 위주 대화체)을 예시
  // 문장까지 넣어 층을 나눔.
  const toneMap    = {
    info: '정보형(객관적 사실 중심) — 불필요한 감정 표현 없이 사실·수치·절차를 명확하게 전달. 종결어미는 "~합니다/~됩니다" 같은 문어체를 기본으로 하되, 계속 반복되어 딱딱해 보이지 않도록 "~인데요/~하죠"를 가끔 섞어 리듬을 줄 것. 감탄사·1인칭 소감은 쓰지 말 것',
    daily: '일상형(친구에게 편하게 얘기하듯, 사실·경험 위주) — 종결어미는 해요체("~했어요", "~하더라고요", "~인데요")를 기본으로 하고 "~습니다"체는 거의 쓰지 말 것. 실제 있었던 일을 시간 순서대로 편하게 이야기하듯 서술하고 "그러다가", "근데" 같은 일상 대화체 연결어를 적극 사용할 것. 오감 묘사나 여운 있는 감탄은 최소화 — 사실과 경험을 편하게 전달하는 데 집중',
    review: '리뷰형(장단점 분석) — 실제로 써본 사람 시점에서 해요체 위주로 장단점을 솔직하게 비교 평가. "좋았어요/아쉬웠어요"처럼 구체적 평가 어미를 사용하고, 지나치게 딱딱한 결론형 문장(~합니다)은 피할 것',
    emotional: '감성형(감정·분위기 표현 중심) — 일상형과 마찬가지로 해요체를 기본 어미로 쓰되, 그 위에 오감 묘사·감탄사·여운을 반드시 얹을 것. 예: "~하는 느낌이었어요", "생각보다 훨씬 ~하더라고요", "괜히 뭉클했어요". 사실을 나열하기보다 그 순간 느낀 감정과 분위기를 우선적으로 묘사할 것. 감탄사(우와, 와, 헉)나 느낌표는 과하지 않게 1~2회 정도 자연스럽게 사용 가능',
  };
  // 2026-08-24 신규: "사용자" 톤 — 가져온 파일에서 학습해 저장해둔
  // 문체 요약(customStyleSummary)이 있으면 그걸 그대로 지침으로 사용.
  // 학습된 프로필이 없는 상태에서 "사용자" 톤이 선택된 경우(예외적
  // 상황)에는 정보형으로 안전하게 폴백.
  const toneLabel = (tone === 'custom' && customStyleSummary)
    ? `사용자 지정 문체 — 아래는 이 사용자가 실제로 쓴 글을 분석해 학습한 문체 특징이다. 이 특징을 최대한 그대로 따라 글을 쓸 것: ${customStyleSummary}`
    : (toneMap[tone] || toneMap.info);
  // 2026-08-25 수정: "자동"의 기존 지시("구어체와 문어체를 자연스럽게
  // 혼합")가 기준 없이 AI에게 위임되면서 위 toneMap이 방금 지정한 종결
  // 어미 지침과 충돌·희석되는 문제가 있었음 — "자동"일 때는 톤이 이미
  // 정한 어미를 그대로 따르도록 명시해 우선순위를 분명히 함. 사용자가
  // 구어체/문어체를 명시적으로 고른 경우에는 기존처럼 그 선택이 우선.
  const styleMap   = { auto: '위 "글 톤"이 이미 정한 종결어미를 그대로 따를 것(별도로 구어체·문어체를 다시 섞으려 하지 말 것)', colloquial: '구어체 위주(~했어요, ~인데요)', formal: '문어체 위주(~합니다, ~됩니다)' };
  const expMap     = { auto: '자연스럽게 적당히 삽입', many: '많이 삽입(리뷰 느낌)', few: '최소한으로 삽입', none: '경험담 없이 순수 정보 중심' };
  const sentMap    = { auto: '짧은 문장과 긴 문장을 랜덤하게 혼합', short: '짧은 문장 위주로 템포감 있게', long: '긴 문장 위주로 상세하게' };
  const kwStr      = keywords && keywords.length ? keywords.join(', ') : '없음';

  // 2026-08-04 신규(사용자 요청): 해시태그 20~30개 고정 생성이 "기계적
  // 패턴"으로 보일 수 있다는 지적에 따라, 발행마다 8~15개 사이에서
  // 목표 개수를 무작위로 뽑아 매번 다른 개수가 생성되도록 함.
  const hashtagTarget = 8 + Math.floor(Math.random() * 8); // 8~15

  // 2026-07-22 신규: "글감 수집" 기능이 실제로 수집해둔 실제 블로그 글
  // 제목/요약을 참고 자료로 활용 — 지금까지는 자동화 루프가 keyword_text
  // (검색 키워드 문자열)만 주제로 넘기고, 같이 저장된 실제 수집 내용은
  // 버려지고 있었음(사용자 지적으로 발견). generatePostContent()가
  // research_items에서 topic과 일치하는 항목을 조회해 여기로 전달하면,
  // AI가 완전히 빈손으로 지어내는 대신 실제 존재하는 글을 참고하도록 함.
  const referenceContext = (referenceItems && referenceItems.length)
    ? `- [참고 자료 - 실제 검색된 관련 글] 아래는 "${topic}"에 대해 실제로 존재하는
  블로그 글의 제목과 요약입니다. 이 내용을 참고해서 더 구체적이고 사실에
  가까운 정보를 담되, 아래 내용을 그대로 베끼지 말고 자신의 글로 새로
  풀어써서 작성할 것. 아래에 없는 세부 수치・업체명・가격은 확신 없이
  지어내지 말 것.
${referenceItems.map((r, i) => `  ${i + 1}. ${r.title}${r.summary ? ` — ${r.summary}` : ''}`).join('\n')}
`
    : '';

  // 2026-07-24 신규(사용자 요청): 리뷰형 톤일 때만 제휴마케팅에 특화된
  // 구조 지침을 추가("가벼운 버전" — 기존 ##/###/####/▪ 렌더링 구조는
  // 그대로 유지하고 AI 글쓰기 지침만 강화). 사용자가 참고로 보여준 원안
  // (제품 개요/경쟁 제품 비교를 표로 정리)은 채택하지 않음 — 실제
  // 삽입되는 제휴 상품(쿠팡/알리 API 검색 결과)은 글 내용과 완전히
  // 별개로 결정되는데, AI가 특정 제품의 구체적 스펙・가격을 서술하면
  // 실제 삽입된 상품과 안 맞는 경우가 생길 위험이 크다고 판단(사용자와
  // 협의 완료) — 그래서 특정 제품을 단정적으로 설명하는 대신 일반적인
  // 선택 기준・사용 경험 위주로 쓰도록 유도.
  const reviewToneGuide = tone === 'review' ? `
- [리뷰형 전용 구조 지침 - 2026-07-24 신규, 제휴마케팅 특화]
  · 도입부는 독자의 고민이나 궁금증에 먼저 공감하며 시작할 것(예: "~때문에
    고민이셨다면" 같은 화법으로 독자의 상황을 먼저 짚어줄 것)
  · 본문 중 최소 한 구간은 실제로 써본 사람의 시점에서 구체적인 사용 경험
    (E-E-A-T: 실제 경험・전문성이 느껴지는 디테일)을 담을 것 — 막연한
    칭찬이 아니라 "이럴 때 특히 좋았다/아쉬웠다"처럼 구체적 상황 묘사
  · 장점만 나열하지 말고 단점이나 아쉬운 점도 최소 1가지 이상 솔직하게
    포함할 것 — 이는 신뢰도를 높이는 리뷰의 핵심 요소
  · [중요] 특정 제품의 정확한 스펙・가격・모델명을 단정적으로 서술하지
    말 것 — 본문과 별개로 실제 제휴 상품이 자동으로 삽입되므로, 서로
    다른 제품처럼 보일 위험이 있음. 대신 "이런 기능/특징을 가진 제품을
    고를 때"처럼 일반적인 선택 기준 위주로 서술할 것
  · 마무리는 지금까지 설명한 선택 기준이나 후기를 바탕으로, 독자가 직접
    확인해보고 싶어지도록 자연스럽게 유도하는 문장으로 끝맺을 것(과도한
    광고 문구나 직접적인 구매 강요 표현은 피할 것)
` : '';

  const commonInstructions = `
- [언어 규칙 - 절대 최우선 준수, 위반 시 전체 거부]
  · 반드시 순수 한국어(한글)로만 작성할 것 — 예외 없음
  · 영어 단어·표현·약어 완전 금지 (예: "OK", "tip", "point", "style" 등 모두 금지)
  · [예외 - 2026-09-12 신규, 기술 약어/규격명] 단, USB・HDMI・LED・CPU・GPU・
    SSD・HDD・API・URL・PDF・RGB・GPS・VR・AR・NFC 같은 국제 통용 기술
    약어/규격 명칭은 원래의 로마자 그대로 표기할 것 — "유에스비",
    "에이치디엠아이"처럼 한글로 발음대로 풀어쓰지 말 것. 이 예외는 이런
    기술 약어에만 적용되고, 그 외 일반 영어 단어·표현에는 적용되지 않음
  · 베트남어·일본어·중국어·기타 외국어 완전 금지 (예: rát, được, の, 的 등)
  · 한자(漢字) 완전 금지 — 음독·훈독 모두 금지
  · 외래어는 반드시 한글 표기 (이미 한국어화 된 단어만 허용: 예 커피, 택시)
  · 알파벳·악센트 문자(à á â ã ä å 등) 완전 금지 (단, 위에서 예외로 허용한
    기술 약어/규격 명칭은 제외)
- [구조 형식 - 3단계 제목 체계, 반드시 줄 시작에 작성]
  · 대분류: ## 제목명   (색상 박스로 표시됨)
  · 중분류: ### 제목명  (회색 박스로 표시됨)
  · 소분류: #### 제목명 (밑줄 텍스트로 표시됨)
  · 불릿: ▪ 내용       (줄 시작에 ▪ 한 칸 띄고 내용)
  · 인용구(2026-08-25 신규): ❝ 내용 ❞ (본문(body)에서만, 섹션당 최대 1회만
    사용 — 남용하지 말고 정말 핵심을 찌르는 한 문장·명언 같은 문장에만 쓸 것.
    예: ❝ 습도만 잘 맞춰줘도 반은 성공이다 ❞)
  · 일반 문단: 마크다운 기호 없이 순수 한글 텍스트
  · **, \`, —, *, _ 기호 절대 사용 금지 (## ### #### ▪ ❝❞ 만 허용)
  · 제목 마커(## ### ####)와 인용구(❝❞)는 반드시 줄의 맨 앞에 단독으로 작성할 것
- [글 톤 - 필수 준수, 문체 전체에 반영] ${toneLabel}
${reviewToneGuide}- 문체: ${styleMap[writingStyle] || styleMap.auto}
- 개인 경험담: ${expMap[personalExp] || expMap.auto}
${personalExp !== 'none' ? `- [경험담 구체화 규칙 - 2026-09-12 신규, 필수 준수] 개인 경험담을 넣을 때는
  뭉뚱그린 일반론이 아니라 실제 겪은 일처럼 아래 요소를 반드시 포함할 것
  · 계기: 왜/언제 하게 됐는지 구체적인 기간・횟수・상황을 문장에 포함
    (예: "3년 만에 바꾸면서", "지난주에 처음 써보고")
  · 사소한 단점이나 아쉬웠던 점을 최소 1가지 포함 — 장점만 나열하지 말 것
  · 그 경험을 통해 실제로 느낀 구체적인 변화나 인상을 서술할 것` : ''}
- 문장 길이: ${sentMap[sentenceStyle] || sentMap.auto}
- 주요 키워드: ${kwStr}
- [키워드 삽입 규칙 - 필수] 위 키워드 각각을 글 전체에 최소 3~5회 이상 자연스럽게
  삽입하며, 전체 분량 대비 키워드 밀도는 3~5% 내외를 유지할 것
  · 도입부(intro)는 첫 100자 이내에 핵심 키워드를 최소 1회 자연스럽게 포함할 것
  · 제목, 도입부, 본문 소제목, 본문 내용, 마무리에 골고루 분산
  · 키워드 그대로 또는 조사 결합 등 자연스럽게 활용
  · [연도 포함 키워드 주의 - 2026-07-22 신규] 키워드 중 연도(예: "2026")가 포함된
    것이 있다면 그 문자열을 기계적으로 그대로 반복 삽입하지 말 것 — 연도가
    붙은 키워드는 글 전체에서 최대 1회만 자연스러운 문맥에 사용하고, 나머지
    삽입은 연도를 뺀 형태(예: "2026 식자재마트 할인" → "식자재마트 할인")로
    자연스럽게 풀어서 쓸 것. 3~5회 삽입 규칙을 지키려고 연도 포함 문자열을
    억지로 반복하지 말 것
- [핵심 답변 우선 배치 - 2026-08-25 신규] 독자가 이 글을 찾은 이유(가장 궁금해할
  질문)에 대한 핵심 답변이나 결론을 도입부(intro) 안에서 최대한 일찍 명확하게
  제시할 것 — 배경 설명이나 군더더기를 먼저 늘어놓고 나중에야 본론을 꺼내는 구성은
  피할 것. "결론 먼저 → 근거·디테일·경험담으로 확장"하는 순서를 지킬 것(뒤에
  이어지는 상세 설명까지 생략하라는 뜻은 아님). 이렇게 써야 독자가 빠르게 필요한
  정보를 얻어 이탈하지 않고, 검색 요약(AI 브리핑 등)에도 인용되기 쉬워짐.
- [마무리 작성 규칙 - SEO] 마무리(conclusion) 문단에는 핵심 키워드를 다시 한 번
  자연스럽게 언급하고, 마지막 문장은 독자의 댓글・공감을 유도하는 질문형
  문장으로 마무리할 것
- [마무리 클리셰 금지 - 2026-09-12 신규, 절대 준수] 아래와 같은 AI 특유의
  교훈적・원론적 요약 멘트로 글을 맺지 말 것
  · 금지 표현(예시): "~하시길 바랍니다", "~에 도움이 되셨기를 바랍니다",
    "건강한 삶/일상으로 돌아가는 길", "~하는 하루 되세요", "늘 건강하시길
    바랍니다", "행복한 하루 보내세요" 류의 도덕적・원론적 덕담 전체
  · 대신 아래 방식 중 하나를 자연스럽게 골라 실제 블로거처럼 마무리할 것
    (매번 다른 방식을 무작위로 선택 — 특정 문구를 고정적으로 반복하지 말 것)
    1) 다음에 시도해볼 계획을 구체적으로 언급 (예: "다음엔 ~도 직접 써볼
       예정입니다")
    2) 독자의 궁금한 점이나 경험을 댓글로 유도 (예: "~한 경험 있으신 분은
       댓글로 알려주세요")
    3) 자신의 최종 판단이나 소감을 짧고 담백하게 한 문장으로 정리
    4) 관련해서 다음에 다룰 만한 주제를 자연스럽게 언급하며 여운을 남김
- [사실 정확성 - 절대 준수, 2026-07-22 신규] 지금 당장의 정확한 가격,
  특정 업체·플랫폼명, 오늘 기준 수치처럼 검증되지 않은 구체적 사실을
  확신 있게 단정하지 말 것. 그런 내용이 필요하면 "보통", "일반적으로",
  "~하는 경향이 있다"처럼 안정적이고 시간이 지나도 잘 변하지 않는
  일반 원칙 위주로 구체적으로 서술할 것 — 확실하지 않은 것을 그럴듯하게
  지어내는 것보다, 검증된 원칙을 명확하게 설명하는 것이 우선이다.
  [주의 - 2026-07-22 신규] 이 규칙은 검증되지 않은 구체적 수치·업체명·
  가격에만 적용되는 것이며, 위에서 지정한 "글 톤"(예: 감성형)의 문체
  자체를 딱딱한 설명체로 바꾸라는 뜻이 아님 — 사실을 다룰 때만 신중하게
  쓰고, 감정 표현이나 개인적 소감은 선택된 톤에 맞게 자유롭게 표현할 것.
  [예외 - 2026-08-19 신규] 단, 아래 "참고 자료"가 함께 제공된 경우 그
  안에 등장하는 구체적 사실(기관명・지역명・제도명 등)은 이 규칙의 대상이
  아님 — 실제 검색된 자료에 있는 내용이므로 확신 있게 활용해 "지자체
  지원금"처럼 원래 구체적인 대상을 짚어야 유용한 주제라면 참고 자료에
  나온 지역・기관명을 실제로 언급하며 구체적으로 서술할 것. 이 규칙은
  참고 자료 등 근거가 전혀 없는데 그럴듯하게 지어내는 경우만 막기 위한
  것이다.
${referenceContext}${AI_CLICHE_BAN}
- JSON 형식으로만 응답할 것`;

  // 본문(body)의 3단계 구조 개수 고정 규칙은 모듈 레벨 structureCountRule
  // 상수를 사용(2026-07-07: generatePostContent()의 구조 보정 재시도에서도
  // 재사용하기 위해 이 함수 밖으로 승격 — 값은 그대로, 정의 위치만 이동).

  if (!section) {
    // 전체 생성
    return `${AI_PERSONA}
주제 "${topic}"에 대한 블로그 글을 작성해 주세요.

요구사항:
${commonInstructions}${structureCountRule}
- [글자수 규칙 - 절대 준수] 전체 글자수(공백 제외): ${targetMin}~${targetMax}자
  · intro(도입부): 최소 ${Math.round(targetMin * 0.15)}자 이상
  · body(본문): 최소 ${Math.round(targetMin * 0.6)}자 이상 — 핵심 내용이므로 충분히 상세하게
  · conclusion(마무리): 최소 ${Math.round(targetMin * 0.1)}자 이상
  · 각 섹션을 유익한 내용으로 충분히 채울 것 (같은 말 반복 금지)
${TITLE_RULE_BLOCK}
- 해시태그: 주제/키워드 관련 정확히 ${hashtagTarget}개 생성 (한글 해시태그, 개수를 반드시 지킬 것)

다음 JSON 형식으로만 응답하세요 (모든 값은 반드시 순수 한국어):
{
  "title": "SEO 최적화된 제목 (30~50자, 한글만)",
  "thumbText": "썸네일 이미지에 들어갈 별도 문구 — 공백 제외 글자 수를 반드시 세어서 정확히 18~20자 범위로 작성(17자 이하·21자 이상 금지), 핵심 키워드 최소 1개 포함(키워드에 연도가 있어도 억지로 넣지 말고 자연스러울 때만 사용), 제목과 똑같은 문장이 아니라 더 짧고 임팩트 있게 축약, 조사나 연결어미(~는/~와/~에/~하고 등)로 끝나 미완성처럼 보이지 않도록 반드시 자연스럽게 완결된 형태로 마무리, 마크다운 기호 없는 한 줄 평문, 한글만",
  "intro": "도입부 — ## 대분류 소제목과 문단으로 구성 (한글만, 외국어·한자 금지)",
  "body": "본문 — ## 대분류, ### 중분류, #### 소분류, ▪ 불릿으로 3단계 구조화, 꼭 필요한 곳 1회만 ❝ 인용구 ❞ 사용 가능 (한글만)",
  "conclusion": "마무리 — ## 대분류 소제목과 문단으로 구성 (한글만, 외국어·한자 금지)",
  "hashtags": ["#한글해시태그1", "#한글해시태그2", ...],
  "links": [
    {"name": "사이트이름1", "url": "https://..."},
    {"name": "사이트이름2", "url": "https://..."},
    {"name": "사이트이름3", "url": "https://..."}
  ]
}
links는 주제와 직접 관련된 공식 사이트·정부기관·뉴스·가이드 사이트를 3~5개 포함하세요. 실제로 존재하는 URL만 사용하세요. url은 반드시 대표 메인 홈페이지 주소만 사용하세요(예: https://www.mofa.go.kr/ — 세부 페이지·하위 경로 금지, 예: https://www.mofa.go.kr/wpge/... 형태는 사용하지 마세요). 세부 내용은 독자가 메인 사이트에서 직접 찾도록 안내만 하면 됩니다.`;
  } else if (section === 'title') {
    // 제목 재생성 — 도입부/본문/마무리와 달리 제목은 구조(##/###/▪) 없이
    // 줄바꿈 없는 한 줄 평문이어야 함(2026-07-03: commonInstructions의
    // 구조 지시를 그대로 물려받아 AI가 제목에도 소제목·불릿을 넣어버리는
    // 버그 확인 후 전용 분기 분리).
    const ctx = currentResult ? `현재 글 제목: "${currentResult.title}"` : '';
    return `${AI_PERSONA}
주제 "${topic}"에 대한 블로그 글의 "제목"만 새로 작성해 주세요.
${ctx}

요구사항:
- [언어 규칙 - 절대 최우선 준수] 반드시 순수 한국어(한글)로만 작성 — 영어·한자·기타 외국어 완전 금지
- [형식 규칙 - 절대 준수] 마크다운 기호(## ### #### ▪ ** \` — * _ 등) 절대 사용 금지 —
  결과는 줄바꿈 없는 한 줄의 평문 제목이어야 함
${TITLE_RULE_BLOCK}
- 주요 키워드: ${kwStr} — 최소 1개 이상 자연스럽게 포함
${AI_CLICHE_BAN}
- JSON 형식으로만 응답

다음 JSON 형식으로만 응답하세요:
{ "text": "새로 작성한 제목 (한글만, 마크다운 기호 없는 한 줄 평문)" }`;
  } else if (section === 'thumbText') {
    // 2026-07-08 신규: 썸네일 이미지에 들어가는 문구를 제목과 별도로
    // 재생성. 제목과 마찬가지로 마크다운 없는 한 줄 평문이어야 하지만,
    // 길이 제약(18~20자)과 "제목의 축약이 아니라 더 짧고 임팩트 있게"라는
    // 지시가 추가로 필요해 title과 분리된 전용 분기로 둠.
    const ctx = currentResult ? `현재 글 제목: "${currentResult.title}"${currentResult.thumbText ? `\n현재 썸네일 문구: "${currentResult.thumbText}"` : ''}` : '';
    return `${AI_PERSONA}
주제 "${topic}"에 대한 블로그 글의 "썸네일 이미지에 들어갈 문구"만 새로 작성해 주세요.
${ctx}

요구사항:
- [언어 규칙 - 절대 최우선 준수] 반드시 순수 한국어(한글)로만 작성 — 영어·한자·기타 외국어 완전 금지
- [형식 규칙 - 절대 준수] 마크다운 기호(## ### #### ▪ ** \` — * _ 등) 절대 사용 금지 —
  결과는 줄바꿈 없는 한 줄의 평문이어야 함
- [길이 규칙 - 이 요청에서 가장 중요한 규칙, 반드시 지킬 것] 공백을 제외한
  글자 수가 정확히 18~20자여야 합니다. 문구를 작성한 뒤 공백을 뺀 글자 수를
  스스로 세어 18~20자 범위인지 반드시 확인하고, 범위를 벗어나면 범위 안에
  들 때까지 고쳐 쓴 다음 최종 문구만 응답하세요. 17자 이하이거나 21자 이상인
  응답은 전부 잘못된 답변입니다.
- [끝맺음 규칙 - 절대 준수] 글자수를 맞추려고 조사나 연결어미(예: ~는, ~와,
  ~에, ~하고, ~하는)에서 뚝 끊어 미완성 문장처럼 끝내지 마세요. 조사 없이
  명사로 끝내는 것도, 그 명사 뒤에 이어질 서술어(완화/개선/해결/예방 등)가
  빠져서 의미가 끊긴 것처럼 보이면 안 됩니다(나쁜 예: "...재활 운동법으로
  통증" — 좋은 예: "...재활 운동법으로 통증 완화"). 반드시 뜻이 통하는
  완결된 형태로 자연스럽게 마무리한 뒤, 그 결과가 18~20자 범위인지 다시
  확인하세요. 범위와 자연스러운 끝맺음을 동시에 만족하지 못하면 문구 전체를
  다시 구성해서라도 두 조건을 모두 지키세요.
- 제목을 그대로 줄이거나 복사하지 말고, 더 짧고 임팩트 있는 별도 문구로 작성할 것
- [연도 삽입 주의 - 2026-07-22 신규] 키워드에 연도(예: "2026")가 포함되어 있다는
  이유만으로 기계적으로 넣지 말 것 — 자연스럽게 읽히지 않으면 연도를 빼고
  키워드의 핵심 부분만 사용할 것
- 주요 키워드: ${kwStr} — 최소 1개 이상 반드시 포함
${AI_CLICHE_BAN}
- JSON 형식으로만 응답

다음 JSON 형식으로만 응답하세요:
{ "text": "새로 작성한 썸네일 문구 (한글만, 공백 포함 18~20자, 마크다운 기호 없는 한 줄 평문)" }`;
  } else {
    // 섹션별 재생성 (intro/body/conclusion)
    const sectionMap = { intro: '도입부', body: '본문', conclusion: '마무리' };
    const ctx = currentResult ? `현재 글 제목: "${currentResult.title}"` : '';
    // 전체 생성 시에는 도입부/마무리 = "## 소제목 + 문단"만, 본문 = "##/###/####/▪ 3단계
    // 구조"로 섹션마다 다르게 지시하지만, commonInstructions는 4단계 구조를 전부 "허용된
    // 형식"으로만 안내할 뿐 섹션별 제한이 없다. 그래서 도입부만 재생성하면 AI가 본문
    // 스타일(### 소제목·▪ 불릿)을 섞어 넣는 문제가 있었음(2026-07-03 확인) — 섹션별로
    // 전체 생성 때와 동일한 구조 제한을 재생성 프롬프트에도 명시해 방지.
    const structureNote = (section === 'intro' || section === 'conclusion')
      ? `\n- [이 섹션 전용 형식 제한 - 절대 준수] "${sectionMap[section]}"는 ## 대분류 소제목 1개와 문단들로만 구성할 것 — ### #### 소제목이나 ▪ 불릿, ❝❞ 인용구는 본문(body)에서만 쓰는 형식이므로 이 섹션에는 사용하지 말 것`
      : '';
    const responseHint = section === 'body'
      ? '## 대분류·### 중분류·#### 소분류·▪ 불릿 3단계 구조 포함, 꼭 필요하면 ❝ 인용구 ❞ 1회 가능'
      : '## 대분류 소제목과 문단으로만 구성 (### #### ▪ ❝❞ 사용 금지)';
    // body 재생성만 구조 개수 고정 규칙 포함 — intro/conclusion은 애초에
    // 소제목 1개+문단 구조라 이 규칙이 적용될 여지가 없고, 같이 보내면
    // 서로 안 맞는 지시가 섞여 혼란만 준다.
    const countRule = section === 'body' ? structureCountRule : '';
    return `${AI_PERSONA}
주제 "${topic}"의 블로그 글에서 "${sectionMap[section]}" 부분만 새로 작성해 주세요.
${ctx}

요구사항:
${commonInstructions}${countRule}${structureNote}

다음 JSON 형식으로만 응답하세요 (값은 반드시 한국어):
{ "text": "새로 작성한 ${sectionMap[section]} 내용 (한글만, ${responseHint})" }`;
  }
}

// ── Gemini API 호출 ──────────────────────────────────────────
// JSON 문자열 내부의 제어문자를 이스케이프 (Llama 모델 출력 수리용)
function repairJsonControlChars(str) {
  let result = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escaped) { result += ch; escaped = false; continue; }
    if (ch === '\\' && inString) { result += ch; escaped = true; continue; }
    if (ch === '"') { inString = !inString; result += ch; continue; }
    if (inString) {
      const code = ch.charCodeAt(0);
      if (ch === '\n') { result += '\\n'; continue; }
      if (ch === '\r') { result += '\\r'; continue; }
      if (ch === '\t') { result += '\\t'; continue; }
      if (code < 32)  { continue; } // 나머지 제어문자 제거
    }
    result += ch;
  }
  return result;
}

function tryParse(str) {
  try { return JSON.parse(str); } catch {}
  try { return JSON.parse(repairJsonControlChars(str)); } catch {}
  // 2026-07-29 신규(실사용 확인 — 키워드 자동 생성에서 "Bad control
  // character in JSON" 파싱 실패가 반복 발생, 특히 주제에 띄어쓰기가
  // 있을 때 빈도가 더 높았음): repairJsonControlChars()는 큰따옴표
  // 안/밖을 직접 추적하는 방식이라, 응답 중간에 이스케이프 안 된
  // 따옴표 등으로 그 판정이 한 번 틀어지면 뒤쪽 제어문자를 못 잡아냄.
  // 안/밖 구분 없이 제어문자를 전부 이스케이프/제거하는 더 단순하고
  // 강한 방식으로 마지막 한 번 더 시도(안/밖 판정 자체가 필요 없어
  // 상태추적 오류에 영향받지 않음). 유니코드 이스케이프나 원시
  // 제어문자를 소스에 직접 쓰지 않도록 charCodeAt 비교로만 구현(편집
  // 도구가 제어문자를 그대로 옥기면서 생기는 문제를 예방).
  try {
    let bruteForced = '';
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      const code = str.charCodeAt(i);
      if (ch === '\n') { bruteForced += '\\n'; continue; }
      if (ch === '\r') { bruteForced += '\\r'; continue; }
      if (ch === '\t') { bruteForced += '\\t'; continue; }
      if (code < 32) { continue; }
      bruteForced += ch;
    }
    return JSON.parse(bruteForced);
  } catch {}
  return null;
}

function parseAIText(raw) {
  writeLog('INFO', 'AI', `응답 파싱 시작 (${raw.length}자): ${raw.slice(0, 120).replace(/\n/g, ' ')}`);

  // 1) <think>...</think> 제거 (Llama 계열 Chain-of-Thought)
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // 2) ```json ... ``` 코드 블록
  let m = text.match(/```json\s*([\s\S]*?)```/);
  if (m) { const r = tryParse(m[1].trim()); if (r) return r; }

  // 3) ``` ... ``` (언어 없는 코드 블록)
  m = text.match(/```\s*([\s\S]*?)```/);
  if (m) { const r = tryParse(m[1].trim()); if (r) return r; }

  // 4) { ... } 전체
  m = text.match(/(\{[\s\S]*\})/);
  if (m) { const r = tryParse(m[1]); if (r) return r; }

  // 5) 원문 전체
  const r = tryParse(text);
  if (r) return r;

  writeLog('ERROR', 'AI', `JSON 파싱 실패`, text.slice(0, 300));
  throw new Error(`AI 응답을 JSON으로 파싱할 수 없습니다.\n오류: Bad control character in JSON`);
}

function callGemini(apiKey, prompt, model, maxOutputTokens = 8192) {
  return new Promise((resolve, reject) => {
    try {
      const payload = JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.9, maxOutputTokens },
      });

      const req = net.request({
        method: 'POST',
        url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      });
      req.setHeader('Content-Type', 'application/json');

      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (res.statusCode !== 200) {
              const msg = data.error?.message || `HTTP ${res.statusCode}`;
              if (res.statusCode === 401 || res.statusCode === 403) return reject(new Error(`Gemini 인증 오류: ${msg}\n환경설정에서 API 키를 확인해 주세요.`));
              return reject(new Error(`Gemini 오류 [${model}]: ${msg}\n할당량 초과 시 환경설정에서 다른 모델이나 Groq로 전환하세요.`));
            }
            resolve(parseAIText(data.candidates?.[0]?.content?.parts?.[0]?.text || ''));
          } catch (e) {
            reject(new Error(`Gemini 응답 파싱 오류: ${e.message}`));
          }
        });
      });
      req.on('error', (err) => reject(new Error(`Gemini 네트워크 오류: ${err.message}`)));
      req.write(payload);
      req.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ── Groq API 호출 (OpenAI 호환) ──────────────────────────────
// 2026-07-20: llama-4-maverick/scout, llama-3.1-70b는 이미 단종(shutdown)됐고
// llama-3.3-70b-versatile/llama-3.1-8b-instant도 2026-08-16 단종 예정(Groq
// 공식 발표) — gemma2-9b-it는 2025-10-08에 이미 단종되어 예전부터 폴백2가
// 죽어있었음. Groq 권장 대체 모델인 openai/gpt-oss 계열로 전면 교체.
// 2026-09-29: qwen/qwen3.6-27b -> qwen/qwen3.8-27b 로 버전 갱신(공식 문서 확인,
// 무료 플랜 rate limit은 동일 1000rpm/250000tpm 유지).
const GROQ_MODELS = {
  'openai/gpt-oss-120b': { rpm: 1000, tpm: 250000, label: 'GPT-OSS 120B (고품질)' },
  'openai/gpt-oss-20b':  { rpm: 1000, tpm: 250000, label: 'GPT-OSS 20B (빠름, 폴백1)' },
  'qwen/qwen3.8-27b':    { rpm: 1000, tpm: 250000, label: 'Qwen3.8 27B (폴백2, Preview)' },
};

function callGroq(apiKey, prompt, model = 'openai/gpt-oss-120b', maxOutputTokens = 8192) {
  return new Promise((resolve, reject) => {
    try {
      const payload = JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.9,
        max_tokens: maxOutputTokens,
      });

      const req = net.request({ method: 'POST', url: 'https://api.groq.com/openai/v1/chat/completions' });
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('Authorization', `Bearer ${apiKey}`);

      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (res.statusCode !== 200) {
              const msg = data.error?.message || `HTTP ${res.statusCode}`;
              if (res.statusCode === 401) return reject(new Error(`Groq 인증 오류: ${msg}\n환경설정에서 Groq API 키를 확인해 주세요.`));
              return reject(new Error(`Groq 오류: ${msg}`));
            }
            resolve(parseAIText(data.choices?.[0]?.message?.content || ''));
          } catch (e) {
            reject(new Error(`Groq 응답 파싱 오류: ${e.message}`));
          }
        });
      });
      req.on('error', (err) => reject(new Error(`Groq 네트워크 오류: ${err.message}`)));
      req.write(payload);
      req.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ── OpenAI API 호출 ──────────────────────────────────────────
function callOpenAI(apiKey, prompt, model = 'gpt-4o', maxOutputTokens = 8192) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: maxOutputTokens,
      temperature: 0.7,
    });
    const req = net.request({
      method: 'POST',
      url: 'https://api.openai.com/v1/chat/completions',
    });
    req.setHeader('Content-Type', 'application/json');
    req.setHeader('Authorization', `Bearer ${apiKey}`);
    let raw = '';
    req.on('response', (res) => {
      res.on('data', (chunk) => { raw += chunk.toString(); });
      res.on('end', () => {
        try {
          const json = JSON.parse(raw);
          if (json.error) { reject(new Error(json.error.message || 'OpenAI 오류')); return; }
          resolve(parseAIText(json.choices?.[0]?.message?.content || ''));
        } catch (e) { reject(new Error('OpenAI 응답 파싱 실패: ' + raw.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── Claude API 호출 ──────────────────────────────────────────
function callClaude(apiKey, prompt, model = 'claude-sonnet-5', maxOutputTokens = 8192) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model,
      max_tokens: maxOutputTokens,
      messages: [{ role: 'user', content: prompt }],
    });
    const req = net.request({
      method: 'POST',
      url: 'https://api.anthropic.com/v1/messages',
    });
    req.setHeader('Content-Type', 'application/json');
    req.setHeader('x-api-key', apiKey);
    req.setHeader('anthropic-version', '2023-06-01');
    let raw = '';
    req.on('response', (res) => {
      res.on('data', (chunk) => { raw += chunk.toString(); });
      res.on('end', () => {
        try {
          const json = JSON.parse(raw);
          if (json.error) { reject(new Error(json.error.message || 'Claude 오류')); return; }
          resolve(parseAIText(json.content?.[0]?.text || ''));
        } catch (e) { reject(new Error('Claude 응답 파싱 실패: ' + raw.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── 통합 AI 호출 라우터 ───────────────────────────────────────
async function callAI(prompt, maxOutputTokens = 8192) {
  const store    = getStore();
  const provider = store.get('settings.aiProvider', 'gemini');

  if (provider === 'openai') {
    const apiKey = (store.get('settings.openaiKey', '') || '').trim();
    const model  = store.get('settings.openaiModel', 'gpt-6.2-sol');
    if (!apiKey) throw new Error('OpenAI API 키가 설정되지 않았습니다.\n환경설정에서 키를 입력해 주세요.');
    return callOpenAI(apiKey, prompt, model, maxOutputTokens);
  }

  if (provider === 'claude') {
    const apiKey = (store.get('settings.claudeKey', '') || '').trim();
    const model  = store.get('settings.claudeModel', 'claude-sonnet-5-5');
    if (!apiKey) throw new Error('Claude API 키가 설정되지 않았습니다.\n환경설정에서 키를 입력해 주세요.');
    return callClaude(apiKey, prompt, model, maxOutputTokens);
  }

  if (provider === 'groq') {
    const apiKey = (store.get('settings.groqKey', '') || '').trim();
    const primaryModel = store.get('settings.groqModel', 'openai/gpt-oss-120b');
    if (!apiKey) throw new Error('Groq API 키가 설정되지 않았습니다.\n환경설정에서 키를 입력해 주세요.');

    // 2026-07-20: 기존 폴백 체인(llama-3.1-8b-instant → gemma2-9b-it)이
    // gemma2-9b-it 단종(2025-10-08)으로 이미 죽어있었고, llama-3.1-8b-instant도
    // 2026-08-16 단종 예정이라 Groq 권장 대체 모델로 전면 교체.
    // 모델 폴백 순서: 설정 모델 → openai/gpt-oss-20b → openai/gpt-oss-120b
    const fallbackChain = [primaryModel];
    if (primaryModel !== 'openai/gpt-oss-20b') fallbackChain.push('openai/gpt-oss-20b');
    if (!fallbackChain.includes('openai/gpt-oss-120b')) fallbackChain.push('openai/gpt-oss-120b');

    let lastErr = null;
    for (const model of fallbackChain) {
      const effectiveMax = model === 'openai/gpt-oss-20b'
        ? Math.min(maxOutputTokens, 4000)
        : maxOutputTokens;
      try {
        const result = await callGroq(apiKey, prompt, model, effectiveMax);
        if (model !== primaryModel) writeLog('WARN', 'AI', `폴백 모델 사용: ${model}`);
        return result;
      } catch (e) {
        const isRateLimit = /rate.limit|429|quota|limit reached/i.test(e.message);
        writeLog('WARN', 'AI', `Groq [${model}] 오류`, e.message.slice(0, 120));
        lastErr = e;
        if (!isRateLimit) throw e;  // rate limit이 아닌 오류는 즉시 전파
        // rate limit이면 다음 모델로
      }
    }
    // 모든 모델 실패
    throw new Error(`Groq 일일 한도 초과 (모든 모델 시도 완료)\n잠시 후 다시 시도하거나 Gemini로 전환하세요.\n\n원인: ${lastErr?.message?.slice(0, 100) || ''}`);
  }

  // 기본: Gemini
  const apiKey = (store.get('settings.geminiKey', '') || '').trim();
  const primaryModel = store.get('settings.geminiModel', 'gemini-3.5-flash-lite');
  if (!apiKey) throw new Error('Gemini API 키가 설정되지 않았습니다.\n환경설정에서 키를 입력해 주세요.');

  // 2026-12-07 추가: Groq 공급자와 동일한 폴백 체인을 Gemini에도 추가 —
  // 기존엔 Gemini가 할당량 초과/과부하(quota·overloaded·high demand류)
  // 오류를 반환하면 재시도 없이 바로 전체 실패였음. 구글 공식 개발자
  // 포럼 확인 결과 이런 과부하 오류는 특정 모델 하나에 국한되지 않고
  // 여러 최신 모델(gemini-3.5-flash-lite, gemini-3.8-flash 등)에서
  // 광범위하게 보고되고 있어, "기본 모델 이름만 교체"보다 자동 폴백이
  // 더 근본적인 대응이라 판단함(2026-12-07 사용자 확인, AskUserQuestion
  // "자동 재시도 + 보조 모델 전환" 선택). 유료 전용 모델(gemini-3.1-
  // pro-preview, gemini-2.5-pro)은 과금 설정 여부를 알 수 없어 자동
  // 전환 대상에서 제외 — 무료 모델끼리만 전환한다.
  const geminiFallbackChain = [primaryModel];
  for (const m of ['gemini-3.6-flash', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite']) {
    if (!geminiFallbackChain.includes(m)) geminiFallbackChain.push(m);
  }

  let lastGeminiErr = null;
  for (const model of geminiFallbackChain) {
    try {
      const result = await callGemini(apiKey, prompt, model, maxOutputTokens);
      if (model !== primaryModel) writeLog('WARN', 'AI', `Gemini 폴백 모델 사용: ${model}`);
      return result;
    } catch (e) {
      const isOverload = /overloaded|quota|rate.?limit|resource_exhausted|unavailable|429|503|high demand|과부하|할당량/i.test(e.message);
      writeLog('WARN', 'AI', `Gemini [${model}] 오류`, e.message.slice(0, 120));
      lastGeminiErr = e;
      if (!isOverload) throw e;
    }
  }
  throw new Error(`Gemini 모델 전체 과부하/할당량 초과 (시도: ${geminiFallbackChain.join(', ')})\n잠시 후 다시 시도하거나 Groq로 전환하세요.\n\n원인: ${lastGeminiErr?.message?.slice(0, 100) || ''}`);
}

// ── IPC: Groq API 테스트 ─────────────────────────────────────
ipcMain.handle('settings:testGroq', (event, apiKey) => {
  if (!apiKey) return { ok: false, error: 'API 키 없음' };
  const key = apiKey.trim();
  writeLog('INFO', 'GROQ', `테스트 시작 — 키 길이: ${key.length}, 접두사: ${key.slice(0, 8)}`);
  return new Promise((resolve) => {
    try {
      const req = net.request({ method: 'GET', url: 'https://api.groq.com/openai/v1/models' });
      req.setHeader('Authorization', `Bearer ${key}`);
      req.setHeader('Accept', 'application/json');

      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          if (res.statusCode === 200) {
            resolve({ ok: true });
          } else {
            let msg = `HTTP ${res.statusCode}`;
            try { msg = JSON.parse(body)?.error?.message || msg; } catch {}
            writeLog('WARN', 'GROQ', `테스트 실패 ${res.statusCode}`, msg);
            resolve({ ok: false, error: msg });
          }
        });
      });
      req.on('error', (err) => {
        writeLog('ERROR', 'GROQ', '테스트 네트워크 오류', err.message);
        resolve({ ok: false, error: err.message });
      });
      req.end();
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
});

// ── IPC: OpenAI API 테스트 ───────────────────────────────────
ipcMain.handle('settings:testOpenai', (event, apiKey) => {
  if (!apiKey) return { ok: false, error: 'API 키 없음' };
  const key = apiKey.trim();
  return new Promise((resolve) => {
    try {
      const req = net.request({ method: 'GET', url: 'https://api.openai.com/v1/models' });
      req.setHeader('Authorization', `Bearer ${key}`);
      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          if (res.statusCode === 200) { resolve({ ok: true }); }
          else {
            let msg = `HTTP ${res.statusCode}`;
            try { msg = JSON.parse(body)?.error?.message || msg; } catch {}
            resolve({ ok: false, error: msg });
          }
        });
      });
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.end();
    } catch (err) { resolve({ ok: false, error: err.message }); }
  });
});

// ── IPC: Claude API 테스트 ───────────────────────────────────
ipcMain.handle('settings:testClaude', (event, apiKey) => {
  if (!apiKey) return { ok: false, error: 'API 키 없음' };
  const key = apiKey.trim();
  return new Promise((resolve) => {
    try {
      const body = JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
      const req = net.request({ method: 'POST', url: 'https://api.anthropic.com/v1/messages' });
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('x-api-key', key);
      req.setHeader('anthropic-version', '2023-06-01');
      let raw = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { raw += chunk.toString(); });
        res.on('end', () => {
          if (res.statusCode === 200) { resolve({ ok: true }); }
          else {
            let msg = `HTTP ${res.statusCode}`;
            try { msg = JSON.parse(raw)?.error?.message || msg; } catch {}
            resolve({ ok: false, error: msg });
          }
        });
      });
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.write(body);
      req.end();
    } catch (err) { resolve({ ok: false, error: err.message }); }
  });
});

// ── IPC: 네이버 Open API 테스트 ─────────────────────────────
ipcMain.handle('settings:testNaverApi', (event, clientId, clientSecret) => {
  if (!clientId || !clientSecret) return { ok: false, error: 'ID 또는 Secret 없음' };
  return new Promise((resolve) => {
    try {
      const req = net.request({ method: 'GET', url: 'https://openapi.naver.com/v1/search/blog.json?query=test&display=1' });
      req.setHeader('X-Naver-Client-Id', clientId.trim());
      req.setHeader('X-Naver-Client-Secret', clientSecret.trim());
      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          if (res.statusCode === 200) { resolve({ ok: true }); }
          else {
            let msg = `HTTP ${res.statusCode}`;
            try { msg = JSON.parse(body)?.errorMessage || msg; } catch {}
            resolve({ ok: false, error: msg });
          }
        });
      });
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.end();
    } catch (err) { resolve({ ok: false, error: err.message }); }
  });
});

// ── IPC: 네이버 API HUB 검색어트렌드(데이터랩) 테스트 ─────────
// 2026-08-19 신규(개발자 전용, 에버그린 키워드 판별 준비). 예전
// developers.naver.com 검색 오픈API(X-Naver-Client-Id 헤더, GET)와는
// 완전히 다른 신규 플랫폼(NAVER API HUB, X-NCP-APIGW 헤더, POST+JSON
// body) — 2026-06-25 출시, 2026-07-31부로 구 개발자센터 신규 발급 종료.
// 연결 확인 목적으로 최근 2개월치를 월 단위로 최소 조회한다.
ipcMain.handle('settings:testDatalab', (event, clientId, clientSecret) => {
  if (!isDev) return { ok: false, error: '개발 모드 전용 기능입니다.' };
  if (!clientId || !clientSecret) return { ok: false, error: 'Client ID 또는 Secret 없음' };
  return new Promise((resolve) => {
    try {
      const end = new Date();
      const start = new Date();
      start.setMonth(start.getMonth() - 2);
      const fmt = (d) => d.toISOString().slice(0, 10);
      const payload = JSON.stringify({
        startDate: fmt(start),
        endDate: fmt(end),
        timeUnit: 'month',
        keywordGroups: [{ groupName: 'test', keywords: ['테스트'] }],
      });
      const req = net.request({
        method: 'POST',
        url: 'https://naverapihub.apigw.ntruss.com/search-trend/v1/search',
      });
      req.setHeader('X-NCP-APIGW-API-KEY-ID', clientId.trim());
      req.setHeader('X-NCP-APIGW-API-KEY', clientSecret.trim());
      req.setHeader('Content-Type', 'application/json');
      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          if (res.statusCode === 200) { resolve({ ok: true }); }
          else {
            let msg = `HTTP ${res.statusCode}`;
            try { msg = JSON.parse(body)?.errorMessage || JSON.parse(body)?.message || msg; } catch {}
            resolve({ ok: false, error: msg });
          }
        });
      });
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.write(payload);
      req.end();
    } catch (err) { resolve({ ok: false, error: err.message }); }
  });
});

// ── IPC: 네이버 검색광고 API 테스트 ──────────────────────────
ipcMain.handle('settings:testSearchAd', (event, customerId, apiKey, secretKey) => {
  if (!customerId || !apiKey || !secretKey) return { ok: false, error: '필드 누락' };
  return new Promise((resolve) => {
    try {
      const crypto = require('crypto');
      const timestamp = Date.now().toString();
      const method = 'GET';
      const path = '/keywordstool';
      const message = `${timestamp}.${method}.${path}`;
      const signature = crypto.createHmac('sha256', secretKey.trim()).update(message).digest('base64');
      const url = 'https://api.searchad.naver.com/keywordstool?hintKeywords=테스트&showDetail=1';
      const req = net.request({ method, url });
      req.setHeader('X-Timestamp', timestamp);
      req.setHeader('X-API-KEY', apiKey.trim());
      req.setHeader('X-Customer', customerId.trim());
      req.setHeader('X-Signature', signature);
      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          if (res.statusCode === 200) { resolve({ ok: true }); }
          else {
            let msg = `HTTP ${res.statusCode}`;
            try { msg = JSON.parse(body)?.message || msg; } catch {}
            resolve({ ok: false, error: msg });
          }
        });
      });
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.end();
    } catch (err) { resolve({ ok: false, error: err.message }); }
  });
});

// ── IPC: 쿠팡파트너스 API 테스트 (2026-07-24 신규) — 다른 API 테스트
// 버튼과 동일한 패턴. searchCoupangProduct()를 임의 키워드로 호출해
// HTTP 요청 자체가 정상 인증되는지만 확인(상품이 실제로 있는지는
// 무관 — 0건이어도 인증은 성공한 것이므로 ok:true).
ipcMain.handle('settings:testCoupang', async (event, accessKey, secretKey) => {
  if (!accessKey || !secretKey) return { ok: false, error: 'Access Key 또는 Secret Key 없음' };
  try {
    await searchCoupangProduct('테스트', accessKey, secretKey);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── IPC: 알리익스프레스 어필리에이트 API 테스트 (2026-07-24 신규) —
// searchAliexpressProduct()를 임의 키워드로 호출. 최근 추가한
// error_response 감지 덕분에 키/시크릿/트래킹ID가 잘못된 경우 예외로
// 잡혀 여기서 ok:false + 실제 오류 메시지로 반환됨.
ipcMain.handle('settings:testAliexpress', async (event, appKey, appSecret, trackingId) => {
  if (!appKey || !appSecret) return { ok: false, error: 'App Key 또는 App Secret 없음' };
  try {
    await searchAliexpressProduct('phone', appKey, appSecret, trackingId || '');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── IPC: 키워드 자동 생성 (항상 Groq openai/gpt-oss-20b 사용 — 무료 플랜
// 기준 RPM 30 / RPD 1K / TPM 8K, 공식 rate-limits 문서 2026-07-20 확인.
// gpt-oss-120b·qwen3.8-27b도 무료 플랜 RPD는 동일(1K)하지만 gpt-oss-20b가
// 가장 빠르고(1000 t/s) 저렴해 이 짧은 작업에 고정 배정) ──
ipcMain.handle('post:suggestKeywords', async (event, { topic }) => {
  try {
    const store   = getStore();
    const groqKey = (store.get('settings.groqKey', '') || '').trim();
    const prompt  = `당신은 네이버 블로그 SEO 전문가입니다.
주제 "${topic}"에 대해 네이버 검색에 최적화된 키워드 10~15개를 추천해주세요.
현재는 ${new Date().getFullYear()}년입니다.
- [연도 포함 주의 - 2026-07-22 신규] 연도가 붙은 키워드를 억지로 만들지 말 것 —
  전체 추천 키워드 중 연도가 포함된 키워드는 최대 1개까지만 허용. "OO 순위",
  "OO 후기"처럼 시의성이 정말 중요한 경우가 아니라면 연도 없이 제안할 것.
  부득이하게 연도를 포함해야 한다면 반드시 ${new Date().getFullYear()}년을
  기준으로 할 것(오래된 연도 금지).

조건:
- 실제 사람들이 네이버에서 검색할 법한 구체적인 키워드
- 핵심 키워드(짧고 검색량 높은 것) + 롱테일 키워드(구체적인 것) 혼합
- 한 키워드는 1~5단어 이내
- AI 설명 문구 없이 키워드 배열만 응답

다음 JSON 형식으로만 응답하세요:
{ "keywords": ["키워드1", "키워드2", "키워드3", ...] }`;

    // Groq GPT-OSS 20B 우선 (무료 플랜에서도 사용 가능, 빠르고 저비용) → 키 없으면 현재 provider 폴백
    // 2026-07-29 수정(실사용 확인 — 주제에 띄어쓰기가 있을 때 "Bad control
    // character in JSON" 파싱 실패 빈도가 뚜렷하게 높았음): gpt-oss는
    // 추론(reasoning) 모델이라 답변 전에 내부적으로 생각하는 과정에
    // 토큰을 먼저 쓰는데, 주제가 길고 복잡할수록 그 추론 분량이 늘어남.
    // 기존 512 토큰 한도로는 추론 중간에 응답이 잘려(truncated) 불완전한
    // JSON이 되는 경우가 있었던 것으로 추정 — 1536으로 상향. 그래도
    // 실패하면 재시도도 기존 1회 → 2회로 늘림(사용자가 재현한 로그에서
    // 기존 1회 재시도까지 전부 실패한 사례가 확인됨).
    const KEYWORD_MAX_TOKENS = 1536;
    let result;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        result = groqKey
          ? await callGroq(groqKey, prompt, 'openai/gpt-oss-20b', KEYWORD_MAX_TOKENS)
          : await callAI(prompt, KEYWORD_MAX_TOKENS);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (/JSON으로 파싱할 수 없습니다/.test(e.message) && attempt < 3) {
          writeLog('WARN', 'AI', `키워드 자동 생성 — JSON 파싱 실패, 자동 재시도 ${attempt}회차`, e.message.slice(0, 120));
          continue;
        }
        break;
      }
    }
    if (lastErr) throw lastErr;

    const keywords = (result?.keywords || [])
      .map(k => String(k).trim())
      .filter(k => k.length > 0 && k.length < 40);

    return { success: true, keywords: keywords.slice(0, 15) };
  } catch (err) {
    // 2026-07-29 신규(실사용 테스트로 발견): 이 실패가 지금까지 서버 로그에
    // 전혀 남지 않아 원인 진단이 불가능했음("URL 글 가져오기" 자동 흐름에서
    // 키워드만 빈칸으로 나온 사례 — AI 호출 3개가 연달아 나가며 Groq
    // 분당 요청 한도에 걸렸을 가능성 등, 다음 발생 시 이 로그로 확인 가능).
    writeLog('WARN', 'AI', '키워드 자동 생성 실패', `topic=${topic} — ${err.message}`);
    return { success: false, error: err.message };
  }
});

// ── 마크다운 헤더(###) 제거 헬퍼 (더 이상 글 생성에 사용 안 함 — 참조용 보존) ──
const stripMarkdownHeadings = (text) =>
  (text || '')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/`(.+?)`/g, '$1');

// ── 한자/외국어 후처리 (AI가 한자를 출력했을 때 자동 치환/제거) ──
const CJK_MAP = {
  '直播':'생중계','放送':'방송','旅游':'여행','計劃':'계획','京都':'교토',
  '日本':'일본','東京':'도쿄','大阪':'오사카','中国':'중국','北京':'베이징',
  '上海':'상하이','觀光':'관광','飮食':'음식','文化':'문화','歷史':'역사',
  '交通':'교통','宿泊':'숙박','購物':'쇼핑','美食':'미식','景色':'경치',
  '情報':'정보','準備':'준비','方法':'방법','確認':'확인','注意':'주의',
  '紹介':'소개','特徵':'특징','代表':'대표','最新':'최신','人氣':'인기',
  '韓國':'한국','地域':'지역','施設':'시설','觀覧':'관람','案内':'안내',
};

function stripCJK(text) {
  if (!text) return text;
  let result = text;
  // 1단계: 알려진 한자 → 한국어 치환
  for (const [from, to] of Object.entries(CJK_MAP)) {
    result = result.split(from).join(to);
  }
  // 2단계: 남은 CJK 통합 한자 블록(U+4E00~U+9FFF) 제거
  result = result.replace(/[一-鿿㐀-䶿]+/g, '');
  // 3단계: 일본어 히라가나/가타카나 제거
  result = result.replace(/[぀-ヿ]+/g, '');
  // 4단계: 연속 공백 정리
  result = result.replace(/  +/g, ' ').trim();
  return result;
}

// ── 외국어 오염 문자 제거 (rát 같은 악센트 Latin이 한국어 문장 안에 삽입되는 현상) ──
function stripForeignChars(text) {
  if (!text) return text;
  // 한국어·숫자·공백·허용 기호 외의 악센트 Latin 문자가 단어 단위로 섞인 경우 제거
  // 패턴: 2자 이상의 악센트 포함 Latin 문자 시퀀스 (한글 문맥 안)
  return text
    .replace(/[a-zA-ZÀ-ɏ]{2,}/g, (match) => {
      // 악센트 문자가 하나라도 포함되면 제거, 순수 ASCII 영문은 유지
      if (/[À-ɏ]/.test(match)) return '';
      return match;
    })
    .replace(/  +/g, ' ')
    .trim();
}

// ── 외래어 표기법 사전 기반 강제 치환 (2026-09-12 신규) ──
// 프롬프트 지시만으로는 "컨텐츠"→"콘텐츠"처럼 흔히 틀리는 외래어 표기가
// 확률적으로만 지켜져(제미나이 포스팅 분석 피드백 ④), 국립국어원 표준
// 표기와 다른 관용적 오표기를 코드 단에서 결정적으로 치환한다. CJK_MAP과
// 동일하게 split/join 치환 — 아래 키들은 다른 단어의 부분 문자열로
// 섞여 오탐될 가능성이 낮은 것만 골랐다.
// ── 기술 약어 한글 풀어쓰기 방지 (2026-09-12 신규) ──
// 사용자 피드백: USB/HDMI 같은 기술 약어가 "유에스비"/"에이치디엠아이"처럼
// 한글 발음대로 풀어써지는 경우가 있으면 안 됨(원래 로마자 그대로 써야
// 함). 위 언어 규칙에 프롬프트 지시를 추가했지만 확률적으로만 지켜지므로,
// 실수로 한글 발음대로 풀어쓴 경우를 로마자로 되돌리는 결정적 치환을
// 코드 단에도 추가한다. 일상 대화에서 자연스럽게 쓰이는 "티비"/"피씨"/
// "아이디" 같은 항목은 오히려 자연스러운 표현이라 제외 — 실제로 사람이
// 한글로 풀어쓰는 일이 거의 없는, 명백히 어색한 항목만 포함.
const ACRONYM_LATINIZE_MAP = {
  '유에스비':'USB', '에이치디엠아이':'HDMI', '엘이디':'LED',
  '씨피유':'CPU', '지피유':'GPU', '에스에스디':'SSD', '에이치디디':'HDD',
  '에이피아이':'API', '유알엘':'URL', '피디에프':'PDF', '알지비':'RGB',
  '지피에스':'GPS', '브이알':'VR', '에이알':'AR', '엔에프씨':'NFC',
};
function applyAcronymLatinization(text) {
  if (!text) return text;
  let result = text;
  for (const [from, to] of Object.entries(ACRONYM_LATINIZE_MAP)) {
    result = result.split(from).join(to);
  }
  return result;
}

const LOANWORD_GLOSSARY = {
  '컨텐츠':'콘텐츠', '컨텐트':'콘텐츠',
  '악세사리':'액세서리', '악세서리':'액세서리',
  '어플리케이션':'애플리케이션', '어플':'앱',
  '유투브':'유튜브',
  '스케쥴':'스케줄', '리더쉽':'리더십', '라이센스':'라이선스',
  '로얄티':'로열티', '캐쉬백':'캐시백', '메세지':'메시지',
  '카달로그':'카탈로그', '초코렛':'초콜릿', '캬라멜':'캐러멜',
  '소세지':'소시지', '팜플렛':'팸플릿', '심포지움':'심포지엄',
  '알콜':'알코올', '악세스':'액세스', '컨셉':'콘셉트',
  '리모콘':'리모컨', '에어콘':'에어컨', '케찹':'케첩',
  '후라이팬':'프라이팬', '화일':'파일', '도너츠':'도넛',
  '트랜디':'트렌디', '앙케이트':'앙케트', '아이섀도우':'아이섀도',
  '알러지':'알레르기', '컨퍼런스':'콘퍼런스', '팬더':'판다',
  '다이나믹':'다이내믹', '브로셔':'브로슈어', '언텍트':'언택트',
};
function applyLoanwordGlossary(text) {
  if (!text) return text;
  let result = text;
  for (const [from, to] of Object.entries(LOANWORD_GLOSSARY)) {
    result = result.split(from).join(to);
  }
  return result;
}

// 2026-07-08 신규: 썸네일 문구(thumbText) 글자수 강제에 쓰이는 헬퍼.
// countChars()는 generatePostContent() 내부 지역함수라 여기서 재사용할 수
// 없어 별도로 모듈 레벨에 둠(post:regenerateSection 핸들러에서도 공용).
function countCharsNoSpace(s) {
  return (s || '').replace(/\s/g, '').length;
}
// 공백 제외 글자수가 maxNoSpace(기본 20)를 넘으면 단어 경계 기준으로 잘라
// 절대 상한을 보장한다. 길이 미달은 억지로 늘리면 더 어색해지므로 다루지
// 않음 — 실사용에서 확인된 실패 사례는 초과 쪽이었음.
function trimThumbTextToMax(text, maxNoSpace = 20) {
  if (!text || countCharsNoSpace(text) <= maxNoSpace) return text;
  let cut = '';
  let noSpaceCount = 0;
  for (const ch of text) {
    if (!/\s/.test(ch)) noSpaceCount++;
    if (noSpaceCount > maxNoSpace) break;
    cut += ch;
  }
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > 0 && countCharsNoSpace(cut.slice(0, lastSpace)) >= 14) {
    cut = cut.slice(0, lastSpace);
  }
  return cut.trim();
}

// 2026-07-22(4차): 썸네일 문구 끝맺음 검토+어절후퇴 안전망을 공용 함수로
// 분리. 원래 generatePostContent() 안에만 있어서 "글 생성하기"(전체 생성)
// 에는 적용되지만 섹션별 "재생성" 버튼(post:regenerateSection 핸들러)에는
// 적용되지 않는 사각지대가 있었음(실사용 확인 — "...건강을"로 끝난 사례가
// 재생성 버튼에서만 발생, 전체 생성에서는 정상). 두 경로 모두에서 호출하도록
// 공용화.
async function reviewAndFixThumbTextEnding(text, topic) {
  if (!text) return text;
  let result = text;
  const reviewPrompt = `${AI_PERSONA}
아래 문구는 "${topic}"에 대한 블로그 글의 썸네일 이미지에 들어갈 짧은
문구입니다. 이 문구를 더 자연스럽고 완결된 형태로 다듬어 다시 작성하세요
(지금 상태로 이미 충분히 좋아 보여도 반드시 한 번 더 다듬어서 응답할 것).

[문구]
${result}

지켜야 할 조건:
1. 공백을 제외한 글자 수가 정확히 18~20자.
2. 조사(는/은/을/를/이/가/의/와/과/에 등)나 동사 활용형·연결어미(~아서/~해서/
   ~하고/~하며/~하는/~해/~라 등)로 끝나 미완성 문장처럼 보이면 안 됨 — 반드시
   뜻이 통하는 완결된 형태로 마무리할 것.
3. 조사 없이 명사로 끝나더라도, 그 명사 뒤에 이어질 서술어(완화/개선/해결/
   예방 등)가 빠져서 의미가 끊긴 것처럼 보이면 안 됨 — 명사로 끝낼 거면
   그 명사만으로도 뜻이 완결되는 단어를 골라야 함.

나쁜 예 (이렇게 끝나면 안 됨): "...혜택 지금 바로 챙겨서", "...건강 지키는",
"...맛집을 직접 골라 정리해", "...재활 운동법으로 통증"(서술어 없이 증상
명사로 끝나 의미가 끊김)
좋은 예 (완결된 형태): "...혜택 지금 바로 챙기세요", "...건강 지키는 습관",
"...맛집을 직접 골라봤어요", "...재활 운동법으로 통증 완화"

마크다운 기호 없는 순수 한국어 한 줄 평문이어야 합니다.
${AI_CLICHE_BAN}
- JSON 형식으로만 응답: {"thumbText": "다듬어 다시 작성한 최종 문구"}`;
  try {
    const reviewed = await callAI(reviewPrompt);
    if (reviewed && reviewed.thumbText) {
      const before = result;
      result = applyAcronymLatinization(applyLoanwordGlossary(stripForeignChars(stripCJK(reviewed.thumbText))));
      writeLog('INFO', 'AI', `썸네일 문구 검토 완료`, `"${before}" → "${result}"`);
    }
  } catch (e) {
    writeLog('WARN', 'AI', '썸네일 문구 검토 재작성 실패 — 원본 유지', e.message);
  }

  // 코드 단 최후 안전망 — AI 재작성 이후에도 흔한 활용형/연결형 끝 음절로
  // 끝나면, 완결된 끝맺음이 나올 때까지 어절 단위로 후퇴한다(예: "...건강
  // 지키는" → "...건강"). "완전히" 같은 부사(히/이로 끝남)는 건드리지
  // 않도록 신중하게 고른 목록임.
  const DANGLING_TAIL = ['는', '서', '해', '고', '며', '면', '라', '아', '어', '를', '을', '은'];
  const endsWithDanglingTail = (t) => DANGLING_TAIL.some(suf => (t || '').trim().endsWith(suf));
  let backoffGuard = 0;
  while (endsWithDanglingTail(result) && backoffGuard < 3) {
    const parts = result.trim().split(/\s+/);
    if (parts.length <= 1) break;
    parts.pop();
    const before = result;
    result = parts.join(' ');
    writeLog('WARN', 'AI', `썸네일 문구 여전히 미완성 끝맺음 — 어절 후퇴`, `"${before}" → "${result}"`);
    backoffGuard++;
  }

  // 절대 상한 보장 — AI 검토 이후에도 20자를 넘으면 코드 단에서 강제 절삭
  if (countCharsNoSpace(result) > 20) {
    const before = countCharsNoSpace(result);
    result = trimThumbTextToMax(result);
    writeLog('WARN', 'AI', `썸네일 문구 최종 강제 절삭 — ${before}자 → ${countCharsNoSpace(result)}자`);
  }
  return result;
}

// ── 본문 헤딩 레벨 검증/자동 보정 (2026-07-07, 코드 단 구조 강제) ─────
// 배경: 대분류(##)/중분류(###)/소분류(####) 개수·형식 규칙을 프롬프트
// 문구로 아무리 명시해도 AI가 마커 단계를 안 지키는 사례가 반복됨 —
// 대분류만 연달아 생성, 대분류 바로 다음 헤딩(도입 문장 없음), 중분류가
// 되어야 할 줄까지 전부 ##로 생성되는 경우 등. 프롬프트만으로는 한계가
// 있다고 판단해(사용자 확인 후) AI 응답을 받은 뒤 코드로 구조를 검증하고
// 자동 보정한다.
// 동작:
//   1) 헤딩 줄(## ### ####)이 사이에 실질 내용(non-blank 텍스트) 없이
//      연달아 나오는 "군집"을 찾는다.
//   2) 군집의 첫 줄 레벨은 그대로 두고, 이후 줄들은 한 단계씩 강등한다
//      (##→###→####, ####는 더 못 내려가므로 유지). 예: "## ## ##" →
//      "## ### ###", 원래 올바른 "### ####"(중분류→소분류)는 결과적으로
//      값이 그대로라 영향 없음.
//   3) 그래도 대분류(##) 바로 다음 실질 줄이 여전히 헤딩이면(=도입 문장
//      없음) 짧은 연결 문장을 자동으로 삽입해 "덩그러니" 상태를 방지한다.
function normalizeBodyHeadingLevels(text) {
  if (!text) return text;
  const preprocessed = text
    .replace(/([^\n#])(#{2,4}\s)/g, '$1\n$2')
    .replace(/([^\n])(▪\s)/g, '$1\n$2');
  const lines = preprocessed.split(/\r?\n/);

  const levelOf = (line) => {
    const tok = line.trim();
    if (/^####\s+/.test(tok)) return 4;
    if (/^###\s+/.test(tok))  return 3;
    if (/^##\s+/.test(tok))   return 2;
    if (/^#\s+/.test(tok))    return 2;
    return 0;
  };
  const textOf = (line) => line.trim().replace(/^#{1,4}\s+/, '');
  const isBlank = (line) => !line.trim();

  const headingIdx = [];
  for (let i = 0; i < lines.length; i++) {
    if (levelOf(lines[i]) > 0) headingIdx.push(i);
  }

  // 헤딩 줄 사이에 실질 내용이 없으면 같은 군집으로 묶는다
  const runs = [];
  let current = [];
  for (const idx of headingIdx) {
    if (!current.length) { current.push(idx); continue; }
    const prevIdx = current[current.length - 1];
    let onlyBlankBetween = true;
    for (let j = prevIdx + 1; j < idx; j++) {
      if (!isBlank(lines[j])) { onlyBlankBetween = false; break; }
    }
    if (onlyBlankBetween) current.push(idx);
    else { runs.push(current); current = [idx]; }
  }
  if (current.length) runs.push(current);

  // 군집 내 2번째 줄부터 한 단계씩 강등
  for (const run of runs) {
    if (run.length < 2) continue;
    let lvl = levelOf(lines[run[0]]);
    for (let k = 1; k < run.length; k++) {
      lvl = Math.min(4, lvl + 1);
      lines[run[k]] = `${'#'.repeat(lvl)} ${textOf(lines[run[k]])}`;
    }
  }

  // 대분류(##) 바로 다음 실질 줄이 여전히 헤딩이면 짧은 연결 문장 삽입
  const connectors = [
    '아래 내용을 통해 자세히 살펴보겠습니다.',
    '지금부터 하나씩 알아보겠습니다.',
    '관련된 내용을 차근차근 설명해 드리겠습니다.',
  ];
  let connectorIdx = 0;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    if (levelOf(lines[i]) === 2) {
      let j = i + 1;
      while (j < lines.length && isBlank(lines[j])) j++;
      if (j < lines.length && levelOf(lines[j]) > 0) {
        out.push(connectors[connectorIdx % connectors.length]);
        connectorIdx++;
      }
    }
  }

  return out.join('\n');
}

// 2026-07-07: 본문 안의 대분류(##) 개수를 센다. splitBodyForImages가
// "대분류 정확히 2개"를 전제로 이미지 삽입 지점을 나누므로, 생성 직후 이
// 개수를 확인해 부족하면 구조 보정 재시도를 트리거하는 데 사용한다.
// 헤딩 마커 전처리는 다른 함수들과 동일하게 [^\n#] 기준(정규식 버그 수정
// 반영, [[heading-marker-regex-bug-fix]])을 사용해야 한다.
function countTopHeadings(text) {
  const normalized = (text || '').replace(/([^\n#])(#{2,4}\s)/g, '$1\n$2');
  return normalized.split(/\r?\n/).filter(l => /^##\s+/.test(l.trim())).length;
}

// 2026-12-06 추가: 본문 안의 중분류(###) 개수를 센다. splitBodyForImages의
// 빠른 경로(h3Idx.length>=4)와 본문 중간 링크 카드 삽입 로직("part2 안에
// 항상 대분류2 제목이 있다"는 전제)이 모두 "중분류 정확히 4개(대분류 2개
// × 중분류 각 2개)"를 전제로 하는데, 기존 구조 보정 재시도는 대분류(##)
// 개수만 확인하고 중분류 개수는 확인하지 않아, 중분류 개수가 어긋나도
// (3개·5개 등) 재시도 없이 지나가 링크 카드가 조용히 생략되는 문제가
// 실사용으로 확인됨(2026-12-05 로그: "part2 내 대분류2 제목을 찾지 못함").
function countSubHeadings(text) {
  const normalized = (text || '').replace(/([^\n#])(#{2,4}\s)/g, '$1\n$2');
  return normalized.split(/\r?\n/).filter(l => /^###\s+/.test(l.trim())).length;
}

// ── 해시태그 정규화 (중복 제거 + # 통일 + 한글만) ───────────
function normalizeHashtags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  return tags
    .map(t => {
      let s = String(t).trim();
      if (!s.startsWith('#')) s = '#' + s;
      // 공백 제거, 특수문자 제거 (# 제외)
      s = '#' + s.slice(1).replace(/\s+/g, '').replace(/[^가-힣ᄀ-ᇿ㄰-㆏a-zA-Z0-9]/g, '');
      return s;
    })
    .filter(s => {
      if (s.length < 2) return false; // '#' 만 있는 경우 제외
      const key = s.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// ── 글 전체 생성 (2026-07-05: 자동화 루프에서도 재사용할 수 있도록
//    ipcMain.handle 본체를 일반 함수로 분리) ──────────────────────
// 2026-08-19 신규: 글 생성 시점에 실제 검색으로 참고 자료를 보강 — 사용자가
// "지자체 지원금" 등 특정 대상을 짚어줘야 유용한 주제인데도 글이 두루뭉실
// 하게 나온다고 지적, 근본 원인은 AI가 참고할 구체적 사실 자체가 없어
// "사실 정확성" 안전 규칙에 따라 일반 원칙으로만 서술하게 되는 것이었음
// (기존엔 "글감 수집"에 미리 모아둔 항목이 keyword_text와 정확히 일치할
// 때만 참고자료로 쓰였고, 없으면 참고자료 없이 생성됨). collectKeywordItems()
// 와 동일한 네이버 Open API 블로그 검색 키(환경설정의 "글감 수집 안정성
// 향상" API)를 재사용해 즉석 검색 — 별도 설정 불필요. 키 미설정/요청 실패
// 시에도 조용히 빈 배열만 반환해 글 생성 자체는 항상 그대로 진행됨(기존
// "참고자료 없을 때" 동작과 동일하게 자연 폴백).
async function searchTopicSnippets(topic, limit = 5) {
  try {
    const store = getStore();
    const clientId     = (store.get('settings.naverApiId', '') || '').trim();
    const clientSecret = (store.get('settings.naverApiSecret', '') || '').trim();
    if (!clientId || !clientSecret || !topic) return [];

    const url = `https://openapi.naver.com/v1/search/blog.json?query=${encodeURIComponent(topic)}&display=${Math.max(1, limit)}&sort=sim`;
    const items = await new Promise((resolve) => {
      const req = net.request({ method: 'GET', url });
      req.setHeader('X-Naver-Client-Id', clientId);
      req.setHeader('X-Naver-Client-Secret', clientSecret);
      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          try { resolve(JSON.parse(body).items || []); }
          catch { resolve([]); }
        });
      });
      req.on('error', () => resolve([]));
      req.end();
    });

    return items
      .map(item => ({
        title:   (item.title || '').replace(/<[^>]*>/g, '').trim(),
        summary: (item.description || '').replace(/<[^>]*>/g, '').trim(),
      }))
      .filter(r => r.title);
  } catch {
    return [];
  }
}

async function generatePostContent(params) {
  try {
    writeLog('INFO', 'AI', `글 생성 시작 — 주제: ${params.topic}`);

    // 공백 제외 글자수 측정 헬퍼
    const countChars = (r) => {
      if (!r) return 0;
      const text = [(r.intro||''), (r.body||''), (r.conclusion||'')].join('');
      return text.replace(/\s/g, '').length;
    };

    // 2026-07-22 신규: "글감 수집"에서 이미 모아둔 실제 블로그 글(title/
    // summary)을 참고 자료로 조회 — keyword_text가 정확히 params.topic과
    // 일치하는 항목만 사용(자동화 루프는 item.keyword_text를 그대로
    // params.topic으로 넘기므로 항상 일치; 수동 글 생성도 사용자가 글감
    // 수집에 등록한 것과 같은 문구를 주제로 입력하면 자동으로 활용됨).
    let referenceItems = [];
    try {
      const { getDB } = require('./src/db');
      referenceItems = getDB()
        .prepare('SELECT title, summary FROM research_items WHERE keyword_text = ? ORDER BY collected_at DESC LIMIT 3')
        .all(params.topic)
        .filter(r => r.title);
      if (referenceItems.length) {
        writeLog('INFO', 'AI', `글감 수집 참고 자료 ${referenceItems.length}건 활용`, params.topic);
      }
    } catch (e) {
      writeLog('WARN', 'AI', '글감 수집 참고 자료 조회 실패 — 참고 자료 없이 진행', e.message);
    }

    // 2026-08-19 신규: DB 참고자료가 부족하면(3건 미만) 실시간 검색으로
    // 보강 — 자동화 루프의 keyword_text 일치 케이스뿐 아니라, 글감 수집에
    // 없는 주제로 수동 글 생성을 할 때도 동일하게 적용됨(사용자 지적,
    // "지자체 지원금" 사례). searchTopicSnippets()는 키 미설정/실패 시
    // 조용히 빈 배열을 반환하므로 실패해도 글 생성 흐름에는 영향 없음.
    if (referenceItems.length < 3) {
      const liveResults = await searchTopicSnippets(params.topic, 5 - referenceItems.length);
      if (liveResults.length) {
        const existingTitles = new Set(referenceItems.map(r => r.title));
        const merged = liveResults.filter(r => !existingTitles.has(r.title));
        referenceItems = [...referenceItems, ...merged];
        writeLog('INFO', 'AI', `실시간 검색 참고 자료 ${merged.length}건 보강`, params.topic);
      }
    }

    // 2026-07-29 신규(개발자 전용 테스트 기능): "글 가져오기"로 가져온 외부
    // URL 본문(params.sourceMaterial)이 있으면 참고 자료 맨 앞에 추가.
    // dev:fetchUrlText 핸들러가 isDev가 아니면 항상 실패를 반환하므로,
    // 배포판에서는 params.sourceMaterial이 채워질 경로 자체가 없다.
    // 기존 referenceItems 프롬프트(원문을 그대로 베끼지 말고 새로 풀어써서
    // 작성할 것)를 그대로 재사용 — 별도 프롬프트 지침을 새로 만들지 않음.
    if (params.sourceMaterial && params.sourceMaterial.text) {
      referenceItems = [
        { title: params.sourceMaterial.title || params.topic, summary: params.sourceMaterial.text.slice(0, 3000) },
        ...referenceItems,
      ];
      writeLog('INFO', 'AI', '외부 URL 가져오기 참고자료 활용(개발자 전용 테스트)', params.sourceMaterial.url || '');
    }

    // 2026-08-24 신규: 글 톤이 "사용자"(custom)이면 writing_style_profile에
    // 저장된 학습 결과를 프롬프트에 반영. 파일을 매번 다시 올리지 않아도
    // 이전에 학습한 문체가 계속 재사용되도록 하기 위함(사용자 요청 —
    // "한번 고정되면 안 바뀌는 방향"으로 저장).
    let customStyleSummary = '';
    if (params.tone === 'custom') {
      try {
        const row = require('./src/db').getDB()
          .prepare('SELECT style_summary FROM writing_style_profile ORDER BY id DESC LIMIT 1')
          .get();
        customStyleSummary = row ? row.style_summary : '';
      } catch (e) {
        writeLog('WARN', 'AI', '사용자 문체 프로필 조회 실패 — 기본 톤으로 진행', e.message);
      }
    }

    const prompt = buildPrompt({ ...params, referenceItems, customStyleSummary });
    // 2026-12-07 추가: post:suggestKeywords(키워드 자동 생성)에 이미 있던
    // "JSON 파싱 실패 시 자동 재시도(최대 2회)" 로직을 본문 생성에도 동일
    // 적용. 2026-07-22엔 이 경로(본문 생성)에 넣었다가 "당시 실제 원인은
    // 키워드 자동 생성 쪽"이라고 판단해 원상복구하고 키워드 자동 생성
    // 쪽에만 남겨뒀었음 — 그런데 2026-12-05·12-07 실사용 로그에서
    // "글 생성 오류" 팝업("Gemini 응답 파싱 오류: ... Bad control
    // character in JSON")으로 실제 재현되어, 이번엔 본문 생성 경로
    // 자체가 원인으로 확인됨(사용자 확인 후 적용, AskUserQuestion A 선택).
    let result;
    let lastParseErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        result = await callAI(prompt);
        lastParseErr = null;
        break;
      } catch (e) {
        lastParseErr = e;
        if (/JSON으로 파싱할 수 없습니다/.test(e.message) && attempt < 3) {
          writeLog('WARN', 'AI', `글 생성 — JSON 파싱 실패, 자동 재시도 ${attempt}회차`, e.message.slice(0, 120));
          continue;
        }
        break;
      }
    }
    if (lastParseErr) throw lastParseErr;

    // 후처리
    const applyPostProcess = (r) => {
      if (!r) return r;
      r.intro      = applyAcronymLatinization(applyLoanwordGlossary(stripForeignChars(stripCJK(r.intro))));
      // 2026-07-07: stripCJK/stripForeignChars 이후 헤딩 레벨 검증/자동
      // 보정을 마지막에 적용 — 대/중/소분류 구조 강제(코드 단)
      r.body       = normalizeBodyHeadingLevels(applyAcronymLatinization(applyLoanwordGlossary(stripForeignChars(stripCJK(r.body)))));
      r.conclusion = applyAcronymLatinization(applyLoanwordGlossary(stripForeignChars(stripCJK(r.conclusion))));
      r.title      = applyAcronymLatinization(applyLoanwordGlossary(stripForeignChars(stripCJK(r.title))));
      // 2026-07-08 신규: 썸네일 전용 문구 — title과 동일하게 정제.
      // AI가 필드를 누락하면 빈 문자열로 두고, 실제 사용 시점(generateThumbnail
      // 호출부)에서 title로 폴백하므로 여기서 강제로 채우지 않음.
      r.thumbText  = applyAcronymLatinization(applyLoanwordGlossary(stripForeignChars(stripCJK(r.thumbText || ''))));
      r.hashtags   = normalizeHashtags(r.hashtags);
      if (!Array.isArray(r.links)) r.links = [];
      return r;
    };

    result = applyPostProcess(result);
    const targetMin = params.targetMin || 2000;
    let chars = countChars(result);
    writeLog('INFO', 'AI', `1차 생성 완료 — ${chars}자`);

    // 2026-07-08 신규, 2026-07-22 재작성(2차) → 4차에 공용함수화: 썸네일
    // 문구(thumbText) 검토+어절후퇴 안전망. reviewAndFixThumbTextEnding()
    // 참고(모듈 레벨로 분리 — post:regenerateSection 핸들러와 공유).
    if (result.thumbText) {
      result.thumbText = await reviewAndFixThumbTextEnding(result.thumbText, params.topic);
    }

    // 2026-07-07: 대분류(##) 구조 부족 시 보정 재시도 (최대 1회) — 이미지
    // 5장을 대분류 2개 지점에 맞춰 배치하는데, AI가 "대분류 정확히 2개"
    // 규칙을 안 지키면(사용자 스크린샷으로 확인된 사진 몰림 문제의 원인)
    // 이 재시도로 구조를 맞출 확률을 높인다. 그래도 실패하면
    // splitBodyForImages의 글자수 기준 폴백 분할이 안전망 역할을 한다.
    // ※ 2026-07-07 재배치: 이 구조 보정 재시도가 AI에게 "본문을 정리"하도록
    // 요청하는 과정에서 글자수가 목표(targetMin) 밑으로 줄어들 수 있는데,
    // 예전 순서(글자수 보완 → 구조 보정)에서는 이 재시도가 마지막에 실행돼
    // 최소 글자수가 절대 보장되지 않는 회귀가 있었다(사용자 보고). 구조
    // 보정을 먼저 하고 글자수 보완을 항상 마지막에 실행해, 어떤 경우에도
    // 최종 결과가 targetMin 이상이 되도록 순서를 바꿨다.
    let topHeadingCount = countTopHeadings(result.body);
    let subHeadingCount = countSubHeadings(result.body);
    if (topHeadingCount < 2 || subHeadingCount !== 4) {
      writeLog('WARN', 'AI', `구조 개수 부족/불일치 — 구조 보정 재시도 (현재 대분류 ${topHeadingCount}개, 중분류 ${subHeadingCount}개)`);
      const structurePrompt = `${AI_PERSONA}
아래는 "${params.topic}"에 대해 작성된 블로그 글의 본문(body)입니다.
현재 대분류(##) 제목이 ${topHeadingCount}개, 중분류(###) 제목이 ${subHeadingCount}개로 구조 규칙(대분류 정확히 2개, 각 대분류 아래 중분류 정확히 2개 = 총 4개)을 지키지 못했습니다.

[현재 본문]
${result.body}

위 본문의 기존 내용을 최대한 유지하면서, 아래 구조 규칙에 맞게 다시 정리하세요.
${structureCountRule}
- 순수 한국어(한글)만 사용
- JSON 형식으로만 응답: {"body": "구조를 맞춘 전체 본문"}`;

      try {
        const restructured = await callAI(structurePrompt);
        if (restructured && restructured.body && countTopHeadings(restructured.body) >= 2 && countSubHeadings(restructured.body) === 4) {
          result.body = normalizeBodyHeadingLevels(stripCJK(restructured.body));
          chars = countChars(result);
          topHeadingCount = countTopHeadings(result.body);
          subHeadingCount = countSubHeadings(result.body);
          writeLog('INFO', 'AI', `구조 보정 재시도 완료 — 대분류 ${topHeadingCount}개, 중분류 ${subHeadingCount}개, ${chars}자`);
        } else {
          writeLog('WARN', 'AI', '구조 보정 재시도 결과도 기준 미달 — 원본 유지(이미지 배치는 글자수 기준 폴백 분할로, 링크 카드는 조건 미충족 시 생략으로 처리됨)');
        }
      } catch (e) {
        writeLog('WARN', 'AI', '구조 보정 재시도 실패', e.message);
      }
    }

    // 2026-07-22 신규: "경험담 삽입"이 none이 아닌데도 실제로는 1인칭
    // 경험 표현이 하나도 없는 겉도는 글이 실사용으로 확인됨(사용자 지적).
    // 프롬프트 지시("자연스럽게 삽입")만으로는 보장이 안 되어 코드 단
    // 검증 추가 — intro+body에 흔한 1인칭 경험 표현이 있는지 확인하고,
    // 없으면 body에 구체적인 경험 문장을 추가하도록 1회 보정 재시도.
    // 구조 보정 다음, 글자수 보완 재시도보다는 반드시 먼저 실행 —
    // [[body-structure-fixed-counts]] 순서 규칙과 동일한 이유로, 글자수
    // 보완이 항상 맨 마지막에 최종 글자수를 보장해야 하기 때문.
    const hasPersonalExperience = (text) =>
      /제가|저는|제\s?경험|직접\s?(가|먹|써|해|다녀)[본봤]|해봤|가봤|써봤|다녀왔|느꼈|배웠|겪었/.test(text || '');

    if (params.personalExp !== 'none') {
      const combinedText = `${result.intro || ''} ${result.body || ''}`;
      if (!hasPersonalExperience(combinedText)) {
        writeLog('WARN', 'AI', '경험담 삽입 설정인데 1인칭 경험 표현 없음 — 본문 보정 재시도');
        const expPrompt = `${AI_PERSONA}
아래는 "${params.topic}"에 대해 작성된 블로그 글의 본문(body)입니다.
개인 경험담이 포함되어야 하는데 실제로는 1인칭 경험 문장이 전혀 없습니다.

[현재 본문]
${result.body}

위 본문의 기존 내용과 구조(##/###/####/▪)를 최대한 유지하면서, 자연스러운
위치에 구체적인 1인칭 경험 문장(예: "제가 직접 ~해봤을 때", "저는 ~하면서
~을 느꼈습니다")을 최소 1곳 이상 추가하세요. 겉도는 뭉뚱그린 감상이 아니라
구체적인 상황・행동・느낀 점이 드러나야 하며, 가능하면 구체적인 기간・횟수와
사소한 단점 1가지도 함께 담으세요.
- 순수 한국어(한글)만 사용
- JSON 형식으로만 응답: {"body": "경험담이 추가된 전체 본문"}`;
        try {
          const withExp = await callAI(expPrompt);
          if (withExp && withExp.body && hasPersonalExperience(withExp.body)) {
            result.body = normalizeBodyHeadingLevels(applyAcronymLatinization(applyLoanwordGlossary(stripForeignChars(stripCJK(withExp.body)))));
            chars = countChars(result);
            writeLog('INFO', 'AI', `경험담 보정 재시도 완료 — ${chars}자`);
          } else {
            writeLog('WARN', 'AI', '경험담 보정 재시도 결과도 미포함 — 원본 유지');
          }
        } catch (e) {
          writeLog('WARN', 'AI', '경험담 보정 재시도 실패', e.message);
        }
      }
    }

    // 글자수 미달 시 body 보완 재시도 (최대 2회) — 2026-07-07: 항상 맨
    // 마지막에 실행되어야 최소 글자수(targetMin)가 절대 기준으로 보장됨.
    // 위 구조 보정 재시도가 글자수를 줄였더라도 여기서 다시 채워진다.
    for (let attempt = 1; attempt <= 2 && chars < targetMin; attempt++) {
      const shortage = targetMin - chars;
      writeLog('INFO', 'AI', `보완 #${attempt} 시도 (${shortage}자 부족)`);
      const supplementPrompt = `${AI_PERSONA}
아래는 "${params.topic}"에 대해 작성된 블로그 글의 본문(body)입니다.
현재 전체 글자수가 목표(${targetMin}자)보다 ${shortage}자 부족합니다.

[현재 본문]
${result.body}

위 본문을 바탕으로 내용을 ${shortage + 200}자 이상 추가 확장하세요.
- ## 소제목, ### 하위소제목, ▪ 불릿 형식 유지
- 새로운 정보·사례·팁을 추가 (기존 내용 단순 반복 금지)
- 순수 한국어(한글)만 사용
- JSON 형식으로만 응답: {"body": "확장된 전체 본문"}`;

      try {
        const supplement = await callAI(supplementPrompt);
        if (supplement && supplement.body && supplement.body.length > (result.body || '').length) {
          // 2026-07-07: 보완 확장 후에도 헤딩 레벨 검증/자동 보정 재적용
          result.body = normalizeBodyHeadingLevels(stripCJK(supplement.body));
          chars = countChars(result);
          writeLog('INFO', 'AI', `보완 #${attempt} 완료 — ${chars}자`);
        } else {
          writeLog('WARN', 'AI', `보완 #${attempt} 결과 미사용 (본문 축소)`);
          break;
        }
      } catch (e) {
        writeLog('WARN', 'AI', `보완 #${attempt} 실패`, e.message);
        break;
      }
    }

    if (chars < targetMin) {
      writeLog('WARN', 'AI', `최소 글자수 미달 상태로 종료 — ${chars}자 (목표 ${targetMin}자, 보완 재시도 소진)`);
    }

    writeLog('INFO', 'AI', `글 생성 완료 — 최종 ${chars}자`);
    return { success: true, result };
  } catch (err) {
    writeLog('ERROR', 'AI', '글 생성 실패', err.message);
    return { success: false, error: err.message };
  }
}

// ── IPC: 글 전체 생성 ────────────────────────────────────────
ipcMain.handle('post:generate', async (event, params) => generatePostContent(params));

// ── IPC: 섹션별 재생성 ───────────────────────────────────────
ipcMain.handle('post:regenerateSection', async (event, params) => {
  try {
    const prompt = buildPrompt({ ...params, section: params.section });
    // 2026-12-07 추가: 전체 생성(generatePostContent)과 동일한 이유로
    // 섹션 재생성에도 "JSON 파싱 실패 시 자동 재시도(최대 2회)" 적용.
    let result;
    let lastParseErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        result = await callAI(prompt);
        lastParseErr = null;
        break;
      } catch (e) {
        lastParseErr = e;
        if (/JSON으로 파싱할 수 없습니다/.test(e.message) && attempt < 3) {
          writeLog('WARN', 'AI', `섹션 재생성 — JSON 파싱 실패, 자동 재시도 ${attempt}회차`, e.message.slice(0, 120));
          continue;
        }
        break;
      }
    }
    if (lastParseErr) throw lastParseErr;
    // ## 헤더 유지 (toNaverHtml 박스 변환용) + 한자 후처리
    let text = stripCJK(result.text || '');
    // 2026-07-07: 본문(body) 재생성일 때만 헤딩 레벨 검증/자동 보정 적용
    // (intro/conclusion/title은 단일 ## 소제목 구조라 대상 아님)
    if (params.section === 'body') {
      text = normalizeBodyHeadingLevels(text);

      // 2026-07-07: 본문만 재생성할 때도 대분류(##) 구조가 부족하면 이미지
      // 삽입 지점이 어긋나 사진이 몰리는 문제가 생길 수 있어, 전체 생성과
      // 동일하게 구조 보정 재시도를 1회 수행한다(실패해도 splitBodyForImages의
      // 글자수 기준 폴백 분할이 안전망 역할을 하므로 발행 자체는 문제없음).
      let topHeadingCount = countTopHeadings(text);
      let subHeadingCount = countSubHeadings(text);
      if (topHeadingCount < 2 || subHeadingCount !== 4) {
        writeLog('WARN', 'AI', `본문 재생성 — 구조 개수 부족/불일치, 구조 보정 재시도 (현재 대분류 ${topHeadingCount}개, 중분류 ${subHeadingCount}개)`);
        const structurePrompt = `${AI_PERSONA}
아래는 "${params.topic}"에 대해 작성된 블로그 글의 본문(body)입니다.
현재 대분류(##) 제목이 ${topHeadingCount}개, 중분류(###) 제목이 ${subHeadingCount}개로 구조 규칙(대분류 정확히 2개, 각 대분류 아래 중분류 정확히 2개 = 총 4개)을 지키지 못했습니다.

[현재 본문]
${text}

위 본문의 기존 내용을 최대한 유지하면서, 아래 구조 규칙에 맞게 다시 정리하세요.
${structureCountRule}
- 순수 한국어(한글)만 사용
- JSON 형식으로만 응답: {"body": "구조를 맞춘 전체 본문"}`;
        try {
          const restructured = await callAI(structurePrompt);
          if (restructured && restructured.body && countTopHeadings(restructured.body) >= 2 && countSubHeadings(restructured.body) === 4) {
            text = normalizeBodyHeadingLevels(stripCJK(restructured.body));
            writeLog('INFO', 'AI', `본문 재생성 — 구조 보정 재시도 완료 (대분류 ${countTopHeadings(text)}개, 중분류 ${countSubHeadings(text)}개)`);
          } else {
            writeLog('WARN', 'AI', '본문 재생성 — 구조 보정 재시도 결과도 기준 미달, 원본 유지');
          }
        } catch (e) {
          writeLog('WARN', 'AI', '본문 재생성 — 구조 보정 재시도 실패', e.message);
        }
      }
    }
    // 2026-07-08 신규, 2026-07-22(4차): 썸네일 문구 재생성에도 전체 생성과
    // 동일한 검토+어절후퇴 안전망 적용(reviewAndFixThumbTextEnding 공용
    // 함수). 기존엔 20자 초과 절삭만 있어 재생성 버튼 쪽에서만 "...건강을"
    // 처럼 끝맺음이 어색한 사례가 실사용으로 확인됨 — 두 경로를 동일하게
    // 보호하도록 통일.
    if (params.section === 'thumbText') {
      text = await reviewAndFixThumbTextEnding(text, params.topic);
    }
    return { success: true, text };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── 발행 전 미리보기 HTML 조립 (2026-07-07 신규, 같은 날 이미지 5장
// 확대에 맞춰 재작성) ──────────────────────────────────────────
// 실제 발행(publishToNaver)과 완전히 동일한 조립 순서(도입부 → 이미지1 →
// 본문 4조각(대분류1 도입/중분류1/중분류2/대분류2) 사이사이에 이미지
// 2~4 → 이미지5 → 마무리 → 관련 사이트)를 그대로 재사용해, 브라우저
// 자동화 없이 텍스트 섹션 HTML만 만들어 돌려준다. 이미지 자체는 렌더러가
// 이미 갖고 있는 이미지 URL로 <img> 태그를 직접 배치하므로, 여기서는
// 섹션 HTML과 각 조각의 존재 여부만 알려주면 충분하다.
async function composePreviewSections({ title, tone, intro, body, conclusion, links, editorFont, stylePreset, reviewProductName, coupangSubId }) {
  const iconCycler = makeIconCycler(stylePreset.h2.icons);
  const introHtml = buildIntroHtml(intro, editorFont, iconCycler, stylePreset);

  // 본문을 이미지 삽입 지점 기준 4조각으로 분할 (splitBodyForImages 참고 —
  // publishToNaver의 실제 발행 로직과 동일한 함수를 공유해 미리보기와
  // 실제 발행 결과가 어긋나지 않도록 함)
  const { part1, part2, part3, part4 } = splitBodyForImages(body);
  const bodyPart1Html = part1 ? buildBodyHtml(part1, editorFont, iconCycler, stylePreset) : null;
  const bodyPart2Html = part2 ? buildBodyHtml(part2, editorFont, iconCycler, stylePreset) : null;
  const bodyPart3Html = part3 ? buildBodyHtml(part3, editorFont, iconCycler, stylePreset) : null;
  const bodyPart4Html = buildBodyHtml(part4, editorFont, iconCycler, stylePreset);

  const conclusionHtml = buildConclusionHtml(conclusion, editorFont, iconCycler, stylePreset);
  // 2026-07-23 신규: 게시 직전과 동일하게 미리보기에서도 실제 접속 가능한
  // 링크만 남기고 나머지는 제외(발행 결과와 어긋나지 않도록)
  const verifiedLinks = await filterReachableLinks(links);
  const linksHtml = buildLinksHtml(verifiedLinks, editorFont);

  // 2026-07-23 신규: 제휴 광고 — publishToNaver와 동일하게 resolveAffiliateAd로
  // 게이팅(리뷰형 톤 + 위치설정 + 키등록)한 뒤 미리보기에도 반영해, 실제
  // 발행 결과와 미리보기가 어긋나지 않도록 한다.
  // 2026-08-07 신규: 사용자가 리뷰형 선택 시 입력한 제품명(reviewProductName)이
  // 있으면 제목 대신 그 제품명을 검색어로 우선 사용 — 특정 상품을 정확히
  // 지정해서 노출시키고 싶다는 요청.
  // 2026-08-19 신규: 미리보기도 실제 발행과 동일하게 coupangSubId(발행 예정
  // 계정의 naver_id) 전달 — post:renderPreview 핸들러에서 accountId로 조회해 넘겨줌.
  const adResult = await resolveAffiliateAd((reviewProductName || title || '').trim(), tone, coupangSubId);
  const adHtml = adResult ? buildAffiliateAdHtml(adResult.product, adResult.platform, editorFont) : '';
  const adProductImage = adResult ? adResult.product.image : null;
  const adPosition = adResult ? adResult.position : 'none';
  // 2026-07-23 신규: 실제 발행은 CTA를 "상품 보기" 버튼 이미지로 삽입하므로
  // (텍스트+CSS 방식은 SE3에서 스타일 유지 실패 확인), 미리보기에서도
  // 같은 로컬 버튼 이미지를 보여줄 수 있도록 플랫폼 값을 함께 반환
  const adPlatform = adResult ? adResult.platform : null;

  return {
    introHtml, bodyPart1Html, bodyPart2Html, bodyPart3Html, bodyPart4Html,
    conclusionHtml, linksHtml,
    hasPart1: !!part1, hasPart2: !!part2, hasPart3: !!part3,
    adHtml, adProductImage, adPosition, adPlatform,
  };
}

// ── IPC: 발행 전 미리보기 (2026-07-07 신규) ───────────────────
// 수동/반자동 전용(완전자동 processLoopStep에는 적용하지 않음 — 사람이
// 지켜보지 않는 무인 실행이 전제라 발행 직전에 멈춰 승인을 기다리는 것
// 자체가 완전자동의 목적과 상충되기 때문. 2026-07-07 사용자 확인:
// "완전자동 모드는 제외"). "미리보기" 체크박스가 켜진 상태로 즉시발행/
// 예약발행을 누르면, 실제 브라우저 자동화 전에 먼저 이 IPC로 미리보기용
// 썸네일·본문 HTML을 만들어 화면에 보여준다.
// 여기서 만든 썸네일(thumbTempPath)과 확정한 색상 프리셋 인덱스
// (resolvedStyleIndex) + 구조 선택(resolvedLayoutId, 2026-07-24 신규)은,
// 사용자가 미리보기를 확인하고 실제 발행을 진행할 때 publish:now/schedule
// → publishToNaver로 그대로 전달되어 재사용된다 — 그래야 미리본 색상·
// 구조·썸네일과 실제 발행 결과가 달라지는 문제(랜덤이 두 번 다르게
// 뽑히는 경우)를 막을 수 있다.
ipcMain.handle('post:renderPreview', async (event, { title, thumbText, intro, body, conclusion, links, hashtags, autoThumbnail, thumbBgUrl, tone, reviewProductName, accountId }) => {
  try {
    // 2026-08-19 신규: 발행 예정 계정의 naver_id를 쿠팡 subId로 조회 —
    // 미리보기도 실제 발행과 동일한 subId가 반영되도록 함(사용자 요청).
    let coupangSubId;
    if (accountId) {
      try {
        const { getDB } = require('./src/db');
        coupangSubId = getDB().prepare('SELECT naver_id FROM accounts WHERE id = ?').get(accountId)?.naver_id || undefined;
      } catch {}
    }
    const editorFont = (getStore().get('settings.editorFont', '') || '').trim();
    const styleSetting = getStore().get('settings.postStyle', -1);
    const resolvedStyleIndex = (styleSetting >= 0 && styleSetting < POST_STYLE_PRESETS.length)
      ? styleSetting
      : Math.floor(Math.random() * POST_STYLE_PRESETS.length);
    const layoutSetting = getStore().get('settings.postLayout', -1);
    const resolvedLayoutId = resolvePostLayout(layoutSetting);
    const stylePreset = { ...(POST_STYLE_PRESETS[resolvedStyleIndex] || POST_STYLE_PRESETS[0]), layout: resolvedLayoutId };

    let thumbDataUrl = null;
    let thumbTempPath = null;
    if (autoThumbnail && title) {
      // 2026-07-07: 사용자가 이미지 카드를 클릭해 썸네일 배경을 직접 선택한
      // 경우 thumbBgUrl로 전달됨 — 없으면 기존 자동 검색 그대로 사용.
      // 2026-07-08: 썸네일 전용 문구(thumbText)가 있으면 제목 대신 사용 —
      // 없으면(구버전 초안 등) 기존처럼 title로 폴백.
      thumbTempPath = await generateThumbnail((thumbText || '').trim() || title, hashtags || [], thumbBgUrl || null);
      if (thumbTempPath) {
        try {
          const buf = fs.readFileSync(thumbTempPath);
          thumbDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
        } catch (e) {
          writeLog('WARN', 'PREVIEW', '썸네일 미리보기 인코딩 실패', e.message);
        }
      }
    }

    const sections = await composePreviewSections({ title, tone, intro, body, conclusion, links, editorFont, stylePreset, reviewProductName, coupangSubId });

    return { success: true, ...sections, thumbDataUrl, thumbTempPath, resolvedStyleIndex, resolvedLayoutId };
  } catch (err) {
    writeLog('ERROR', 'PREVIEW', '미리보기 생성 실패', err.message);
    return { success: false, error: err.message };
  }
});

// ── IPC: 쿠키 유효성 확인 ────────────────────────────────────
ipcMain.handle('account:checkStatus', async (event, id) => {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const row = db.prepare('SELECT cookies_encrypted FROM accounts WHERE id = ?').get(id);

    if (!row?.cookies_encrypted) {
      db.prepare("UPDATE accounts SET status = 'expired' WHERE id = ?").run(id);
      return { success: true, status: 'expired' };
    }

    const cookiesJson = decrypt(row.cookies_encrypted);
    if (!cookiesJson) {
      db.prepare("UPDATE accounts SET status = 'expired' WHERE id = ?").run(id);
      return { success: true, status: 'expired' };
    }

    const cookies = JSON.parse(cookiesJson);
    const nowSec = Math.floor(Date.now() / 1000);

    // NID_AUT 쿠키 만료 여부 체크
    const authCookie = cookies.find(c => c.name === 'NID_AUT');
    if (!authCookie) {
      db.prepare("UPDATE accounts SET status = 'expired' WHERE id = ?").run(id);
      return { success: true, status: 'expired' };
    }

    if (authCookie.expirationDate && authCookie.expirationDate < nowSec) {
      db.prepare("UPDATE accounts SET status = 'expired' WHERE id = ?").run(id);
      return { success: true, status: 'expired' };
    }

    db.prepare("UPDATE accounts SET status = 'active' WHERE id = ?").run(id);
    return { success: true, status: 'active' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── Unsplash 이미지 검색 공통 함수 ───────────────────────────
async function searchUnsplash(apiKey, query, perPage = 30, page = 1) {
  const url = `https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=${perPage}&page=${page}`;
  const res  = await fetch(url, { headers: { Authorization: `Client-ID ${apiKey}` } });
  if (!res.ok) throw new Error(`Unsplash HTTP ${res.status}`);
  const data = await res.json();
  return (data.results || []).map(p => ({
    id:           p.id,
    url:          p.urls.regular,
    thumb:        p.urls.thumb,
    alt:          p.alt_description || query,
    photographer: p.user?.name || '',
    profileUrl:   p.user?.links?.html || '',
  }));
}

// ── IPC: 이미지 일괄 검색 (글 생성 후 3장 자동 추천) ─────────
// 2026-08-20 수정(개발자 전용 실험): searchImagesMultiProvider()로 교체 —
// isDev가 아니면 이 함수 내부에서 항상 'unsplash' 경로로만 동작하므로
// 배포판 사용자 입장에서는 기존과 완전히 동일(에러 메시지 포함).
ipcMain.handle('image:search', async (event, { keywords, excludeIds = [] }) => {
  try {
    const query   = keywords.slice(0, 3).join(' ');
    // 2026-07-07: 한글 키워드 검색 결과 0건 시 단순화 → AI 영어 번역까지
    // 시도하는 공용 헬퍼로 교체(기존엔 재시도 없이 바로 빈 결과 반환).
    // 2026-08-04: 이미지 후보 5장→10장 확대에 맞춰 원본 풀도 30→40으로 소폭 확대
    const { pool, error } = await searchImagesMultiProvider(query, 40, 'IMAGE');
    if (error) return { success: false, error };
    const filtered = pool.filter(p => !excludeIds.includes(p.id));

    // 2026-07-07: 3장 → 5장으로 확대 (이미지 삽입 위치 5곳으로 변경)
    // 2026-08-04: 5장 → 10장으로 재확대 — 기존 5곳(항상 삽입)에 더해 추가
    // 5장은 발행 시 1~5장만 무작위(또는 사용자 수동 선택)로 보너스 삽입됨
    const picked = pickImagesFromPool(filtered, 10);

    return { success: true, images: picked };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// 2026-07-06 신규: 자동화 루프 백엔드(main 프로세스)에서 언스플래시 이미지를
// 자동으로 골라주기 위한 공통 함수 — 위 image:search IPC 핸들러(수동 "글 생성"
// 화면에서 렌더러가 호출)와 동일한 검색/선택 로직을 그대로 재사용한다.
// 자동화 루프는 렌더러를 거치지 않고 main 프로세스 안에서 바로 발행까지
// 진행하므로, image:search를 호출할 수 없어 별도 함수로 분리함.
// 키 미설정/검색 실패 시에도 예외를 던지지 않고 빈 배열을 반환 — 이미지가
// 없다고 해서 발행 자체가 막히지 않도록(수동 흐름과 동일한 완화 처리).
// 2026-07-06 추가: 검색 결과가 0건이면(한국어 복합어가 언스플래시와 궁합이
// 안 좋아 자주 발생 — 예: "강아지 운동장") 키워드를 단순화해 재검색을
// 시도하고, 성공/실패 각 단계를 자동화 루프 로그에 남겨 원인을 바로 알 수
// 있게 한다(이전에는 0건일 때 아무 로그도 남지 않아 진단이 불가능했음).
// 2026-07-07: 이미지 3장 → 5장으로 확대(이미지 삽입 위치가 5곳으로
// 늘어남에 따라 count 매개변수화). pool 안에서 균등 간격으로 count개
// 선택(중복 방지), 부족하면 앞에서부터 순환해 채움.
function pickImagesFromPool(pool, count = 5) {
  // 2026-07-16 변경: 기존엔 "0, step, step*2, ..." 처럼 항상 같은 자리만
  // 뽑아서, 같거나 비슷한 키워드로 여러 번 발행하면 이미지가 그대로
  // 겹치는 문제가 있었음(네이버 노출에 불리할 수 있음 — 사용자 확인).
  // Unsplash 검색 결과는 관련성 순으로 정렬되므로, 페이지를 넓히는 대신
  // (엉뚱한 사진 섞일 위험 증가) 같은 1페이지 안에서 "관련성 높은 상위
  // 구간"으로 후보를 좁힌 뒤, 그 안에서만 무작위로 골라 다양성을 확보한다.
  // 관련성 기준 자체는 그대로 유지되므로 이전보다 엉뚱한 이미지가 섞일
  // 위험이 늘어나지 않는다.
  const relevantSlice = pool.slice(0, Math.min(pool.length, Math.max(count * 4, 20)));
  const shuffled = [...relevantSlice];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const picked = shuffled.slice(0, count);
  // 후보가 count보다 적으면(검색 결과 자체가 적을 때) 남은 자리는 순환 채움
  while (picked.length < count && pool.length > 0) {
    picked.push(pool[picked.length % pool.length]);
  }
  return picked;
}

async function autoPickUnsplashImages(keywords) {
  const query = (Array.isArray(keywords) ? keywords : [keywords]).slice(0, 3).join(' ');
  try {
    const apiKey = getStore().get('settings.unsplashKey', '');
    if (!apiKey) return { images: [], error: 'Unsplash API 키가 설정되지 않았습니다.' };

    // 2026-07-07: 단순화 재검색까지도 0건이면 AI 영어 번역 재검색까지
    // 시도하는 공용 헬퍼로 교체(기존 단순화 재검색 로직은 그대로 유지됨).
    // 2026-08-04: image:search와 동일하게 10장 확대에 맞춰 풀 사이즈도 확대
    const pool = await searchUnsplashWithFallback(apiKey, query, 40, 'LOOP');

    if (!pool.length) {
      return { images: [], error: null };
    }

    // 2026-08-04: 자동화 루프(완전자동/반자동)도 수동 화면과 동일하게
    // 10장을 확보해, publishToNaver의 보너스 이미지 로직이 자동화 루프
    // 발행에서도 동작하도록 함(기존 5장 삽입 로직은 그대로 유지).
    return { images: pickImagesFromPool(pool, 10), error: null };
  } catch (err) {
    return { images: [], error: err.message };
  }
}

// ── IPC: 이미지 1장 교체 ─────────────────────────────────────
ipcMain.handle('image:swapOne', async (event, { keywords, excludeIds = [] }) => {
  try {
    const store  = getStore();
    const apiKey = store.get('settings.unsplashKey', '');
    if (!apiKey) return { success: false, error: 'Unsplash API 키 없음' };

    const query    = keywords.slice(0, 3).join(' ');
    const page     = Math.floor(Math.random() * 3) + 1; // 1~3 페이지 랜덤
    // 2026-07-07: 한글 키워드 검색 결과 0건 시 단순화 → AI 영어 번역까지 시도
    const pool     = await searchUnsplashWithFallback(apiKey, query, 30, 'IMAGE', page);
    const filtered = pool.filter(p => !excludeIds.includes(p.id));

    if (!filtered.length) return { success: false, error: '교체할 이미지가 없습니다.' };
    const image = filtered[Math.floor(Math.random() * filtered.length)];
    return { success: true, image };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 로컬 이미지 업로드 ──────────────────────────────────
ipcMain.handle('image:upload', async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: '이미지 선택',
      properties: ['openFile'],
      filters: [{ name: '이미지', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'] }],
    });
    if (result.canceled || !result.filePaths.length) return { success: false, cancelled: true };

    const filePath = result.filePaths[0];
    const ext      = filePath.split('.').pop().toLowerCase();
    const mimeMap  = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
    const mime     = mimeMap[ext] || 'image/jpeg';

    // 2026-10-06 신규(사용자 요청): 직접 촬영 후 보정한 사진은 용량이 커서
    // (수십 MB) 네이버 에디터에 원본 그대로 붙여넣을 때 오류가 발생하는
    // 문제가 보고됨. 기존에는 fs.readFileSync 결과를 가공 없이 그대로
    // base64 인코딩해 저장했음(용량 축소 전혀 없음). Electron 내장
    // nativeImage(별도 패키지 설치 불필요 — 제휴 광고 이미지 축소에 이미
    // 실사용 검증된 것과 동일한 API)로 업로드 시점에 미리 "긴 변 기준
    // 업로드용 해상도"로 축소 + JPEG 재인코딩해 저장한다. 이렇게 하면
    // (1) 미리보기에 저장되는 데이터 용량도 함께 줄고, (2) 발행 시
    // 네이버 에디터로 들어가는 용량도 같이 줄어드는 효과를 한 곳에서
    // 얻을 수 있다. gif(애니메이션)는 리사이즈/재인코딩 시 움직임이
    // 깨질 수 있어 원본 그대로 유지. 디코딩 실패 등 예외 상황에서는
    // 발행 자체가 막히지 않도록 원본 그대로 폴백한다.
    const MAX_UPLOAD_DIMENSION = 1920; // 네이버 블로그 본문 표시 기준 이보다 클 필요 없음
    const UPLOAD_JPEG_QUALITY  = 85;   // 육안상 원본과 차이가 거의 없는 수준

    let dataUrl;
    const rawBuf = fs.readFileSync(filePath);

    if (ext === 'gif') {
      dataUrl = `data:${mime};base64,${rawBuf.toString('base64')}`;
    } else {
      try {
        const { nativeImage } = require('electron');
        let img = nativeImage.createFromBuffer(rawBuf);
        if (img.isEmpty()) {
          writeLog('WARN', 'IMAGE', '로컬 업로드 이미지 축소용 디코딩 실패 — 원본 그대로 사용', filePath);
          dataUrl = `data:${mime};base64,${rawBuf.toString('base64')}`;
        } else {
          const orig = img.getSize();
          const longSide = Math.max(orig.width, orig.height);
          if (longSide > MAX_UPLOAD_DIMENSION) {
            const ratio = MAX_UPLOAD_DIMENSION / longSide;
            const resized = img.resize({
              width: Math.max(1, Math.round(orig.width * ratio)),
              height: Math.max(1, Math.round(orig.height * ratio)),
            });
            if (!resized.isEmpty()) {
              img = resized;
              writeLog('INFO', 'IMAGE', '로컬 업로드 이미지 축소', `${orig.width}x${orig.height} → ${img.getSize().width}x${img.getSize().height}`);
            }
          }
          if (ext === 'png') {
            // 투명도를 가질 수 있는 PNG는 포맷 유지(해상도만 축소)
            dataUrl = img.toDataURL();
          } else {
            // jpg/jpeg/webp는 JPEG로 재인코딩해 용량을 추가로 절감
            const jpegBuf = img.toJPEG(UPLOAD_JPEG_QUALITY);
            dataUrl = `data:image/jpeg;base64,${jpegBuf.toString('base64')}`;
          }
        }
      } catch (e) {
        writeLog('WARN', 'IMAGE', '로컬 업로드 이미지 축소 중 예외 — 원본 그대로 사용', e.message);
        dataUrl = `data:${mime};base64,${rawBuf.toString('base64')}`;
      }
    }

    return { success: true, image: { id: `local_${Date.now()}`, url: dataUrl, thumb: dataUrl, alt: '', photographer: '로컬 이미지' } };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── macOS 알림 ───────────────────────────────────────────────
function sendNotification(title, body) {
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body }).show();
    }
  } catch { /* ignore */ }
}

// ── 이미지 삽입: 사진 툴바 버튼 → URL 입력 방식 ─────────────
// ── 이미지 URL → Buffer 다운로드 (리다이렉트 자동 추적) ────────
async function downloadImageBuffer(imageUrl) {
  return new Promise((resolve, reject) => {
    const req = net.request({ method: 'GET', url: imageUrl });
    const chunks = [];
    req.on('response', (res) => {
      res.on('data',  (chunk) => chunks.push(chunk));
      res.on('end',   () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('redirect', () => { req.followRedirect(); });
    req.on('error', reject);
    req.end();
  });
}

// ── 이미지 클립보드 붙여넣기 방식 삽입 ────────────────────────
// 사진 버튼/다이얼로그 없이: 다운로드 → nativeImage → clipboard.writeImage → paste()
// scale(2026-07-23 신규, 기본 1=원본 크기 유지): 1보다 작으면 Electron
// nativeImage.resize()로 붙여넣기 전에 실제 픽셀 크기 자체를 줄인다 —
// SE3 자체 크기조절 UI를 자동화하는 대신(버튼 이미지 축소 때와 동일한
// 방식) 소스 자체를 작게 만들어 넣는 방식이라 별도 리사이즈 자동화가
// 필요 없다. 기존 본문 이미지 호출부는 scale을 안 넘기므로 전부 그대로
// 원본 크기 유지(제휴 광고 상품 이미지에만 이 옵션을 사용).
async function insertImageViaClipboard(publishWin, imageUrl, scale = 1, fixedSize = null, skipStockProcess = false) {
  if (!imageUrl || publishWin.isDestroyed()) return false;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const { nativeImage } = require('electron');
  const isLocalDataUrl = imageUrl.startsWith('data:');

  try {
    let img;
    if (isLocalDataUrl) {
      // 2026-09-13 추가: 지금까지는 이 함수 맨 위에서 data: URL(사용자가
      // 로컬에서 업로드한 사진)이면 무조건 false를 반환해 조용히 건너뛰고
      // 있었음 — 사용자 실사용으로 "본문에 로컬 사진이 통째로 빠진다"는
      // 문제로 확인됨. data: URL은 이미 완성된 이미지 데이터라 다운로드가
      // 필요 없고, nativeImage로 직접 디코딩하면 된다.
      writeLog('INFO', 'PUBLISH', '로컬 이미지(업로드) 클립보드 삽입 시작');
      img = nativeImage.createFromDataURL(imageUrl);
      if (img.isEmpty()) {
        writeLog('WARN', 'PUBLISH', '로컬 이미지 변환 실패 (isEmpty) — data URL 손상 가능성, 건너뜀');
        return false;
      }
    } else {
      writeLog('INFO', 'PUBLISH', '이미지 다운로드 시작', imageUrl.slice(0, 80));
      let buf = await downloadImageBuffer(imageUrl);
      writeLog('INFO', 'PUBLISH', '이미지 다운로드 완료', `${buf.length} bytes`);

      img = nativeImage.createFromBuffer(buf);
      if (img.isEmpty()) {
        // 2026-08-24 추가: 실사용 테스트로 Pixabay 다운로드 URL이 간헐적으로
        // 정상 이미지 대신 손상/빈 응답(예: 19바이트)을 주는 사례를 확인.
        // 일시적 네트워크/CDN 이슈일 가능성이 높아 보여, 완전히 포기하기
        // 전에 짧은 대기 후 재다운로드를 최대 2회 더 시도한다(총 3회).
        writeLog('WARN', 'PUBLISH', '이미지 변환 실패 (isEmpty) — 재다운로드 시도', `buf=${buf.length}`);
        for (let attempt = 1; attempt <= 2 && img.isEmpty(); attempt++) {
          await sleep(500);
          buf = await downloadImageBuffer(imageUrl);
          writeLog('INFO', 'PUBLISH', `이미지 재다운로드(${attempt}/2)`, `${buf.length} bytes`);
          img = nativeImage.createFromBuffer(buf);
        }
        if (img.isEmpty()) {
          writeLog('WARN', 'PUBLISH', '이미지 변환 실패 (isEmpty) — 재다운로드 후에도 실패', `buf=${buf.length}`);
          return false;
        }
        writeLog('INFO', 'PUBLISH', '이미지 재다운로드로 복구 성공');
      }

      // 2026-09-13 신규: 스톡 사진(원격 URL로 받아온 사진) 자동 가공 —
      // 제휴 광고 상품 이미지(skipStockProcess=true)와 로컬 업로드 사진
      // (위 isLocalDataUrl 분기)에는 적용하지 않는다. 다운로드+디코딩이
      // 정상 확인된 뒤에만 가공을 시도하고, 실패 시 원본 img를 그대로
      // 사용(발행이 이 단계에서 절대 막히지 않도록 안전하게 폴백).
      if (!skipStockProcess && getStore().get('settings.stockPhotoAutoProcess', true)) {
        try {
          const processedDataUrl = await processStockPhotoDataUrl(img.toDataURL());
          if (processedDataUrl) {
            const processedImg = nativeImage.createFromDataURL(processedDataUrl);
            if (!processedImg.isEmpty()) {
              img = processedImg;
              writeLog('INFO', 'PUBLISH', '스톡 사진 자동 가공 완료(크롭/반전/색감조정)');
            } else {
              writeLog('WARN', 'PUBLISH', '스톡 사진 가공 결과 손상 — 원본 사용');
            }
          }
        } catch (e) {
          writeLog('WARN', 'PUBLISH', '스톡 사진 자동 가공 예외 — 원본 사용', e.message);
        }
      }
    }

    // 2026-07-23: "원본 대비 %" 축소는 원본이 크면(예: 1200x1200 → 70%=840x840)
    // 네이버 블로그 본문 폭(약 650~700px)보다 여전히 커서 브라우저가 자동으로
    // 100% 폭에 맞춰버려 시각적으로 축소 효과가 없는 문제 확인(실사용 테스트).
    // fixedSize가 지정되면 원본 크기와 무관하게 "긴 쪽 기준 고정 픽셀"로
    // 비율 유지하며 축소/확대(정사각형이면 fixedSize x fixedSize 그대로,
    // 비정사각형이면 찌그러짐 없이 비율 유지).
    if (fixedSize && fixedSize > 0) {
      const orig = img.getSize();
      const ratio = fixedSize / Math.max(orig.width, orig.height);
      const resized = img.resize({
        width: Math.max(1, Math.round(orig.width * ratio)),
        height: Math.max(1, Math.round(orig.height * ratio)),
      });
      if (!resized.isEmpty()) {
        img = resized;
        writeLog('INFO', 'PUBLISH', '이미지 고정크기 축소', `${orig.width}x${orig.height} → ${img.getSize().width}x${img.getSize().height} (기준 ${fixedSize}px)`);
      } else {
        writeLog('WARN', 'PUBLISH', '이미지 고정크기 축소 실패 — 원본 크기로 진행');
      }
    } else if (scale && scale > 0 && scale < 1) {
      const orig = img.getSize();
      const resized = img.resize({
        width: Math.max(1, Math.round(orig.width * scale)),
        height: Math.max(1, Math.round(orig.height * scale)),
      });
      if (!resized.isEmpty()) {
        img = resized;
        writeLog('INFO', 'PUBLISH', '이미지 축소', `${orig.width}x${orig.height} → ${img.getSize().width}x${img.getSize().height} (${Math.round(scale*100)}%)`);
      } else {
        writeLog('WARN', 'PUBLISH', '이미지 축소 실패 — 원본 크기로 진행');
      }
    }

    clipboard.writeImage(img);
    await sleep(200);
    publishWin.webContents.paste();
    const sz = img.getSize();
    writeLog('INFO', 'PUBLISH', '이미지 클립보드 붙여넣기 완료', `${sz.width}x${sz.height}`);
    await sleep(1200);

    return true;
  } catch (e) {
    writeLog('ERROR', 'PUBLISH', 'insertImageViaClipboard 오류', e.message);
    return false;
  }
}

// ── HTML 빌더 (SE3 붙여넣기용 — 표(table) 기반 색상 박스 + 폰트) ──────
// ※ 실제 발행 성공 글(blog.naver.com/skysmoga/224333233715) 구조 분석 결과:
//   네이버 SE3 에디터는 붙여넣기 시 <div style="background/border..."> 형태의
//   임의 박스는 컴포넌트로 인식하지 못해 서식이 깨지거나 텍스트가 안 보이는
//   문제가 있음. 색상 박스는 반드시 1칸 <table>이어야 SE3가 표 컴포넌트로
//   인식해 테두리·배경·텍스트가 그대로 보존됨. 색상 값도 실제 성공 글 기준.

const H2_ICONS = ['✅', '🔥', '💡'];

// 2026-07-07 신규: 본문 서식 스타일 5종 — 계정/글마다 항상 같은 초록/회색
// 배색만 나오던 문제(사용자 리포트: "여러 계정이 전부 같은 서식으로 보임")를
// 해결하기 위해 대분류(h2)/중분류(h3)/소분류(h4) 색상·아이콘을 프리셋으로
// 분리. 각 프리셋 내에서 h2/h3/h4는 서로 다른 색상을 쓰도록 설계(요청:
// "대분류·중분류·소분류마다 색상이 중복되지 않게"). 환경설정 > 글 설정 >
// "본문 서식 스타일"에서 특정 스타일 고정 또는 "랜덤"(매 발행마다 무작위)
// 선택 가능 — settings.postStyle: -1(랜덤) | 0~4(고정 인덱스). 색상
// 팔레트만 담당(구조는 아래 POST_LAYOUT_KINDS가 별도로 담당 — 2026-07-24
// 사용자 요청으로 색상/구조를 독립된 두 축으로 분리. 애초엔 신규 구조
// 4종에 색을 하나씩 고정해서 통합 리스트로 만들었으나, 사용자가 "기존
// 색 버튼은 그대로 유지, 구조는 별도 드롭다운으로, 서로 조합 가능하게"
// 요청해 이 구조로 변경함. [[post-style-structural-expansion]] 참고).
const POST_STYLE_PRESETS = [
  { // 0: 그린 (기존 스타일 그대로 유지 — 하위 호환)
    id: 'green', label: '그린',
    h2: { border: 'rgb(3,199,90)',   bg: 'rgb(240,255,244)', text: 'rgb(26,122,60)',  icons: ['✅', '🔥', '💡'] },
    h3: { border: 'rgb(136,136,136)',bg: 'rgb(238,238,238)', text: 'rgb(34,34,34)',   symbol: '◼' },
    h4: { text: 'rgb(68,68,68)', symbol: '▪' },
  },
  { // 1: 블루
    id: 'blue', label: '블루',
    h2: { border: 'rgb(37,99,235)',  bg: 'rgb(239,246,255)', text: 'rgb(29,78,216)',  icons: ['📘', '🔷', '💧'] },
    h3: { border: 'rgb(100,116,139)',bg: 'rgb(238,238,238)', text: 'rgb(51,65,85)',   symbol: '◆' },
    h4: { text: 'rgb(71,85,105)', symbol: '▸' },
  },
  { // 2: 오렌지
    id: 'orange', label: '오렌지',
    h2: { border: 'rgb(234,88,12)',  bg: 'rgb(255,247,237)', text: 'rgb(154,52,18)',  icons: ['🔥', '🧡', '📍'] },
    h3: { border: 'rgb(161,98,7)',   bg: 'rgb(238,238,238)', text: 'rgb(120,53,15)',  symbol: '◈' },
    h4: { text: 'rgb(146,64,14)', symbol: '➤' },
  },
  { // 3: 퍼플
    id: 'purple', label: '퍼플',
    h2: { border: 'rgb(124,58,237)', bg: 'rgb(245,243,255)', text: 'rgb(91,33,182)',  icons: ['💜', '🔮', '✨'] },
    h3: { border: 'rgb(107,114,128)',bg: 'rgb(238,238,238)', text: 'rgb(55,65,81)',   symbol: '◇' },
    h4: { text: 'rgb(75,85,99)', symbol: '▹' },
  },
  { // 4: 민트
    id: 'teal', label: '민트',
    h2: { border: 'rgb(13,148,136)', bg: 'rgb(240,253,250)', text: 'rgb(15,118,110)', icons: ['🌿', '💠', '✅'] },
    h3: { border: 'rgb(71,85,105)',  bg: 'rgb(238,238,238)', text: 'rgb(51,65,85)',   symbol: '◼' },
    h4: { text: 'rgb(51,65,85)', symbol: '▪' },
  },
];

// settings.postLayout 값(-1(랜덤) | 'box'|'leftbar'|'underline'|'newspaper'
// |'banner') — 대분류/중분류를 "어떻게 감싸는지"만 담당하는 구조 축.
// 색상은 여기 관여하지 않고 항상 POST_STYLE_PRESETS(위 5색)에서 옴 —
// 그래서 예: leftbar + 퍼플 = 보라색 좌측 컬러바 처럼 자유 조합됨.
// 1차 4종만 추가, 나머지 16종은 추후 4개씩 순차 추가 예정.
const POST_LAYOUT_KINDS = [
  { id: 'box', label: '박스형' },
  { id: 'leftbar', label: '좌측 컬러바형' },
  { id: 'underline', label: '언더라인형' },
  { id: 'newspaper', label: '신문기사형' },
  { id: 'banner', label: '대문자 배너형' },
];

function resolvePostLayout(postLayoutSetting) {
  if (postLayoutSetting === -1 || postLayoutSetting == null) {
    return POST_LAYOUT_KINDS[Math.floor(Math.random() * POST_LAYOUT_KINDS.length)].id;
  }
  return POST_LAYOUT_KINDS.find(k => k.id === postLayoutSetting) ? postLayoutSetting : 'box';
}

// settings.postStyle 값(-1 또는 0~4, 색상)과 settings.postLayout 값(-1
// 또는 id, 구조)을 각각 해석해 하나의 style 객체로 병합. -1이면 매
// 호출마다 무작위로 고른다(발행 1건당 1번 호출해 그 글 전체에 일관되게
// 적용). 반환값의 h2/h3/h4 색상 필드는 색상 팔레트에서, layout 필드는
// 구조 선택에서 옴 — toNaverHtml/buildIntroHtml/buildConclusionHtml은
// 이 병합된 객체 하나만 보고 렌더링(색상 출처를 몰라도 됨).
function resolvePostStyle(postStyleSetting, postLayoutSetting) {
  const idx = (postStyleSetting === -1 || postStyleSetting == null)
    ? Math.floor(Math.random() * POST_STYLE_PRESETS.length)
    : postStyleSetting;
  const colorPreset = POST_STYLE_PRESETS[idx] || POST_STYLE_PRESETS[0];
  const layout = resolvePostLayout(postLayoutSetting);
  return { ...colorPreset, layout };
}

// 대주제(H2) 아이콘 순환자 — 도입부→본문→마무리 전체에서 공유. icons 배열은
// 선택된 스타일 프리셋의 h2.icons를 사용(프리셋마다 다른 아이콘 조합).
function makeIconCycler(icons) {
  const list = icons && icons.length ? icons : H2_ICONS;
  let idx = 0;
  return () => list[(idx++) % list.length];
}

// 1칸 표 박스 (SE3 붙여넣기 호환)
function tableBox(innerHtml, borderCss, bg) {
  return `<table style="width:100%;border-collapse:collapse;">`
       + `<tbody><tr><td style="padding:9px 16px;${borderCss}background-color:${bg};">`
       + innerHtml
       + `</td></tr></tbody></table>`;
}

// 2026-07-24 신규: 글자 길이와 무관하게 항상 고정된 짧은 폭으로 나오는
// "포인트 액센트 바" — 언더라인형 전용. tableBox의 border-bottom은 표가
// width:100%라 본문 전체 폭만큼 선이 그어져 다른 레이아웃의 hr/구분선과
// 구분이 안 된다는 지적(실사용 확인)에 따라, border 대신 작은 표
// 셀 자체를 색으로 채운 고정폭 사각형을 별도로 만들어 제목 바로 아래
// 붙이려 했으나, 실사용 발행 테스트 결과 SE3가 표 셀을 "편집 가능한
// 콘텐츠 칸"으로 취급해 height:3px/font-size:1px 같은 극단적 축소 지정을
// 무시하고 자기 기본 줄높이·여백으로 되돌려버려, 얇은 선이 아니라 두꺼운
// 사각형 블록으로 나오는 버그가 확인됨(2026-07-24 후속 수정). border는
// (배경색 채우기와 달리) 셀이 아무리 커지더라도 항상 지정한 두께 그대로
// 얇은 선으로 남으므로, "배경색 채우기" 대신 "좁은 폭 표 + border-bottom"
// 방식으로 교체 — 셀 높이가 SE3에 의해 커져도 밑줄 자체는 계속 얇게 유지됨.
// [2026-07-24 후속: 현재 미사용] 이 얇은 선 자체는 문제 없었지만, 제목과
// 별개의 <table>로 붙이면 SE3가 표마다 자체 앞뒤 여백을 강제 부여해
// 제목-선 간격이 커 보이는 문제가 확인됨 — 아래 titleWithAccentBar()로
// 대체(제목+선을 한 표에 병합). 이 함수는 더 이상 호출되지 않지만 문제
// 해결 이력 보존을 위해 남겨둠.
function accentBar(widthPx, color, thicknessPx = 3) {
  return `<table style="width:${widthPx}px;border-collapse:collapse;margin:4px 0 0 0;">`
       + `<tbody><tr><td style="border-bottom:${thicknessPx}px solid ${color};padding:0;line-height:1px;font-size:1px;">&nbsp;</td></tr></tbody></table>`;
}

// 2026-07-24 후속 수정(사용자 실사용 지적): accentBar를 제목과 별개의
// <table>로 붙이면 SE3가 표를 붙여넣을 때마다 자체 기본 앞뒤 여백을
// 강제로 부여하는 것으로 보여(표 자체가 독립된 블록 컴포넌트로 취급됨),
// 얇은 선 자체는 고쳤어도 제목과 선 사이 간격이 크게 벌어져 보이는
// 문제가 실사용으로 확인됨. 1차 시도: 제목+선을 한 표(2행, colspan)로
// 합쳤으나 — 실사용 재확인 결과 여전히 제목-선 사이 간격이 크게 남음.
// 원인 재진단: 선을 그리는 2번째 행의 셀이 텍스트 없이 거의 비어있어서
// (&nbsp;만 존재) SE3가 이번에도 "내용이 거의 없는 셀"로 판단해 자기
// 기본 최소 높이로 되돌리는 것으로 보임 — 별도 표든 같은 표의 다른 행
// 이든, "텍스트 콘텐츠가 거의 없는 셀"이라는 조건 자체가 문제였음(이전에
// 발견한 "셀 높이 강제 축소 무시" 문제와 근본적으로 동일 계열). 추가로
// 밑줄이 제목 글자 길이와 무관한 고정폭(60px/40px)이라 제목이 길면
// 밑줄만 눈에 띄게 짧아 보인다는 지적도 함께 받음.
// 2차 수정(현재): 접근 자체를 바꿔 별도의 "선 전용 행/셀"을 만들지 않고,
// 제목 텍스트가 들어있는 셀 자체에 border-bottom을 직접 건다. 이 셀은
// 실제 텍스트(제목)를 담고 있어 "내용 거의 없음" 판정을 받지 않으므로
// SE3가 높이를 강제로 늘릴 이유가 없고, 표 폭을 지정하지 않아
// (shrink-to-fit) 밑줄 길이가 자연스럽게 제목 글자 폭 + 약간의 여유
// (오른쪽 padding)에 맞춰짐. **실사용 미검증** — SE3가 표의 자동폭
// (고정 width 미지정)을 그대로 유지해주는지가 이번에 처음 검증하는 지점.
function titleWithAccentBar(titleInnerHtml, color, thicknessPx = 3) {
  return `<table style="border-collapse:collapse;">`
       + `<tbody><tr><td style="padding:0 8px 3px 0;border:none;border-bottom:${thicknessPx}px solid ${color};">${titleInnerHtml}</td></tr></tbody></table>`;
}

// [2026-07-24 3차 수정: 위 titleWithAccentBar 실사용 재확인 결과] shrink-to-fit
// (width 미지정) 표도 SE3가 붙여넣을 때 결국 폭을 100%로 강제 확장해버려
// "글자 밑에만"이 아니라 다시 "전체 폭 구분선"으로 돌아가는 것이 확인됨
// — 표 기반으로는 "글자 폭에만 붙는 밑줄"을 만들 수 없다는 결론.
// 접근을 표 자체에서 벗어나는 쪽으로 전환: 제목 텍스트를 감싸는 인라인
// <span>에 border-bottom을 직접 건다. block 요소(div/p/table의 td)의
// border는 그 블록 전체 폭만큼 그려지지만, inline 요소(span)의 border는
// 언제나 그 안의 실제 텍스트가 차지하는 폭만큼만 그려진다 — 부모(문단/
// 표)가 SE3에 의해 아무리 넓게 강제되어도 밑줄은 글자 폭에만 붙는다.
// 지금까지의 "border가 삭제된다"는 문제는 전부 block 요소(div/p 자체,
// table의 td)에서 확인된 것이었고, span의 color/font-size 같은 인라인
// 스타일은 이미 정상적으로 살아남는 것이 확인돼 있으므로(모든 H2/H3
// 색상 표시가 이 방식), border-bottom도 같은 span 스타일 속성으로서
// 살아남을 가능성이 높다는 판단. 오른쪽에 약간의 padding을 줘 밑줄이
// 글자보다 살짝 더 길게 나오도록 함(사용자 요청). **실사용 미검증**.
// 2026-07-24 후속 수정(사용자 실사용 지적): span border 자체는 SE3에서
// 살아남는 것을 실사용으로 확인(글자 폭에만 밑줄이 붙음). 다만 (1)
// 글자와 밑줄이 너무 붙어 보임 — padding-bottom을 2px→3px로 살짝 늘림.
// (2) H2/H3가 굵기 구분 없이 똑같이 3px라 두 단계 차이가 안 느껴짐 —
// 호출부에서 H2는 4px, H3는 2px를 명시로 넘기도록 해 확연한 차이를 줌
// (기본값 3은 혹시 모를 다른 호출 대비 그대로 유지).
// 2026-07-24 CRITICAL 후속 수정(사용자가 직접 DevTools로 실제 게시글 DOM
// 확인): span의 border-bottom이 실제로는 전혀 살아남지 않고 있었음 —
// SE3가 붙여넣기 시 "텍스트에 border-bottom이 걸려있다 = 밑줄 서식"으로
// 인식해서 우리 커스텀 스타일을 통째로 버리고 자기 내장 밑줄 태그
// `<u>`로 자동 치환하고 있었음(element.style엔 color만 남고 border-bottom/
// padding은 완전히 사라짐, DOM에 `<u><b>...</b></u>`만 남아있는 것을
// 실사용으로 확인). "글자 폭에만 밑줄이 붙는다"는 이전 확인은 사실 이
// 네이티브 `<u>`의 성질 때문이었고, 두께/간격 조정이 하나도 반영 안 된
// 것도 `<u>` 태그 자체엔 px 두께 정보를 담을 수 없기 때문이었음(우리
// border-bottom 값이 변환 과정에서 버려짐).
// 수정: 처음부터 SE3가 인식하는 그 `<u>` 태그를 직접 만들어서 보낸다 —
// border-bottom 대신 text-decoration-thickness/text-decoration-color/
// text-underline-offset(모던 CSS text-decoration 세부 속성)을 `<u>`
// 자체에 건다. SE3가 이미 자기 태그로 인식되는 `<u>`는 변환 없이 그대로
// 받아들일 가능성이 있고, 이 속성들은 표준 text-decoration 계열이라
// 색상(color)처럼 살아남을 수 있다는 판단. **실사용 미검증** — 언더라인형
// 마지막 검증 라운드.
function underlineTitleP(font, marginCss, innerLabelHtml, textColor, fontSizePx, borderColor, thicknessPx = 3) {
  return `<p style="${font}margin:${marginCss};"><span style="color:${textColor};font-size:${fontSizePx}px;"><u style="text-decoration-line:underline;text-decoration-color:${borderColor};text-decoration-thickness:${thicknessPx}px;text-underline-offset:3px;"><b>${innerLabelHtml}</b></u></span></p>`;
}

// (2026-07-02) 가독성 개선: 줄바꿈 없이 이어진 긴 문단을 문장 단위로 쪼개
// 짧은 문단 여러 개로 렌더링. AI가 도입부/마무리를 줄바꿈 없는 하나의
// 덩어리 텍스트로 생성하는 경우가 많아, PC에서도 벽돌처럼 뭉쳐 보이고
// 모바일에서는 더 빽빽해 보이는 문제를 구조적으로 해결(반응형 CSS는
// 네이버 붙여넣기 시 상당 부분 걸러지므로 문단 구조 자체를 짧게 만드는
// 방식 채택). 마침표/물음표/느낌표 기준 문장 분리 후 2문장씩 묶음.
function splitIntoSentences(text) {
  const matches = (text || '').match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g);
  return (matches || [text]).map(s => s.trim()).filter(Boolean);
}
function groupSentences(sentences, perParagraph) {
  const groups = [];
  for (let i = 0; i < sentences.length; i += perParagraph) {
    groups.push(sentences.slice(i, i + perParagraph).join(' '));
  }
  return groups;
}

// boxHeadings=false 이면 ##/### 제목을 표(table) 박스로 만들지 않고
// 색상 볼드 텍스트로만 렌더링한다. (도입부/마무리처럼 이미 바깥이 표 박스인
// 경우, 안쪽에 또 표를 중첩하면 SE3가 붙여넣기 시 표를 강제 병합하면서
// 바깥 박스의 좌우 테두리가 사라지는 문제가 있어 중첩을 피하기 위함)
// style: POST_STYLE_PRESETS의 프리셋 객체(2026-07-07 신규) — 미지정 시
// 기존과 동일한 그린 프리셋(POST_STYLE_PRESETS[0])으로 폴백.
function toNaverHtml(text, fontName, iconCycler, boxHeadings, style) {
  const font = fontName ? `font-family:'${fontName}',sans-serif;` : '';
  const st = style || POST_STYLE_PRESETS[0];
  const nextH2Icon = iconCycler || makeIconCycler(st.h2.icons);
  const useBox = boxHeadings !== false;

  // ── 전처리: 인라인 마커 자동 줄 분리 ────────────────────────
  // AI가 ## / ### / #### / ▪ 를 줄 중간에 붙인 경우 → 앞에 줄바꿈 삽입
  // [2026-07-07 버그 수정] group1을 [^\n]으로 두면 "### 제목" 같은 온전한
  // 헤딩 줄의 첫 번째 #을 "앞선 일반 문자"로 오인해 "#\n## 제목"으로
  // 스스로를 망가뜨리는 문제가 있었음(중분류/소분류가 실제로는 한 단계씩
  // 격하되어 렌더링되고 있었던 근본 원인). group1에서 '#'도 제외해
  // 마커 시퀀스 내부를 잘못 쪼개지 않도록 수정.
  const preprocessed = (text || '')
    .replace(/([^\n#])(#{2,4}\s)/g, '$1\n$2')  // 줄 중간 ## ### #### → 줄바꿈
    .replace(/([^\n])(▪\s)/g,     '$1\n$2')   // 줄 중간 ▪ → 줄바꿈
    .replace(/([^\n])(❝\s)/g,     '$1\n$2');  // 줄 중간 ❝(인용구, 2026-08-25 신규) → 줄바꿈

  const lines = preprocessed.split(/\r?\n/);
  let html = '';
  let isFirstLine = true;
  let justInsertedHr = false;

  const esc    = (s) => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const inline = (s) => esc(s)
    .replace(/\*\*(.+?)\*\*/g,'<b>$1</b>')
    .replace(/\*(.+?)\*/g,'<em>$1</em>');

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const raw = line.trimEnd();
    const tok = raw.trimStart();

    // 단독 # (구분선 마커, 뒤에 내용 없음) → <hr>로 처리 (문자 그대로 노출 방지)
    if (/^#+$/.test(tok)) {
      if (!justInsertedHr) html += `<hr>`;
      justInsertedHr = true;
      isFirstLine = false;
      continue;
    }

    // #### → 소제목 (스타일 프리셋 심볼 접두, 볼드, 박스 없음, 뒤에 구분선)
    // [2026-07-07] 실제 <h4> 태그로 변경했으나, 실사용 발행 테스트 2회에서
    // SE3가 붙여넣기 시 heading 태그를 자체 컴포넌트 스키마로 정규화하며
    // 태그를 제거하는 것으로 확인되어(SEO META in 1 CLICK 확장에서 계속
    // H1~H6 전부 0으로 검출) <p><span><b> 방식으로 되돌림. 태그만 바꾸는
    // 방식으로는 이 문제를 해결할 수 없음 — 자세한 내용은 memory
    // naver-heading-tags-seo-fix.md 참고.
    // 2026-07-24 후속 수정: H4 뒤에 항상 <hr>을 붙였던 것을 제거. 지금은
    // 모든 레이아웃(box/leftbar/underline/newspaper/banner)의 H2가 표
    // 기반 박스로 감싸져 있어 "여기가 새 대분류 시작"이라는 신호는 이미
    // 그 박스가 충분히 주고 있는데, H4 바로 뒤에 또 hr을 넣으니 정작
    // 본문 문단이 H2 섹션 전체보다 H4 쪽 hr에 더 가깝게 붙어 보인다는
    // 지적(실사용 발행 테스트로 확인) — hr을 빼서 H2→H3→H4→본문이 하나로
    // 이어지는 느낌을 살림. justInsertedHr은 false로 둬 바로 이어지는
    // H2가 있을 경우(드묾) box 계열의 자체 구분선 로직이 정상 동작하게 함.
    if (/^####\s+/.test(tok)) {
      const t = tok.replace(/^####\s+/, '');
      html += `<p style="${font}margin:14px 0 4px 0;"><span style="color:${st.h4.text};font-size:14px;"><b>${st.h4.symbol} ${esc(t)}</b></span></p>`;
      justInsertedHr = false;
      isFirstLine = false;
      continue;
    }

    // ### → 중주제 (2026-07-24: layout별 분기 추가 — 'box' 계열은 기존과
    // 동일하게 useBox 플래그를 따르고, 신규 구조 스타일(leftbar/underline/
    // newspaper/banner)은 useBox와 무관하게 항상 박스 없는 자체 구조로
    // 렌더링. 각 구조는 border/background-color/font-weight만 사용해 SE3
    // 붙여넣기에서 걸러질 위험이 있는 속성(그림자/그라데이션/회전/의사요소)
    // 은 전혀 쓰지 않음.
    // 2026-07-24 후속 수정: leftbar/banner는 border를 순수 div/p에 걸었더니
    // 실제 발행에서 SE3가 그 border 스타일을 전부 삭제함을 실사용 테스트로
    // 확인(DevTools로 실제 게시글 DOM 검사 — border 흔적 전혀 없음). 표
    // (<table>) 기반 border만 SE3에서 안정적으로 살아남는다는 기존 원칙에
    // 따라 tableBox(bg:'transparent'로 배경은 안 채우고 테두리만) 방식으로
    // 재작성. newspaper/underline은 원래도 H3에 border를 안 썼으므로(italic
    // 폰트나 여백만 사용) 그대로 둠 — 이 두 개는 이 버그의 대상이 아니었음.
    if (/^###\s+/.test(tok)) {
      const t = tok.replace(/^###\s+/, '');
      const layout = st.layout || 'box';
      // 2026-07-24 후속 수정(사용자 실사용 지적): useBox=false는 이 호출이
      // buildIntroHtml/buildConclusionHtml에서 왔다는 뜻 — 그쪽이 이미
      // 바깥에서 자기 박스(leftbar/newspaper/underline 등)로 감싼 상태라,
      // 안에서 leftbar/banner가 또 자기 박스를 만들면 좌측 선이 이중으로
      // 겹치는 문제가 실사용으로 확인됨. useBox가 false면 레이아웃과
      // 무관하게 항상 박스 없는 일반 텍스트로만 렌더링.
      if (!useBox) {
        // 2026-07-24 후속 수정(사용자 실사용 지적): underline은 애초에
        // "박스"로 감싸는 레이아웃이 아니라 제목 아래 짧은 액센트 바만
        // 붙이는 방식이라, useBox=false(도입부/마무리 호출)여도 이중
        // 박스 위험이 없다. 그런데 이 분기가 무조건 plain 렌더링만 하게
        // 돼 있어 도입부/마무리에서는 언더라인형의 색/밑줄 포인트가 아예
        // 안 보이던 문제가 있었음 — underline만 예외로 accentBar 포함
        // 렌더링을 적용.
        if (layout === 'underline') {
          html += underlineTitleP(font, '0', `${st.h3.symbol} ${esc(t)}`, st.h2.border, 16, st.h2.border, 2);
        } else {
          html += `<p style="${font}margin:10px 0 4px 0;"><span style="color:${st.h3.text};font-size:17px;"><b>${st.h3.symbol} ${esc(t)}</b></span></p>`;
        }
        justInsertedHr = false;
        isFirstLine = false;
        continue;
      }
      if (layout === 'leftbar') {
        const inner = `<p style="${font}margin:0;"><span style="color:${st.h3.text};font-size:16px;"><b>${st.h3.symbol} ${esc(t)}</b></span></p>`;
        html += tableBox(inner, `border-left:3px solid ${st.h3.border};`, 'transparent');
      } else if (layout === 'newspaper') {
        html += `<p style="${font}margin:16px 0 8px 0;font-style:italic;"><span style="color:${st.h3.text};font-size:16px;"><b>${st.h3.symbol} ${esc(t)}</b></span></p>`;
      } else if (layout === 'banner') {
        const inner = `<p style="${font}margin:0;"><span style="color:${st.h3.text};font-size:15px;text-transform:uppercase;letter-spacing:0.5px;"><b>${st.h3.symbol} ${esc(t)}</b></span></p>`;
        html += tableBox(inner, `border-bottom:2px solid ${st.h3.border};`, 'transparent');
      } else if (layout === 'underline') {
        // 2026-07-24 후속 수정(사용자 실사용 지적): H3의 기존 h3.text 색은
        // 회색 박스(box 레이아웃) 안에서 쓰려고 짙은 회색/검정에 가깝게
        // 잡혀 있었음 — 흰 배경에 바로 노출되는 언더라인형에서는 그냥
        // 평범한 검정 글씨로 보여서 색·밑줄 포인트가 H2(2곳)에만 보이고
        // 더 자주 나오는 H3(4곳)는 밋밋해 "언더라인형" 정체성이 잘 안
        // 느껴진다는 지적. H3도 H2와 같은 포인트 컬러(st.h2.border)로
        // 텍스트를 칠하고 밑줄을 추가해 같은 계열의 포인트가 이어지도록
        // 함. 좌측컬러바형/신문기사형은 샘플 자체에 밑줄이 없어 이 변경
        // 대상 아님(사용자 확인). 2026-07-24 추가 후속 수정: border-bottom
        // 방식은 tableBox가 width:100%라 본문 폭만큼 선이 그어져 다른
        // 레이아웃의 구분선(hr)과 안 구분된다는 지적 — 샘플처럼 글자
        // 길이와 무관한 고정폭 짧은 액센트 바(accentBar)로 교체.
        html += underlineTitleP(font, '0', `${st.h3.symbol} ${esc(t)}`, st.h2.border, 16, st.h2.border, 2);
      } else {
        const inner = `<p style="${font}margin:0;"><span style="color:${st.h3.text};font-size:17px;"><b>${st.h3.symbol} ${esc(t)}</b></span></p>`;
        html += tableBox(inner, `border-left:4px solid ${st.h3.border};`, st.h3.bg);
      }
      justInsertedHr = false;
      isFirstLine = false;
      continue;
    }

    // ## / # → 대주제 (2026-07-24: layout별 분기 추가, 위 ### 처리와 동일한 원칙)
    // 2026-07-24 후속 수정: leftbar/newspaper/underline도 border를 순수
    // div/p에 걸었더니 SE3가 삭제함을 실사용 확인 → tableBox(bg:'transparent')
    // 방식으로 재작성. 기존에 이 세 레이아웃은 border가 살아있다는 전제로
    // margin(gapTop)만으로 섹션 간격을 줬는데, 그 margin도 순수 div/p에 건
    // 스타일이라 함께 삭제될 위험이 있어 신뢰할 수 없음 — box/banner가
    // 이미 쓰고 있는 검증된 방식(hr로 대분류 사이 구분)을 그대로 따라가도록
    // 통일. hr은 SE3 자체 컴포넌트라 스타일이 삭제될 일이 없고, 표 구조가
    // 생기면서 예전에 지적된 "박스 없이 붕 떠 보이는 간격" 문제도 함께
    // 완화될 것으로 예상.
    if (/^#{1,2}\s+/.test(tok)) {
      const t = tok.replace(/^#{1,2}\s+/, '');
      const icon = nextH2Icon();
      const layout = st.layout || 'box';

      // 2026-07-24 후속 수정(사용자 실사용 지적): useBox=false는 이 호출이
      // buildIntroHtml/buildConclusionHtml에서 왔다는 뜻 — 그쪽이 이미
      // 바깥에서 자기 박스(leftbar/newspaper/underline 등)로 감싼 상태다.
      // 그 안의 텍스트에 ## 마커가 있으면 leftbar/newspaper/underline/
      // banner가 useBox와 무관하게 항상 자기 박스를 또 만들어서, 좌측 선이
      // 이중으로 겹치고 제목이 라벨과 멀어져 보이는 문제가 실사용으로
      // 확인됨. useBox가 false면 레이아웃과 무관하게 항상 박스 없는 일반
      // 텍스트로만 렌더링해 바깥 박스 하나만 남긴다(도입부 문단 병합
      // lookahead도 이 경우엔 하지 않음 — 어차피 박스가 없으니 이후 줄은
      // 평소처럼 일반 문단으로 순서대로 렌더링되면 됨).
      if (!useBox) {
        // 2026-07-24 후속 수정(사용자 실사용 지적): underline은 박스로
        // 감싸는 레이아웃이 아니므로 useBox=false(도입부/마무리 호출)여도
        // 이중 박스 위험이 없다 — 그런데도 이 분기가 무조건 plain
        // 렌더링만 하도록 돼 있어 도입부/마무리에서 언더라인형 액센트
        // 바가 아예 안 붙던 문제(대신 buildIntroHtml/buildConclusionHtml
        // 쪽 바깥 wrapper가 전체 박스 맨 밑에 선을 그려 "밑줄이 맨
        // 마지막에만 나온다"는 문제로 나타났음)가 있었음 — underline만
        // 예외로 titleWithAccentBar 렌더링 적용, 바깥 wrapper는 더 이상
        // 감싸지 않도록 buildIntroHtml/buildConclusionHtml도 함께 수정.
        if (layout === 'underline') {
          html += underlineTitleP(font, '10px 0 4px 0', `${icon} ${esc(t)}`, st.h2.text, 20, st.h2.border, 4);
        } else {
          html += `<p style="${font}margin:10px 0 4px 0;"><span style="color:${st.h2.text};font-size:20px;"><b>${icon} ${esc(t)}</b></span></p>`;
        }
        justInsertedHr = false;
        isFirstLine = false;
        continue;
      }

      // banner는 별도 bannerTitleP를 아래서 만들어 쓰므로 여기서는 그 외
      // 레이아웃(leftbar/newspaper=19px, underline/box=20px)만 계산.
      const titleP = `<p style="${font}margin:0;"><span style="color:${st.h2.text};font-size:${(layout === 'leftbar' || layout === 'newspaper') ? 19 : 20}px;"><b>${icon} ${esc(t)}</b></span></p>`;

      // 2026-07-24 후속 수정(사용자 실사용 지적): H2 제목 바로 뒤에 다음
      // 소제목(###)이 나오기 전까지 이어지는 일반 문단("아래 내용을 통해
      // 자세히 살펴보겠습니다" 같은 짧은 연결 문장)이 박스 밖으로 빠져나가
      // 제목과 분리돼 보이던 문제 — 그 문단들을 미리 읽어서(lookahead)
      // 같은 박스 안에 함께 넣는다. 다음 소제목/목록/구분선 마커를 만나면
      // 멈추고, 소비한 줄만큼 바깥 for 루프의 li를 앞으로 당긴다.
      let mergedExtra = '';
      let lj = li + 1;
      while (lj < lines.length) {
        const nt = lines[lj].trim();
        if (/^#{1,4}\s+/.test(nt) || /^#+$/.test(nt) || /^[▪•\-\*]\s/.test(nt)) break;
        if (nt) {
          const sentences = splitIntoSentences(lines[lj].trimEnd());
          const paraGroups = sentences.length > 1 ? groupSentences(sentences, 2) : [lines[lj].trimEnd()];
          for (const para of paraGroups) {
            mergedExtra += `<p style="${font}line-height:1.7;margin:6px 0 0 0;"><span style="color:rgb(51,51,51);font-size:14px;">${inline(para)}</span></p>`;
          }
        } else {
          // 2026-07-24 후속 수정(사용자 확인): 이 빈 줄은 사용자가 문단
          // 사이 여백을 의도적으로 넣은 것 — 밖에서 처리되는 일반 문단
          // 흐름(아래 "빈 줄" 분기)은 <p><span> </span></p>로 살려두는데,
          // 여기 lookahead 병합 구간만 조용히 건너뛰어(빈 줄 미생성) 같은
          // 글 안에서 빈 줄이 있다 없다 하는 비일관성이 있었음. 동일하게
          // 살려서 모든 서식에서 일관되게 보존한다.
          mergedExtra += '<p><span> </span></p>';
        }
        lj++;
      }
      li = lj - 1;

      if (!isFirstLine && !justInsertedHr) html += `<hr>`;
      if (layout === 'leftbar') {
        html += tableBox(titleP + mergedExtra, `border-left:5px solid ${st.h2.border};`, 'transparent');
      } else if (layout === 'newspaper') {
        html += tableBox(titleP + mergedExtra, `border-top:3px solid ${st.h2.border};border-bottom:1px solid ${st.h2.border};`, 'transparent');
      } else if (layout === 'banner') {
        const bannerTitleP = `<p style="${font}margin:0;text-transform:uppercase;letter-spacing:1px;"><span style="color:${st.h2.text};font-size:18px;"><b>${icon} ${esc(t)}</b></span></p>`;
        html += tableBox(bannerTitleP + mergedExtra, `border:none;`, st.h2.bg);
      } else if (layout === 'underline') {
        // 2026-07-24 후속 수정: border-bottom 방식은 tableBox가 width:100%
        // 라 본문 전체 폭만큼 선이 그어져 다른 레이아웃의 hr 구분선과 잘
        // 구분이 안 된다는 지적(실사용 확인) — 샘플처럼 글자 길이와 무관한
        // 고정폭 짧은 액센트 바(accentBar)로 교체, 더 이상 박스로 감싸지
        // 않고 제목+병합문단 아래에 바로 붙임.
        html += underlineTitleP(font, '0', `${icon} ${esc(t)}`, st.h2.text, 20, st.h2.border, 4) + mergedExtra;
      } else {
        html += tableBox(titleP + mergedExtra, `border-left:5px solid ${st.h2.border};`, st.h2.bg);
      }
      justInsertedHr = false;
      isFirstLine = false;
      continue;
    }

    // 인용구 (❝ 마커, 2026-08-25 신규) — 실제 블로거들이 자주 쓰는 "인용구"
    // 효과를 재현. 네이버 SE3 에디터에는 별도 "인용구" 토글 버튼이 있지만,
    // 그 버튼을 클릭해 컴포넌트를 삽입하는 자동화는 실사용 검증 없이는
    // 위험 부담이 커서(에디터 상태 오염 위험), 이미 h2/h3 박스에서 검증된
    // tableBox 방식(위/아래 얇은 테두리 + 이탤릭체)으로 시각적 인용구 효과를
    // 재현하는 더 안전한 방식을 택함 — 실제 SE3 "인용구" 컴포넌트는 아니지만
    // 발행된 글에서는 동일하게 인용구처럼 보임.
    if (/^❝\s+/.test(tok)) {
      const t = tok.replace(/^❝\s+/, '').replace(/\s*❞\s*$/, '');
      const inner = `<p style="${font}margin:0;font-style:italic;line-height:1.8;text-align:center;"><span style="color:rgb(90,90,90);font-size:15px;">❝ ${inline(t)} ❞</span></p>`;
      html += tableBox(inner, `border-top:1px solid ${st.h2.border};border-bottom:1px solid ${st.h2.border};`, 'transparent');
      justInsertedHr = false;
      isFirstLine = false;
      continue;
    }

    // 불릿 (▪ • - *)
    if (/^[▪•\-\*]\s/.test(tok)) {
      const t = tok.replace(/^[▪•\-\*]\s+/, '');
      html += `<p style="${font}line-height:1.8;margin:0 0 5px 0;"><span style="color:rgb(51,51,51);">▪ ${inline(t)}</span></p>`;
      justInsertedHr = false;
      isFirstLine = false;
      continue;
    }

    // 빈 줄
    if (!tok) {
      html += '<p><span> </span></p>';
      continue;
    }

    // 일반 문단 → 문장 단위로 나눠 2문장씩 짧은 문단으로 렌더링 (가독성 개선)
    const sentences = splitIntoSentences(raw);
    const paraGroups = sentences.length > 1 ? groupSentences(sentences, 2) : [raw];
    for (const para of paraGroups) {
      html += `<p style="${font}line-height:2;margin:0 0 10px 0;"><span style="color:rgb(51,51,51);">${inline(para)}</span></p>`;
    }
    justInsertedHr = false;
    isFirstLine = false;
  }
  return html;
}

function buildIntroHtml(text, fontName, iconCycler, style) {
  const st = style || POST_STYLE_PRESETS[0];
  const font = fontName ? `font-family:'${fontName}',sans-serif;` : '';
  const label = `<p style="${font}margin:0 0 4px 0;"><span style="color:rgb(136,136,136);font-size:13px;">📋 이 글에서 알아볼 내용</span></p>`;
  const inner = label + toNaverHtml(text, fontName, iconCycler, false, st);
  // 2026-07-24: layout별 도입부 감싸개 분기 — 처음엔 leftbar/underline/
  // newspaper를 표 없이 div만으로 감쌌으나, 그 div의 border가 SE3
  // 붙여넣기에서 삭제됨을 실사용 확인(같은 날 후속 수정). box와 동일하게
  // tableBox(bg:'transparent'로 배경 없이 테두리만)로 재작성.
  const layout = st.layout || 'box';
  if (layout === 'leftbar') {
    return tableBox(inner, `border-left:5px solid ${st.h2.border};`, 'transparent');
  }
  if (layout === 'newspaper') {
    return tableBox(inner, `border-top:2px solid ${st.h2.border};border-bottom:2px solid ${st.h2.border};`, 'transparent');
  }
  if (layout === 'underline') {
    // 2026-07-24 후속 수정(사용자 실사용 지적): 예전엔 라벨+제목+전체
    // 문단을 하나의 tableBox로 감싸 border-bottom을 걸었는데, 그러면
    // 선이 "제목 바로 아래"가 아니라 "박스 전체의 맨 밑"(마지막 문단
    // 뒤)에 나타나는 문제가 확인됨. 이제 toNaverHtml 자체가 useBox=false
    // 여도 underline 레이아웃이면 제목 바로 아래에 titleWithAccentBar를
    // 붙이므로(위 !useBox 분기 수정 참고), 여기서는 더 이상 감싸지 않고
    // 그대로 반환.
    return inner;
  }
  return `<div style="margin:0 0 16px 0;">` + tableBox(inner, `border:2px solid ${st.h2.border};`, st.h2.bg) + `</div>`;
}
function buildBodyHtml(text, fontName, iconCycler, style) {
  return toNaverHtml(text, fontName, iconCycler, true, style);
}

// 본문 텍스트를 N번째 대주제(H2, ##) 제목 직전에서 둘로 나눈다.
// H2 개수가 N개 미만이면 null 반환(분할 불가 → 호출측에서 기존 방식으로 폴백)
function splitBodyAtNthH2(text, n) {
  const preprocessed = (text || '')
    .replace(/([^\n#])(#{2,4}\s)/g, '$1\n$2')
    .replace(/([^\n])(▪\s)/g,     '$1\n$2');
  const lines = preprocessed.split(/\r?\n/);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const tok = lines[i].trim();
    if (/^#{1,2}\s+/.test(tok)) {
      count++;
      if (count === n) {
        return {
          before: lines.slice(0, i).join('\n'),
          after:  lines.slice(i).join('\n'),
        };
      }
    }
  }
  return null;
}

// 본문 텍스트를 N번째 중분류(H3, ###) 제목 직전에서 둘로 나눈다.
// splitBodyAtNthH2와 동일한 방식이지만 ### 라인만 센다. H3 개수가 N개
// 미만이면 null 반환(분할 불가 → 호출측에서 폴백). 2026-07-07: 이미지
// 5장 배치를 위해 신규 추가.
function splitBodyAtNthH3(text, n) {
  const preprocessed = (text || '')
    .replace(/([^\n#])(#{2,4}\s)/g, '$1\n$2')
    .replace(/([^\n])(▪\s)/g,     '$1\n$2');
  const lines = preprocessed.split(/\r?\n/);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const tok = lines[i].trim();
    if (/^###\s+/.test(tok)) {
      count++;
      if (count === n) {
        return {
          before: lines.slice(0, i).join('\n'),
          after:  lines.slice(i).join('\n'),
        };
      }
    }
  }
  return null;
}

// 2026-07-07: 헤딩 기반 분할(splitBodyAtNthH2/H3)이 실패했을 때를 위한
// 안전망. AI가 "대분류 정확히 2개" 같은 구조 규칙을 못 지키면 기존에는
// 남은 텍스트를 전부 마지막 조각(part4)에 몰아넣었는데, 그 결과 이미지
// 2~4번이 삽입될 자리가 사라져 발행/미리보기 화면에서 사진 여러 장이
// 중간 글 없이 한꺼번에 붙어 나오는 문제가 있었다(사용자 스크린샷으로
// 확인, 2026-07-07). 이를 막기 위해, 헤딩 분할이 안 될 때는 텍스트를
// 문단(빈 줄) 단위로 우선 나누고, 문단이 부족하면 문장 단위로 나눠
// 글자수 기준 N등분한다 — 어떤 경우든 이미지가 본문 전체에 고르게
// 퍼지도록 보장하기 위함(정확히 헤딩 경계에 맞진 않을 수 있음).
function splitTextIntoNParts(text, n) {
  const t = (text || '').trim();
  if (!t || n <= 1) return [t];

  // 유닛(문단/문장) 개수 기준으로 n개 그룹에 균등 분배 — 글자수 누적 기준으로
  // 하면 마지막 유닛에서 목표치를 이미 넘겨 뒷 조각이 빈 문자열로 남는
  // 경우가 있어(예: 8문장/target 4등분 시 마지막 조각이 공백), 유닛 개수
  // 기준 분배로 항상 각 조각에 최소 1개 유닛이 배정되도록 보장한다.
  const distribute = (units, joiner) => {
    const total = units.length;
    const buckets = Array.from({ length: n }, () => []);
    const perBucket = total / n;
    for (let i = 0; i < total; i++) {
      let idx = Math.floor(i / perBucket);
      if (idx >= n) idx = n - 1;
      buckets[idx].push(units[i]);
    }
    return buckets.map(arr => arr.join(joiner));
  };

  // 1순위: 문단(빈 줄) 단위 분할 — 문단 수가 n개 이상이어야 의미 있게 나뉨
  const paras = t.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  if (paras.length >= n) return distribute(paras, '\n\n');

  // 2순위: 문장 단위 분할(문단이 부족한 긴 텍스트 대비)
  const sentences = t.split(/(?<=[.!?다요]\s)/).map(s => s.trim()).filter(Boolean);
  if (sentences.length >= n) return distribute(sentences, ' ');

  // 3순위: 그마저 부족하면(아주 짧은 본문) 문단/문장 단위 그대로 사용
  const units = paras.length ? paras : (sentences.length ? sentences : [t]);
  return distribute(units, paras.length ? '\n\n' : ' ');
}

// 본문을 이미지 5장 삽입 지점 기준 4조각으로 나눈다 (2026-07-07, 이미지
// 3장→5장 확대). 구조 규칙(대분류 정확히 2개 × 중분류 각 2개, 대분류당
// 소분류 1개 — [[body-structure-fixed-counts]])을 전제로:
//   part1 = 대분류1 제목+도입문장 + 중분류1 (2번째 중분류 시작 전까지)
//   part2 = 중분류2(대분류1) 전체 (3번째 중분류 시작 전까지 — 대분류2
//           제목+도입문장이 꼬리에 붙을 수 있음)
//   part3 = 중분류1(대분류2) 전체 (4번째 중분류 시작 전까지)
//   part4 = 중분류2(대분류2) 전체 (본문 끝까지)
// 삽입 순서: 이미지1(도입부 뒤, 이 함수 밖에서 처리) → part1 → 이미지2 →
// part2 → 이미지3 → part3 → 이미지4 → part4 → 이미지5 → 마무리
//
// 2026-07-22 재작성: 기존 방식은 대분류1만 3조각(짧은 도입문장/중분류1/
// 중분류2)으로 잘게 나누고 대분류2는 통째로 마지막 조각(part4)에 몰아
// 넣었음. part1이 "최소 1문장"짜리 짧은 도입문장뿐이라 이미지1과 이미지2
// 사이 간격이 거의 없어 붙어버리고, 결국 이미지1~3이 글 앞쪽(대분류1
// 구간)에 몰리고 대분류2 구간(본문 절반)에는 이미지가 1장만 걸리는
// 문제가 있었음(사용자 스크린샷으로 확인). 대분류 경계를 무시하고 본문
// 전체에서 중분류(###) 4개(항상 대분류1×2 + 대분류2×2) 지점을 기준으로
// 균등 4등분하도록 변경 — 각 조각이 대략 "중분류 1개 분량"으로 고르게
// 나뉘어 이미지 5장이 글 전체에 균일하게 퍼진다.
// AI가 구조를 정확히 안 지켜 H3 개수가 4개 미만이면, 기존과 동일하게
// H2 기준 폴백 → 그마저 안 되면 splitTextIntoNParts 글자수 기준 대체
// 분할로 이어지는 안전망을 그대로 유지한다.
function splitBodyForImages(body) {
  const preprocessed = (body || '')
    .replace(/([^\n#])(#{2,4}\s)/g, '$1\n$2')
    .replace(/([^\n])(▪\s)/g,     '$1\n$2');
  const lines = preprocessed.split(/\r?\n/);
  const h3Idx = [];
  lines.forEach((line, i) => { if (/^###\s+/.test(line.trim())) h3Idx.push(i); });

  if (h3Idx.length >= 4) {
    const chunk = (from, to) => lines.slice(from, to).join('\n');
    return {
      part1: chunk(0, h3Idx[1]),
      part2: chunk(h3Idx[1], h3Idx[2]),
      part3: chunk(h3Idx[2], h3Idx[3]),
      part4: chunk(h3Idx[3], lines.length),
    };
  }

  // H3가 4개 미만 — 기존 대분류(H2) 기준 폴백 방식 유지
  const h2 = splitBodyAtNthH2(body, 2);
  if (!h2) {
    const [p1, p2, p3, p4] = splitTextIntoNParts(body, 4);
    return { part1: p1 || null, part2: p2 || null, part3: p3 || null, part4: p4 || body };
  }
  const sec1 = h2.before; // 대분류1 전체
  const sec2 = h2.after;  // 대분류2 전체

  const h3a = splitBodyAtNthH3(sec1, 1);
  if (!h3a) {
    const [p1, p2] = splitTextIntoNParts(sec1, 2);
    return { part1: p1 || sec1, part2: p2 || null, part3: null, part4: sec2 };
  }
  const part1 = h3a.before;
  const rest1 = h3a.after; // 중분류1부터 대분류1 끝까지

  const h3b = splitBodyAtNthH3(rest1, 2);
  if (!h3b) {
    const [p2, p3] = splitTextIntoNParts(rest1, 2);
    return { part1, part2: p2 || rest1, part3: p3 || null, part4: sec2 };
  }

  return { part1, part2: h3b.before, part3: h3b.after, part4: sec2 };
}

function buildConclusionHtml(text, fontName, iconCycler, style) {
  const st = style || POST_STYLE_PRESETS[0];
  const font = fontName ? `font-family:'${fontName}',sans-serif;` : '';
  const label = `<p style="${font}margin:0 0 4px 0;"><span style="color:rgb(136,136,136);font-size:13px;">✏️ 마무리</span></p>`;
  const inner = label + toNaverHtml(text, fontName, iconCycler, false, st);
  // 2026-07-24: buildIntroHtml과 동일한 layout 분기 원칙 적용 — leftbar/
  // underline/newspaper도 순수 div의 border가 SE3에서 삭제됨을 확인해
  // tableBox(bg:'transparent') 방식으로 재작성(같은 날 후속 수정).
  const layout = st.layout || 'box';
  if (layout === 'leftbar') {
    return tableBox(inner, `border-left:4px solid ${st.h2.border};`, 'transparent');
  }
  if (layout === 'newspaper') {
    return tableBox(inner, `border-top:1.5px solid ${st.h2.border};border-bottom:1.5px solid ${st.h2.border};`, 'transparent');
  }
  if (layout === 'underline') {
    // buildIntroHtml과 동일한 원리(2026-07-24 후속 수정) — 바깥 wrapper
    // border-bottom 대신 toNaverHtml 내부의 titleWithAccentBar가 제목
    // 바로 아래에 선을 붙이므로 더 이상 감싸지 않음.
    return inner;
  }
  return `<div style="margin:8px 0 0 0;">` + tableBox(inner, `border:1.5px solid ${st.h2.border};`, st.h2.bg) + `</div>`;
}

// ── 관련 사이트 URL 실존 여부 검증 (2026-07-23 신규) ──────────────
// AI가 그럴듯하지만 실제로는 존재하지 않는 주소를 만들어내는 경우가
// 실사용 테스트로 확인됨(예: 404/차단 페이지로 연결). 게시 직전에 각
// 주소가 실제로 열리는지 확인해, 안 열리는 주소는 목록에서 제외한다.
// 2026-07-29 수정(실사용 테스트로 발견 — 같은 URL이 어떤 발행에서는
// 통과, 어떤 발행에서는 실패): 정부기관(.go.kr) 등 응답이 느린 사이트가
// 5초 타임아웃 안에 응답하지 못해 일시적으로 실패 처리되는 경우가
// 있었음(수동으로 브라우저에서 접속하면 정상). HEAD→GET 전환은 "다른
// 방식 시도"일 뿐 동일 요청의 재시도가 아니었으므로, 순간적인 지연/
// 일시적 차단에 대한 방어가 없었음. 최종 실패 시 짧은 대기 후 한 번 더
// 전체 시도(HEAD→GET)를 재시도하도록 추가.
async function checkUrlReachable(url) {
  const tryFetch = async (method) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(url, {
        method,
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  };
  const attemptOnce = async () => {
    try {
      const okHead = await tryFetch('HEAD');
      if (okHead) return true;
      // 일부 사이트는 HEAD 요청 자체를 막아두므로(403/405 등) GET으로 재확인
      return await tryFetch('GET');
    } catch (e) {
      return false;
    }
  };
  if (await attemptOnce()) return true;
  // 순간적인 지연/일시적 차단 대비 — 1.5초 대기 후 한 번 더 시도
  await new Promise((r) => setTimeout(r, 1500));
  return await attemptOnce();
}

// 2026-07-29 신규: URL을 대표 메인 홈페이지 주소(프로토콜+호스트,
// 하위 경로 제거)로 정규화. AI 프롬프트에서 메인 주소만 생성하도록
// 이미 지시했지만, 혹시 세부 경로가 섞여 나올 경우를 대비한 안전장치.
// 파싱 자체가 불가능한 값이면 원본 문자열을 그대로 반환(형식 보정 단계에서 최종 실패 처리됨).
function toMainDomainUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/`;
  } catch (e) {
    return url;
  }
}

// links 배열 중 실제로 열리는 주소만 남겨서 반환(형식 보정: 프로토콜
// 없으면 https:// 자동 추가, 세부 경로가 있으면 메인 도메인으로 축약)
// 2026-08-09 수정: link.manual === true(사용자가 "관련 사이트" 카드에서
// 직접 추가/URL을 수정한 링크)는 메인 도메인 축약뿐 아니라 접속 가능
// 여부 확인(checkUrlReachable)까지 건너뛰고 원본 URL을 그대로 유지한다.
// 이유 1) 링크프라이스/쿠팡파트너스 등 제휴 숏링크·딥링크는 click.php?
// m=...&a=... 같은 경로/쿼리 자체가 트래킹 정보라서, 도메인만 남기고
// 잘라버리면 실적이 전혀 집계되지 않는 문제가 있었음.
// 이유 2) 사용자가 브라우저로 직접 열어 정상 접속을 확인한 링크인데도,
// click.php류 제휴 추적 링크는 봇 차단 목적으로 Referer/쿠키/UA를
// 까다롭게 검사해 서버발 fetch 요청엔 403 등으로 응답하는 경우가 있어
// checkUrlReachable이 오탐(false negative)으로 제외해버리는 문제가
// 실사용 테스트로 확인됨(2026-08-09). 사용자가 직접 넣은 링크는 이미
// 본인이 유효성을 확인한 것이므로 이 검증 자체가 불필요함.
// (AI가 자동 생성한 링크는 여전히 축약+접속확인 모두 적용 — 세부 경로
// 환각/존재하지 않는 주소 방지 목적 그대로 유지).
async function filterReachableLinks(links) {
  if (!Array.isArray(links) || links.length === 0) return [];
  const checked = await Promise.all(links.map(async (link) => {
    const rawUrl = String(link?.url || '').trim();
    if (!rawUrl) return null;
    const withProtocol = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    if (link?.manual) return { ...link, url: withProtocol };
    const safeUrl = toMainDomainUrl(withProtocol);
    const ok = await checkUrlReachable(safeUrl);
    if (!ok) {
      writeLog('WARN', 'LINKS', '관련 사이트 접속 불가 — 게시 목록에서 제외', safeUrl);
      return null;
    }
    return { ...link, url: safeUrl };
  }));
  return checked.filter(Boolean);
}

// ── 관련 사이트 링크 섹션 HTML ───────────────────────────────
// 2026-07-23 수정: 지금까지는 URL을 클릭 안 되는 색깔 텍스트로만 보여주고
// 있어 실사용 테스트에서 "링크가 하나도 안 눌린다"는 문제가 확인됨 —
// 실제 <a href> 하이퍼링크로 감싸 클릭 시 해당 페이지로 이동하도록 수정.
// (SE3가 붙여넣기 시 <a> 태그의 href를 제거하는지는 아직 실사용 미검증 —
// 다음 발행 테스트에서 우선 확인할 것.)
function buildLinksHtml(links, fontName) {
  if (!Array.isArray(links) || links.length === 0) return '';
  const font = fontName ? `font-family:'${fontName}',sans-serif;` : '';
  let inner = `<p style="${font}margin:0 0 4px 0;"><span style="color:rgb(136,136,136);font-size:13px;"><b>🔗 관련 사이트</b></span></p>`;
  for (const link of links) {
    const name = String(link.name || '').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    const rawUrl = String(link.url || '').trim();
    if (!rawUrl) continue;
    const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const hrefEscaped = safeUrl.replace(/"/g, '&quot;');
    const urlDisplay = rawUrl.replace(/</g,'&lt;').replace(/>/g,'&gt;');
    inner += `<p style="${font}margin:0;">`
      + `<span style="color:rgb(51,51,51);">${name} : </span>`
      + `<a href="${hrefEscaped}" target="_blank" rel="noopener noreferrer" style="color:rgb(3,199,90);text-decoration:underline;">${urlDisplay}</a>`
      + `</p>`;
  }
  return `<div style="margin:20px 0 8px 0;">` + tableBox(inner, 'border:1.5px solid rgb(208,240,216);', 'rgb(249,255,251)') + `</div>`;
}

// ── 제휴 광고(쿠팡파트너스/알리익스프레스) — 2026-07-23 신규 ──────────
// 사용자와 협의된 안전장치 3중: (1) 글 톤이 "리뷰형"일 때만 동작 —
// 무분별한 삽입을 막기 위한 핵심 게이트. (2) 환경설정에서 API 키를
// 직접 등록해야만 동작(등록 안 하면 완전히 비활성). (3) 삽입 위치를
// 없음/도입부 아래/본문 아래/모두 중 선택(기본값 "본문 아래" — 독자가
// 본문을 다 읽어 관심이 가장 높아진 시점에 배치하는 것이 전환에도
// 유리하고, 두 곳 모두보다 광고 밀도가 낮아 저품질 리스크도 낮다는
// 판단, 사용자 확인 완료). iframe 위젯은 쓰지 않음 — 네이버 SE3가
// iframe/중첩표 등 구조를 붙여넣기 시 제거하는 전례가 있어([[naver-se3-publish-fixes]]),
// 실제 상품 1개를 API로 검색해 이미지(insertImgSection과 동일한 clipboard
// 붙여넣기 방식)+텍스트 박스(pasteHtml)로 삽입한다 — 기존에 이미 검증된
// 방식만 재사용해 리스크를 최소화.

// 쿠팡파트너스 Open API HMAC 서명 생성 (공식 문서 방식: signed-date+method+
// path+query를 secretKey로 HMAC-SHA256, 헤더는 "CEA algorithm=..." 형식)
function coupangHmacAuth(method, pathWithQuery, secretKey, accessKey) {
  const [path, query = ''] = pathWithQuery.split('?');
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const signedDate = `${pad(now.getUTCFullYear() % 100)}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const message = signedDate + method + path + query;
  const signature = crypto.createHmac('sha256', secretKey).update(message).digest('hex');
  return `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${signedDate}, signature=${signature}`;
}

// 쿠팡파트너스 상품검색 API — 키워드로 상위 1개 상품 반환(null이면 결과 없음/실패)
// 2026-08-19 신규: subId(쿠팡이 실적 리포트에서 채널 구분에 쓰는 서브 아이디)
// 파라미터 추가 — 사용자가 쿠팡 파트너스 계정(=API 키)은 하나인데 네이버
// 블로그 계정 여러 개(skysmoga/skysmogs66)를 번갈아 발행해, 실적 리포트에서
// 어느 네이버 계정에서 발생한 클릭인지 구분하고 싶다고 요청. 값이 없어도
// 기존처럼 정상 동작(하위 호환).
async function searchCoupangProduct(keyword, accessKey, secretKey, subId) {
  const path = '/v2/providers/affiliate_open_api/apis/openapi/products/search';
  let query = `keyword=${encodeURIComponent(keyword)}&limit=5`;
  if (subId) query += `&subId=${encodeURIComponent(subId)}`;
  const auth = coupangHmacAuth('GET', `${path}?${query}`, secretKey, accessKey);
  const res = await fetch(`https://api-gateway.coupang.com${path}?${query}`, {
    headers: { Authorization: auth, 'Content-Type': 'application/json;charset=UTF-8' },
  });
  if (!res.ok) throw new Error(`쿠팡파트너스 API 응답 오류 (${res.status})`);
  const json = await res.json();
  const list = json?.data?.productData || json?.rData?.productData || [];
  if (!list.length) return null;
  const p = list[0];
  return { name: p.productName, price: p.productPrice, image: p.productImage, url: p.productUrl };
}

// 알리익스프레스 Open Platform(TOP) 표준 서명: 파라미터를 key 기준 정렬 후
// "secret+정렬된key값나열+secret"을 MD5(대문자 hex)
// 2026-07-23: 실사용 미검증 — AliExpress Open Platform 문서/게이트웨이가
// 자주 개정되므로, 최초 실제 테스트에서 오류가 나면 이 함수(엔드포인트/
// 파라미터명)부터 재확인할 것.
function aliexpressSign(params, appSecret) {
  const sortedKeys = Object.keys(params).sort();
  const concat = sortedKeys.reduce((acc, k) => acc + k + params[k], '');
  const raw = appSecret + concat + appSecret;
  return crypto.createHash('md5').update(raw, 'utf8').digest('hex').toUpperCase();
}

// 알리익스프레스 어필리에이트 상품검색 API — 키워드로 상위 1개 상품 반환
// 2026-07-24 후속 수정(사용자 실사용 확인): trackingId 파라미터 추가 —
// 이 값 없이는 광고가 조용히 삽입 안 되는 문제가 실사용으로 확인됨(로그에
// 아무 흔적도 안 남았음 — 아래 error_response 감지 추가와 세트로 수정).
async function searchAliexpressProduct(keyword, appKey, appSecret, trackingId) {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  // TOP 표준은 상하이(UTC+8) 기준 'yyyy-MM-dd HH:mm:ss' 타임스탬프 필요
  const shanghai = new Date(now.getTime() + 8 * 3600 * 1000);
  const timestamp = `${shanghai.getUTCFullYear()}-${pad(shanghai.getUTCMonth() + 1)}-${pad(shanghai.getUTCDate())} ${pad(shanghai.getUTCHours())}:${pad(shanghai.getUTCMinutes())}:${pad(shanghai.getUTCSeconds())}`;
  const params = {
    method: 'aliexpress.affiliate.product.query',
    app_key: appKey,
    sign_method: 'md5',
    timestamp,
    format: 'json',
    v: '2.0',
    keywords: keyword,
    page_size: '5',
    target_currency: 'KRW',
    target_language: 'KO',
  };
  // tracking_id는 알리익스프레스 어필리에이트 정책상 프로모션 링크 생성에
  // 필요한 값 — 등록돼 있으면 서명 대상 파라미터에 포함시킨다(서명은 반드시
  // 최종 파라미터 집합 기준으로 계산해야 하므로 sign 계산 전에 추가).
  if (trackingId) params.tracking_id = trackingId;
  const sign = aliexpressSign(params, appSecret);
  const body = new URLSearchParams({ ...params, sign }).toString();
  const res = await fetch('https://api-sg.aliexpress.com/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body,
  });
  if (!res.ok) throw new Error(`알리익스프레스 API 응답 오류 (${res.status})`);
  const json = await res.json();
  // 2026-07-24 신규: TOP API는 파라미터/서명/tracking_id 누락 등의 오류가
  // 있어도 HTTP 200을 주고 본문에 error_response를 담아 돌려주는 경우가
  // 있어(res.ok만으로는 못 잡음) — 실사용에서 "로그에 아무 흔적도 없이
  // 광고가 안 뜨는" 현상의 원인으로 추정됨. 여기서 명시적으로 감지해
  // 예외로 던져, 호출부(resolveAffiliateAd)의 catch에서 반드시 로그에
  // 남도록 한다.
  if (json?.error_response) {
    const er = json.error_response;
    throw new Error(`알리익스프레스 API 오류: ${er.msg || er.sub_msg || er.code || JSON.stringify(er)}`);
  }
  const result = json?.aliexpress_affiliate_product_query_response?.resp_result?.result;
  const list = result?.products?.product || [];
  if (!list.length) return null;
  const p = list[0];
  return {
    name: p.product_title,
    price: p.target_sale_price || p.sale_price,
    image: p.product_main_image_url,
    url: p.promotion_link || p.product_detail_url,
  };
}

// 톤/설정/키 등록 여부를 검사해 조건이 맞을 때만 실제 상품을 검색해 반환.
// 실패해도 예외를 던지지 않고 null 반환 — 광고는 부가 기능이므로, 검색
// 실패가 발행 전체를 막아서는 안 됨(로그만 남기고 조용히 스킵).
// 2026-08-19 신규: subId — 발행 중인 네이버 계정의 naver_id를 넘겨받아
// 쿠팡 검색 요청에 실어 보냄(채널 구분용). 알리익스프레스는 이미 별도
// trackingId 설정이 있어 이 값을 쓰지 않음.
async function resolveAffiliateAd(keyword, tone, subId) {
  try {
    if (tone !== 'review') return null;
    const s = getStore().get('settings', {});
    const position = s.affiliateAdPosition || 'body';
    if (position === 'none' || !keyword) return null;
    const platform = s.affiliatePlatform || 'coupang';
    let product = null;
    if (platform === 'coupang') {
      if (!s.coupangAccessKey || !s.coupangSecretKey) return null;
      product = await searchCoupangProduct(keyword, s.coupangAccessKey, s.coupangSecretKey, subId);
    } else {
      if (!s.aliAppKey || !s.aliAppSecret) return null;
      // 2026-07-24 1차 수정(사용자 실사용 지적 — "주제와 안 맞는 상품이
      // 나온다"): 알리익스프레스는 해외 카탈로그라 한글 키워드를 그대로
      // 넘기면 쿠팡(국내 카탈로그)만큼 정확한 매칭이 안 될 가능성이 높다고
      // 보고 translateKeywordToEnglish()(Unsplash 스톡사진 검색용 번역
      // 함수)를 재사용했음.
      // 2026-07-29 2차 수정(사용자 실사용 재확인 — "lost passport로 번역은
      // 됐는데 검색결과가 0건, 홈페이지에서 직접 검색하면 상품이 나온다"):
      // 원인은 한글→영어 번역 자체가 아니라, 그 번역이 "상황을 묘사하는
      // 문구"(예: lost passport)로 나온다는 것. 알리익스프레스 제휴 API는
      // 문자 그대로 상품명이 일치해야 검색되는데, 실제 상품명엔 그런
      // 문구가 없음(예: 실제 상품명은 "passport holder"). Unsplash용
      // translateKeywordToEnglish() 대신 상품 검색 전용
      // translateKeywordForProductSearch()로 교체 — "구매 가능한 상품
      // 키워드"를 뽑도록 프롬프트를 별도로 구성함(해당 함수 주석 참고).
      // 번역 실패 시엔 원래 한글 키워드로 폴백(완전히 검색을 막지는 않음).
      const translatedKeyword = await translateKeywordForProductSearch(keyword);
      product = await searchAliexpressProduct(translatedKeyword || keyword, s.aliAppKey, s.aliAppSecret, s.aliTrackingId || '');
    }
    // 2026-07-24 후속 수정(사용자 실사용 확인): 이전엔 product가 null이면
    // (API 자체는 예외 없이 "결과 없음"으로 응답한 경우) 아무 로그도 안
    // 남기고 조용히 광고를 건너뛰어, 실제로 왜 안 나오는지 로그로 전혀
    // 진단할 수 없는 문제가 있었음("로그 어디에도 AD 관련 로그가 없다"는
    // 실사용 확인으로 발견). 예외가 아닌 "결과 없음" 경로도 최소 WARN
    // 로그를 남기도록 추가.
    if (!product) {
      writeLog('WARN', 'AD', '제휴 광고 상품 검색 결과 없음 — 광고 없이 계속 진행', `platform=${platform}, keyword=${keyword}`);
      return null;
    }
    return { product, platform, position };
  } catch (e) {
    writeLog('WARN', 'AD', '제휴 광고 상품 검색 실패 — 광고 없이 계속 진행', e.message);
    return null;
  }
}

// 검색된 상품을 텍스트 박스 HTML로(상품 이미지는 별도로 insertImgSection을
// 통해 삽입 — buildLinksHtml과 동일하게 이 박스 자체엔 <img>를 넣지 않음).
// 쿠팡파트너스/알리익스프레스 각각의 법정 고지문구를 박스 하단에 항상 포함.
function buildAffiliateAdHtml(product, platform, fontName) {
  if (!product) return '';
  const font = fontName ? `font-family:'${fontName}',sans-serif;` : '';
  const label = platform === 'aliexpress' ? '알리익스프레스' : '쿠팡';
  const disclosure = platform === 'aliexpress'
    ? '이 포스팅은 알리익스프레스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받을 수 있습니다.'
    : '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.';
  const name = String(product.name || '').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const priceNum = Number(product.price);
  const price = priceNum ? `${priceNum.toLocaleString('ko-KR')}원` : '';
  // 2026-07-23(5차 수정 — 이미지버튼+SE3링크 방식 전면 폐기, 원래
  // 방식으로 복귀): 이미지 버튼+SE3 "링크" 기능 조합은 (1) "링크" 기능이
  // 실제로는 href 부착이 아니라 별도의 og 미리보기 카드를 만드는
  // 기능이라 원치 않는 카드가 추가로 생기고 (2) 그 카드 자체도 실사용
  // 발행 후 "사용권한이 없습니다" 오류로 클릭이 안 되는 것으로
  // 확인됨(네이버가 만드는 카드라 저희가 rel 속성을 손댈 수 없음).
  // 반면 이 박스 안에 직접 넣는 <a href rel="noopener"> 링크는 예전에
  // 실제 발행 후 클릭 이동이 정상 작동한 전례가 있어 다시 이 방식으로
  // 복귀. 단, 링크가 "혼자만 있는 문단"이면 SE3가 이것도 자동으로 og
  // 카드를 만들어버리는 것을 확인해(2026-07-23), 이 박스(표) 안의 다른
  // 텍스트와 같은 칸에 나란히 넣어 그 자동카드 생성을 피한다. 스타일은
  // <a> 자체가 아니라 감싸는 <p>(글자크기)·<span>(색상)·<b>(굵게)에
  // 걸어 <a> 고유 스타일이 지워져도 최대한 보이는 모양이 유지되게 함.
  const safeUrl = String(product.url || '').replace(/"/g, '&quot;');
  let inner = `<p style="${font}margin:0 0 4px 0;"><span style="color:rgb(136,136,136);font-size:13px;"><b>🛒 ${label} 추천 상품</b></span></p>`;
  inner += `<p style="${font}margin:0 0 2px 0;"><span style="color:rgb(51,51,51);"><b>${name}</b></span></p>`;
  if (price) inner += `<p style="${font}margin:0 0 6px 0;"><span style="color:rgb(224,58,58);">${price}</span></p>`;
  if (safeUrl) {
    inner += `<p style="${font}margin:8px 0 6px 0;font-size:17px;"><a href="${safeUrl}" target="_blank" rel="noopener"><span style="color:rgb(224,58,58);"><b>▶ 추천 상품 보기</b></span></a></p>`;
  }
  inner += `<p style="${font}margin:8px 0 0 0;"><span style="color:rgb(153,153,153);font-size:11px;">${disclosure}</span></p>`;
  return `<div style="margin:20px 0 8px 0;">` + tableBox(inner, 'border:1.5px solid rgb(255,214,214);', 'rgb(255,250,250)') + `</div>`;
}

// ── 썸네일 생성 (offscreen BrowserWindow → PNG 파일) ──────────
// (2026-07-02) "포토 프레임형"으로 전면 개편: Unsplash 실사 배경(주제 검색) +
// 이중 테두리 + 코너 액센트 + 외곽선(스트로크) 큰 제목 글자. 환경설정 →
// 글 설정 → "썸네일 스타일"에서 특정 색상을 고르면 테두리·뱃지·제목
// 글자색이 그 색으로 고정되고, "랜덤"(styleIdx=-1)이면 THUMB_ACCENTS
// 팔레트에서 매 발행마다 무작위 선택된다. Unsplash 키가 없거나 검색/
// 다운로드 실패 시 그라데이션 배경으로 자동 폴백(이때도 같은 색상 규칙 적용).
const THUMB_STYLES = [
  { bg:'linear-gradient(135deg,#0f5c2e,#03c75a)', accent:'#4ade80' }, // 0 초록
  { bg:'linear-gradient(135deg,#0d1b4b,#2563eb)', accent:'#93c5fd' }, // 1 블루
  { bg:'linear-gradient(135deg,#7c2d00,#f97316)', accent:'#fed7aa' }, // 2 오렌지
  { bg:'linear-gradient(135deg,#1e0a3c,#7c3aed)', accent:'#c4b5fd' }, // 3 퍼플
  { bg:'linear-gradient(135deg,#0f172a,#0f4c3a)', accent:'#6ee7b7' }, // 4 민트
  { bg:'linear-gradient(135deg,#4a0f2a,#e11d48)', accent:'#fda4af' }, // 5 레드
];

// 테두리·코너 액센트·제목 글자색 랜덤 팔레트
const THUMB_ACCENTS = [
  '#5EDECE', // 틸
  '#FF8A78', // 코랄
  '#E6BE6E', // 골드
  '#F0F0F0', // 화이트
  '#8FD694', // 라임그린
  '#8FB8FF', // 라이트블루
  '#FFD166', // 옐로우
  '#D291FF', // 라벤더
];

// ── 썸네일 디자인 22종 (2026-07-13 신규) ──────────────────────
// 환경설정 → 글 설정 → 썸네일 자동 생성 → "썸네일 디자인 선택" 드롭다운에서
// 고를 수 있는 고정 프레임 디자인 22개. 기존 "포토 프레임형"(Unsplash 배경 +
// 이중 테두리)은 designId==='default'일 때 100% 그대로 유지되며, 이 22개는
// 전부 사진 배경 없이 자체 색상/그라데이션 배경 + 장식 테두리로만 구성된다.
// group: 환경설정 드롭다운 <optgroup> 라벨. kind: renderThumbDesignChrome()의
// 렌더러 분기 키. logos: 'N' 로고 마크를 표시할 모서리('tl'/'tr'/'bl'/'br') 목록.
const THUMB_DESIGNS = [
  // ── 블랙 골드 럭셔리 (A1~A4) ──
  { id:'lux-scroll', label:'블랙 골드 스크롤', group:'블랙 골드 럭셔리', kind:'ornate-corner',
    bg:'#141414', accent:'#d4af37', logos:[] },
  { id:'lux-line', label:'블랙 화이트 라인', group:'블랙 골드 럭셔리', kind:'thin-line-round',
    bg:'#141414', accent:'#f2f2f2', logoAccent:'#d4af37', logos:['tr','bl'] },
  { id:'lux-bars-panel', label:'블랙 골드 바+패널', group:'블랙 골드 럭셔리', kind:'bars-panel',
    bg:'#141414', accent:'#d4af37', logos:['tl','tr','bl','br'], footerBottom:46 },
  { id:'lux-zigzag', label:'블랙 골드 지그재그', group:'블랙 골드 럭셔리', kind:'zigzag',
    bg:'#141414', accent:'#d4af37', logos:['tl','br'], footerBottom:46 },

  // ── 파스텔 일러스트 (B1~B9) — 2026-07-13 재해석: 사진 배경 위 코너/테두리 장식으로 축소 ──
  { id:'pastel-memphis', label:'멤피스 도형', group:'파스텔 일러스트', kind:'memphis',
    bg:'#f6c9d6', accent:'#f3d250', accents:{ mint:'#7fd1bd', yellow:'#f3d250', cloud:'#ffffff' }, logos:[] },
  { id:'pastel-sunburst', label:'선버스트 하늘', group:'파스텔 일러스트', kind:'sunburst',
    bg:'#8fd3f4', accent:'#ffb347', flowerColor:'#ff8ba0', logos:[] },
  { id:'pastel-fabric', label:'테라코타 텍스처', group:'파스텔 일러스트', kind:'texture-fabric',
    bg:'#b5502e', accent:'#e8c9a0', logos:[], footerBottom:46 },
  { id:'pastel-mint-frame', label:'민트 화이트 프레임', group:'파스텔 일러스트', kind:'frame-square',
    bg:'#8fd9c4', accent:'#ffffff', borderWidth:2, double:false, cutCorners:false, logos:['tl','bl'] },
  { id:'pastel-doodle', label:'옐로우 별 도들', group:'파스텔 일러스트', kind:'doodle-stars',
    bg:'#eddc3f', accent:'#fffbe0', logos:[] },
  { id:'pastel-papercut', label:'올리브 페이퍼컷', group:'파스텔 일러스트', kind:'paper-cut-wave',
    bg:'#5f6b3f', accent:'#e8dcb8', layerColors:['#8a7b4f','#c9b98a','#e8dcb8'], logos:[] },
  { id:'pastel-ivory-frame', label:'아이보리 로즈골드 프레임', group:'파스텔 일러스트', kind:'frame-square',
    bg:'linear-gradient(135deg,#f5f0e4,#ece2cc)', accent:'#c9a876', borderWidth:1, double:false, cutCorners:false, logos:[] },
  { id:'pastel-sunset-scallop', label:'선셋 스캘럽 프레임', group:'파스텔 일러스트', kind:'scallop-frame',
    bg:'linear-gradient(160deg,#ff8c42,#ff5f6d)', accent:'#ffffff', logos:[] },
  { id:'pastel-lavender-dots', label:'라벤더 스캘럽 도트', group:'파스텔 일러스트', kind:'scalloped-edge-dots',
    bg:'#c9b8e8', accent:'#ffffff', dotColor:'#ffffff', dotColor2:'#c9b8e8', logos:[] },

  // ── 컬러 + 골드 (C1~C9) ──
  { id:'color-navy-frame', label:'네이비 골드 더블프레임', group:'컬러 + 골드', kind:'frame-square',
    bg:'#0d2b4e', accent:'#d4af37', borderWidth:2, double:true, cutCorners:false, logos:['tl','br'] },
  { id:'color-charcoal-frame', label:'차콜 골드 컷코너', group:'컬러 + 골드', kind:'frame-square',
    bg:'#2b2b2b', accent:'#d4af37', borderWidth:2, double:true, cutCorners:true, logos:['tl','br'] },
  { id:'color-green-bars', label:'그린 골드 바', group:'컬러 + 골드', kind:'bars-only',
    bg:'#0b3d24', accent:'#d4af37', logos:[], footerBottom:44 },
  { id:'color-gold-frame', label:'골드 그라데이션 프레임', group:'컬러 + 골드', kind:'frame-square',
    bg:'linear-gradient(135deg,#d9b876,#b8935a)', accent:'#f0dca0', borderWidth:1, double:false, cutCorners:false, logos:[] },
  { id:'color-white-frame', label:'화이트 골드 프레임', group:'컬러 + 골드', kind:'frame-square',
    bg:'#ffffff', accent:'#d4af37', borderWidth:2, double:false, cutCorners:false, logos:['tr'] },
  { id:'color-gray-papercut', label:'그레이 골드 페이퍼컷', group:'컬러 + 골드', kind:'paper-cut-wave',
    bg:'#c9c9c9', accent:'#e9d38f', layerColors:['#a8863f','#d4af37','#e9d38f'], logos:[] },
  { id:'color-terracotta-diamond', label:'테라코타 골드 다이아프레임', group:'컬러 + 골드', kind:'frame-square',
    bg:'#a8471f', accent:'#d4af37', borderWidth:2, double:true, cutCorners:true, logos:['bl'] },
  { id:'color-mint-frame', label:'민트 골드 프레임', group:'컬러 + 골드', kind:'frame-square',
    bg:'#a8d5c5', accent:'#d4af37', borderWidth:2, double:false, cutCorners:false, logos:['bl'] },
  { id:'color-purple-dots', label:'퍼플 골드 도트클러스터', group:'컬러 + 골드', kind:'dot-cluster',
    bg:'#4a3060', accent:'#d4af37', dotColor:'#d4af37', logos:['tr'] },

  // ── 모던 컨셉 (D1~D2, 2026-08-19 신규) ──
  // 기존 22종의 그룹/모티프와 겹치지 않는 새 방향 2종. 사용자가 시각적
  // 샘플(HTML 미리보기)을 보고 직접 선택한 것 — 1번 "네온 그리드"와
  // 7번 "다크 그린 보태니컬".
  { id:'modern-neon', label:'네온 그리드', group:'모던 컨셉', kind:'neon-grid',
    bg:'#1a2233', accent:'#00e5ff', logos:[] },
  { id:'modern-botanical', label:'다크 그린 보태니컬', group:'모던 컨셉', kind:'botanical-corner',
    bg:'#1f3a2a', accent:'#7fae86', logos:[] },
];

// 선택된 코너들에 작은 'N' 로고 마크(이탤릭 세리프)를 배치하는 공용 헬퍼.
// accent: 2026-07-13부터 design.accent가 아니라 사용자가 "썸네일 스타일"에서
// 고른(또는 랜덤 뽑힌) 색을 그대로 전달받는다 — 로고도 테두리와 같은 색 계열로 통일.
function thumbLogoMarks(design, positions, accent) {
  const posCss = { tl:'top:20px;left:22px', tr:'top:20px;right:22px', bl:'bottom:20px;left:22px', br:'bottom:20px;right:22px' };
  const color = design.logoAccent || accent || '#d4af37';
  return (positions || []).map(p =>
    '<div class="thumb-logo" style="position:absolute;' + posCss[p] + ';z-index:4;color:' + color +
    ';font-size:22px;font-weight:900;font-style:italic;font-family:Georgia,\'Times New Roman\',serif;' +
    'text-shadow:0 1px 3px rgba(0,0,0,.5)">N</div>'
  ).join('');
}

// design.kind별 장식 테두리/모티프를 CSS+HTML로 렌더링. 2026-07-13부터는 모든 디자인이
// 기존 포토 프레임형과 동일하게 Unsplash 사진 배경 + 어두운 오버레이 위에 이 장식만
// 얹는 구조(사용자 요청: "사진 배경은 유지, 테두리 디자인만 변경"). 원래 참고 이미지에서
// 배경 전체가 디자인이었던 6종(memphis/sunburst/texture-fabric/doodle-stars/
// paper-cut-wave×2/scalloped-edge-dots)은 사진을 가리지 않도록 코너·모서리 장식으로
// 축소 재해석했다(사용자 확인 완료, 2026-07-13).
// accent: 2026-07-13(2차 수정) — design은 이제 "테두리 모양"만 결정하고 실제 색은
// design.accent 대신 이 파라미터(사용자가 "썸네일 스타일"에서 고른/랜덤 뽑힌 색)를
// 쓴다. design.accent는 Settings.jsx 미리보기 카드가 기본값을 보여줄 때만 쓰이고
// 실제 생성(generateThumbnail)에는 관여하지 않는다.
function renderThumbDesignChrome(design, accent) {
  const acc = accent || design.accent || '#d4af37';
  const logos = thumbLogoMarks(design, design.logos, accent);

  if (design.kind === 'ornate-corner') {
    const css = '.d-outer{position:absolute;inset:14px;border:2px solid ' + acc + ';border-radius:4px;z-index:2}' +
      '.d-inner{position:absolute;inset:22px;border:1px solid ' + acc + ';border-radius:2px;z-index:2}' +
      '.d-dot{position:absolute;width:9px;height:9px;background:' + acc + ';transform:rotate(45deg);z-index:2;box-shadow:0 0 8px ' + acc + '}';
    const html = '<div class="d-outer"></div><div class="d-inner"></div>' +
      '<div class="d-dot" style="top:9px;left:9px"></div>' +
      '<div class="d-dot" style="top:9px;right:9px"></div>' +
      '<div class="d-dot" style="bottom:9px;left:9px"></div>' +
      '<div class="d-dot" style="bottom:9px;right:9px"></div>' + logos;
    return { css, html };
  }

  if (design.kind === 'thin-line-round') {
    const css = '.d-round{position:absolute;inset:16px;border:2px solid ' + acc + ';border-radius:22px;z-index:2}';
    const html = '<div class="d-round"></div>' + logos;
    return { css, html };
  }

  if (design.kind === 'bars-panel') {
    const css = '.d-bar{position:absolute;left:16px;right:16px;height:24px;background:' + acc + ';z-index:2;border-radius:2px}' +
      '.d-bar-top{top:16px} .d-bar-bottom{bottom:16px}';
    const html = '<div class="d-bar d-bar-top"></div><div class="d-bar d-bar-bottom"></div>' + logos;
    return { css, html };
  }

  if (design.kind === 'zigzag') {
    const css = '.d-zz{position:absolute;background:repeating-linear-gradient(45deg, ' + acc + ' 0 6px, transparent 6px 13px);z-index:2}' +
      '.d-zz-t{top:16px;left:16px;right:16px;height:22px}' +
      '.d-zz-b{bottom:16px;left:16px;right:16px;height:22px}' +
      '.d-zz-l{top:38px;bottom:38px;left:16px;width:22px}' +
      '.d-zz-r{top:38px;bottom:38px;right:16px;width:22px}';
    const html = '<div class="d-zz d-zz-t"></div><div class="d-zz d-zz-b"></div><div class="d-zz d-zz-l"></div><div class="d-zz d-zz-r"></div>' + logos;
    return { css, html };
  }

  if (design.kind === 'memphis') {
    const mint = (design.accents && design.accents.mint) || '#7fd1bd';
    const yellow = (design.accents && design.accents.yellow) || '#f3d250';
    const cloud = (design.accents && design.accents.cloud) || '#ffffff';
    const css = '.d-tri{position:absolute;width:0;height:0;z-index:2;filter:drop-shadow(0 1px 3px rgba(0,0,0,.4))}' +
      '.d-sq{position:absolute;z-index:2;box-shadow:0 1px 4px rgba(0,0,0,.4)}' +
      '.d-cloud{position:absolute;bottom:0;left:0;width:130px;height:46px;z-index:2;background:' + cloud + ';' +
      'border-radius:50% 50% 0 0 / 100% 100% 0 0;opacity:.92}' +
      '.d-star{position:absolute;z-index:2;color:' + yellow + ';font-size:28px;text-shadow:0 1px 3px rgba(0,0,0,.5)}';
    const html = '<div class="d-tri" style="top:22px;left:22px;border-left:38px solid ' + mint + ';border-bottom:38px solid transparent;"></div>' +
      '<div class="d-sq" style="top:36px;right:36px;width:28px;height:28px;background:' + yellow + ';transform:rotate(18deg);border-radius:4px"></div>' +
      '<div class="d-cloud"></div>' +
      '<div class="d-star" style="top:22px;right:64px">\u2605</div>' + logos;
    return { css, html };
  }

  if (design.kind === 'sunburst') {
    const flower = design.flowerColor || '#ff8ba0';
    const css = '.d-ray{position:absolute;width:160px;height:160px;border-radius:50%;' +
      'background:repeating-conic-gradient(' + acc + ' 0 6deg, transparent 6deg 18deg);z-index:2;opacity:.6}' +
      '.d-flower{position:absolute;bottom:14px;z-index:2;font-size:18px;color:' + flower + ';text-shadow:0 1px 2px rgba(0,0,0,.5)}';
    const html = '<div class="d-ray" style="top:-80px;left:-80px"></div>' +
      '<div class="d-ray" style="bottom:-80px;right:-80px"></div>' +
      '<div class="d-flower" style="left:36px">\u2740</div>' +
      '<div class="d-flower" style="right:36px">\u2740</div>' + logos;
    return { css, html };
  }

  if (design.kind === 'texture-fabric') {
    // 원래는 배경 전체를 채우던 직물 텍스처 — 사진을 가리지 않도록 테두리 밴드로 축소.
    const css = '.d-fab{position:absolute;z-index:2;' +
      'background:repeating-linear-gradient(45deg, ' + acc + ' 0 4px, transparent 4px 9px),' +
      'repeating-linear-gradient(-45deg, rgba(255,255,255,.35) 0 4px, transparent 4px 9px),' +
      'rgba(0,0,0,.25)}' +
      '.d-fab-t{top:14px;left:14px;right:14px;height:20px}' +
      '.d-fab-b{bottom:14px;left:14px;right:14px;height:20px}' +
      '.d-fab-l{top:34px;bottom:34px;left:14px;width:20px}' +
      '.d-fab-r{top:34px;bottom:34px;right:14px;width:20px}';
    const html = '<div class="d-fab d-fab-t"></div><div class="d-fab d-fab-b"></div><div class="d-fab d-fab-l"></div><div class="d-fab d-fab-r"></div>' + logos;
    return { css, html };
  }

  if (design.kind === 'frame-square') {
    const bw = design.borderWidth || 2;
    const clip = design.cutCorners
      ? 'clip-path:polygon(18px 0,calc(100% - 18px) 0,100% 18px,100% calc(100% - 18px),calc(100% - 18px) 100%,18px 100%,0 calc(100% - 18px),0 18px);'
      : '';
    const css = '.d-fq{position:absolute;inset:20px;border:' + bw + 'px solid ' + acc + ';z-index:2;' + clip + '}' +
      '.d-fq-in{position:absolute;inset:27px;border:1px solid ' + acc + ';z-index:2;' + clip + '}';
    const html = '<div class="d-fq"></div>' + (design.double ? '<div class="d-fq-in"></div>' : '') + logos;
    return { css, html };
  }

  if (design.kind === 'doodle-stars') {
    const css = '.d-ds{position:absolute;z-index:2;color:' + acc + ';font-size:20px;text-shadow:0 1px 3px rgba(0,0,0,.6)}';
    const stars = [[26,26],[494,34],[34,486],[478,490],[260,22],[22,260],[506,260],[260,506]];
    const html = stars.map(function(p, i) {
      const glyph = (i % 2 === 0) ? '\u2605' : '\u2618';
      return '<div class="d-ds" style="top:' + p[1] + 'px;left:' + p[0] + 'px">' + glyph + '</div>';
    }).join('') + logos;
    return { css, html };
  }

  if (design.kind === 'paper-cut-wave') {
    // 원래는 캔버스 중앙을 채우던 3겹 블롭 — 사진을 가리지 않도록 대각선 코너 2곳의
    // 작은 장식 클러스터로 축소.
    const layers = design.layerColors || [acc, acc, acc];
    const css = '.d-blob{position:absolute;z-index:2;border-radius:42% 58% 61% 39% / 42% 39% 61% 58%;opacity:.85}';
    const corner = function(top, left, bottom, right) {
      const pos0 = (top !== null ? 'top:' + top + 'px;' : 'bottom:' + bottom + 'px;') + (left !== null ? 'left:' + left + 'px;' : 'right:' + right + 'px;');
      return '<div class="d-blob" style="' + pos0 + 'width:120px;height:120px;background:' + layers[0] + '"></div>' +
        '<div class="d-blob" style="' + pos0.replace(/(-?\d+)px/g, function(m, n) { return (parseInt(n, 10) + 16) + 'px'; }) + 'width:88px;height:88px;background:' + layers[1] + '"></div>' +
        '<div class="d-blob" style="' + pos0.replace(/(-?\d+)px/g, function(m, n) { return (parseInt(n, 10) + 32) + 'px'; }) + 'width:56px;height:56px;background:' + layers[2] + '"></div>';
    };
    const html = corner(-30, -30, null, null) + corner(null, null, -30, -30) + logos;
    return { css, html };
  }

  if (design.kind === 'scallop-frame') {
    const clip = 'clip-path:polygon(24px 0,calc(100% - 24px) 0,100% 24px,100% calc(100% - 24px),calc(100% - 24px) 100%,24px 100%,0 calc(100% - 24px),0 24px);';
    const css = '.d-sf{position:absolute;inset:18px;border:2px solid ' + acc + ';z-index:2;' + clip + '}' +
      '.d-sf-in{position:absolute;inset:26px;border:1px solid ' + acc + ';z-index:2;' + clip + '}' +
      '.d-sun{position:absolute;top:24px;left:24px;width:16px;height:16px;border-radius:50%;background:' + acc + ';z-index:2;box-shadow:0 0 8px rgba(0,0,0,.4)}';
    const html = '<div class="d-sf"></div><div class="d-sf-in"></div><div class="d-sun"></div>' + logos;
    return { css, html };
  }

  if (design.kind === 'scalloped-edge-dots') {
    const dc = design.dotColor || '#ffffff';
    const dc2 = design.dotColor2 || dc;
    const css = 'body{border-radius:34px}' +
      '.d-sed-border{position:absolute;inset:14px;border:2px solid ' + acc + ';border-radius:24px;z-index:2}' +
      '.d-dot2{position:absolute;border-radius:50%;z-index:2;box-shadow:0 1px 3px rgba(0,0,0,.4)}';
    const positions = [[40,40,7,dc],[70,80,5,dc2],[100,50,4,dc],[40,460,6,dc2],[90,490,5,dc],
      [460,60,5,dc],[500,100,7,dc2],[440,470,6,dc],[490,500,5,dc2],[470,430,4,dc]];
    const dots = positions.map(function(p) {
      return '<div class="d-dot2" style="left:' + p[0] + 'px;top:' + p[1] + 'px;width:' + p[2] + 'px;height:' + p[2] + 'px;background:' + p[3] + '"></div>';
    }).join('');
    return { css, html: '<div class="d-sed-border"></div>' + dots + logos };
  }

  if (design.kind === 'bars-only') {
    const css = '.d-bar2{position:absolute;left:16px;right:16px;height:22px;background:' + acc + ';z-index:2;border-radius:2px}';
    const html = '<div class="d-bar2" style="top:16px"></div><div class="d-bar2" style="bottom:16px"></div>' + logos;
    return { css, html };
  }

  if (design.kind === 'dot-cluster') {
    const dc = design.dotColor || acc;
    const css = '.d-dc{position:absolute;border-radius:50%;background:' + dc + ';z-index:2;box-shadow:0 1px 3px rgba(0,0,0,.4)}';
    const pts = [[0,0,8],[18,10,6],[6,24,5],[30,28,7],[14,42,4],[38,6,5],[44,20,6],[24,50,5]];
    const cluster = function(ox, oy) {
      return pts.map(function(p) {
        return '<div class="d-dc" style="left:' + (ox + p[0]) + 'px;top:' + (oy + p[1]) + 'px;width:' + p[2] + 'px;height:' + p[2] + 'px"></div>';
      }).join('');
    };
    const html = cluster(24, 24) + cluster(452, 452) + logos;
    return { css, html };
  }

  // ── 모던 컨셉 (D1~D2, 2026-08-19 신규) ── 둘 다 하단 전체폭 밴드가
  // 아니라 코너 장식만 쓰므로 footerBottom 보정이 필요 없음(가운데 정렬된
  // "@ 네이버 블로그" 문구와 가로로 겹치지 않음).
  if (design.kind === 'neon-grid') {
    const css = '.d-ng-line{position:absolute;inset:14px;border:1.5px solid ' + acc + ';z-index:2;opacity:.85}' +
      '.d-ng-corner{position:absolute;width:38px;height:38px;z-index:2;border-color:#ff2fd1}' +
      '.d-ng-tl{top:6px;left:6px;border-top:3px solid #ff2fd1;border-left:3px solid #ff2fd1}' +
      '.d-ng-br{bottom:6px;right:6px;border-bottom:3px solid #ff2fd1;border-right:3px solid #ff2fd1}';
    const html = '<div class="d-ng-line"></div><div class="d-ng-corner d-ng-tl"></div><div class="d-ng-corner d-ng-br"></div>' + logos;
    return { css, html };
  }

  if (design.kind === 'botanical-corner') {
    const css = '.d-bot-line{position:absolute;inset:18px;border:1px solid ' + acc + ';z-index:2;opacity:.8}' +
      '.d-bot-leaf{position:absolute;z-index:2;font-size:26px;color:' + acc + ';text-shadow:0 1px 2px rgba(0,0,0,.5)}';
    const html = '<div class="d-bot-line"></div>' +
      '<div class="d-bot-leaf" style="top:10px;left:10px">❀</div>' +
      '<div class="d-bot-leaf" style="bottom:10px;right:10px">❀</div>' + logos;
    return { css, html };
  }

  // 알 수 없는 kind — 안전 폴백(테두리 없이 로고만)
  return { css: '', html: logos };
}

// 2026-07-06 신규: 한국어 복합어(예: "강아지 운동장")는 언스플래시(주로 영어
// 태그 기반) 검색과 궁합이 안 좋아 그대로는 매칭되는 사진이 0건인 경우가
// 많음 — 검색어의 첫 단어(핵심 명사)만 남겨 더 넓은 범위로 재검색할 때 쓰는
// 단순화 함수. 공백이 없거나 이미 한 단어면 원본과 동일한 값을 반환.
function simplifyKeywordQuery(query) {
  return (query || '').trim().split(/\s+/)[0] || '';
}

// 2026-07-07 신규: 단순화 재검색으로도 0건일 때, 설정된 AI(환경설정의
// AI 제공자/모델)에게 짧은 영어 검색어로 번역을 요청해 마지막으로 한 번 더
// 재검색할 때 쓴다. 번역 결과가 비정상(빈 문자열/너무 김/따옴표 등 포함)이면
// null을 반환해 호출측이 그대로 실패 처리하도록 함 — 번역 실패가 발행
// 자체를 막지는 않는다.
async function translateKeywordToEnglish(koreanQuery) {
  const q = (koreanQuery || '').trim();
  if (!q) return null;
  try {
    // 2026-07-14 수정 — callAI()는 모든 응답을 parseAIText()로 JSON 파싱하는데
    // (제목/본문 생성 등 다른 모든 호출부가 JSON 응답을 전제로 함), 이 함수만
    // "단어만 답해줘"로 순수 텍스트를 요청하고 있어서 AI가 정확히 번역해도
    // 매번 JSON 파싱 실패로 버려지고 있었음(로그: [AI] JSON 파싱 실패, 실제로는
    // 번역 자체는 성공한 값이었음). callAI 공통 로직은 건드리지 않고, 이
    // 프롬프트만 다른 호출부와 동일하게 JSON 형식으로 응답받도록 맞춰서 해결.
    const prompt = `Translate the following Korean keyword or short phrase into a simple, common English word or short phrase suitable for a stock photo search (like Unsplash).\nRespond ONLY in this JSON format: {"translated": "the english word or phrase here"}\nNo explanation, no Korean, no additional text outside the JSON.\n\nKorean: ${q}`;
    const result = await callAI(prompt, 60);
    const translated = String(result.translated || '')
      .trim()
      .split('\n')[0]
      .replace(/["'.\u2026]/g, '')
      .trim();
    if (!translated || translated.length > 60 || /[\uac00-\ud7a3]/.test(translated)) return null;
    return translated;
  } catch (e) {
    writeLog('WARN', 'IMAGE', 'AI 키워드 영어 번역 실패', e.message);
    return null;
  }
}

// 2026-07-29 신규: 알리익스프레스 제휴 상품 검색 전용 번역 함수.
// translateKeywordToEnglish()는 "스톡 사진 검색"에 적합한 문구(상황 묘사,
// 예: "lost passport")를 만들도록 설계되어 있어서, 문자 그대로 상품명이
// 일치해야 검색되는 알리익스프레스 제휴 API(aliexpress.affiliate.product.query)에는
// 맞지 않았음(실사용 테스트로 확인: "여권 분실" 글 제목 → "lost passport"로
// 번역되지만 실제 상품명에는 없는 표현이라 검색결과 0건, 반면 "passport holder"류는
// 실제 판매 상품임). 이 함수는 글 주제와 관련해 "실제로 판매될 법한 상품
// 키워드"를 뽑아내도록 프롬프트를 별도로 구성한다. Unsplash 이미지 검색용
// translateKeywordToEnglish()는 그대로 두고 건드리지 않음.
async function translateKeywordForProductSearch(koreanQuery) {
  const q = (koreanQuery || '').trim();
  if (!q) return null;
  try {
    const prompt = `A blog post has this Korean title or topic: "${q}"
Suggest ONE short English product keyword (2-4 words) for a real, purchasable product on AliExpress that would be genuinely relevant to this topic — think of what item someone reading this post might want to buy, not a description of the topic or situation.
Use a concrete product noun phrase like an actual product listing title would use (e.g. "passport holder", "humidifier", "phone case"), NOT a phrase describing an action, problem, or scenario (e.g. NOT "lost passport", NOT "how to fix").
Respond ONLY in this JSON format: {"translated": "the product keyword here"}
No explanation, no Korean, no additional text outside the JSON.`;
    const result = await callAI(prompt, 60);
    const translated = String(result.translated || '')
      .trim()
      .split('\n')[0]
      .replace(/["'.\u2026]/g, '')
      .trim();
    if (!translated || translated.length > 60 || /[\uac00-\ud7a3]/.test(translated)) return null;
    return translated;
  } catch (e) {
    writeLog('WARN', 'AD', 'AI 상품 검색 키워드 번역 실패', e.message);
    return null;
  }
}

// 2026-07-07 신규: 검색어로 0건이면 (1) 단순화 재검색 → (2) 그래도 0건이면
// AI 영어 번역 재검색까지 시도하는 공용 3단계 검색 헬퍼. writeLog의
// context 인자(THUMB/LOOP/IMAGE 등)로 어느 기능에서 호출됐는지 로그에 남긴다.
// perPage/page는 searchUnsplash에 그대로 전달.
async function searchUnsplashWithFallback(apiKey, query, perPage, context, page = 1) {
  // 2026-07-22 신규: 한글이 섞인 키워드는 검색 전에 먼저 영어로 번역해서
  // 그 결과로 우선 검색한다. 기존에는 검색 결과가 "정확히 0건"일 때만
  // 아래쪽 번역 폴백을 시도했는데, 언스플래시는 한글 검색어를 넣어도
  // 완전히 0건을 반환하는 경우가 거의 없어(느슨하게라도 뭔가는 걸림)
  // 이 번역 로직이 사실상 거의 발동하지 않았고, 그 결과 주제와 느슨하게만
  // 관련된 사진들로 검색 풀이 채워지는 문제가 실사용으로 확인됨(예: "실손보험
  // 혜택" 주제에 보험과 무관한 사진 섞임). 사전 번역이 성공하면 그 영어
  // 검색어의 결과를 우선 사용하고, 번역 실패나 그 결과도 0건이면 아래 기존
  // 원본 검색 → 단순화 → 번역 폴백 순서를 그대로 이어간다(안전망 유지).
  if (/[가-힣]/.test(query)) {
    const preTranslated = await translateKeywordToEnglish(query);
    if (preTranslated) {
      const translatedPool = await searchUnsplash(apiKey, preTranslated, perPage, page);
      if (translatedPool.length) {
        writeLog('INFO', context, `한글 키워드 사전 번역 후 검색 성공`, `"${query}" → "${preTranslated}"`);
        return translatedPool;
      }
      writeLog('WARN', context, `사전 번역 검색 결과 0건 — 원본 키워드로 재시도`, `"${preTranslated}"`);
    }
  }

  let pool = await searchUnsplash(apiKey, query, perPage, page);
  if (pool.length) return pool;

  const simplified = simplifyKeywordQuery(query);
  if (simplified && simplified !== query) {
    writeLog('WARN', context, `Unsplash 검색 결과 0건 — 키워드 단순화 후 재검색`, `"${query}" → "${simplified}"`);
    pool = await searchUnsplash(apiKey, simplified, perPage, page);
    if (pool.length) {
      writeLog('INFO', context, `단순화된 키워드로 이미지 확보 성공`, `"${simplified}"`);
      return pool;
    }
  }

  const translated = await translateKeywordToEnglish(simplified || query);
  if (translated) {
    writeLog('WARN', context, `단순화 재검색도 0건 — AI 영어 번역 후 재검색 시도`, `"${simplified || query}" → "${translated}"`);
    pool = await searchUnsplash(apiKey, translated, perPage, page);
    if (pool.length) {
      writeLog('INFO', context, `영어 번역 키워드로 이미지 확보 성공`, `"${translated}"`);
      return pool;
    }
  }

  writeLog('WARN', context, 'Unsplash 검색 결과 없음(단순화/영어 번역 재검색 모두 실패)', `검색어: "${query}"`);
  return [];
}

// ── 2026-08-20 신규(개발자 전용): 이미지 플랫폼 다중화 ───────────────
// Pexels/Pixabay 검색 결과를 searchUnsplash()와 동일한 형태
// ({id,url,thumb,alt,photographer,profileUrl})로 맞춰, pickImagesFromPool
// 등 기존 후속 로직을 그대로 재사용할 수 있게 함. id는 플랫폼 접두어를
// 붙여 "복합선택" 모드에서 여러 플랫폼 결과를 합쳤을 때 충돌하지 않게 함.
async function searchPexels(apiKey, query, perPage = 30, page = 1) {
  const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=${perPage}&page=${page}`;
  const res = await fetch(url, { headers: { Authorization: apiKey } });
  if (!res.ok) throw new Error(`Pexels HTTP ${res.status}`);
  const data = await res.json();
  return (data.photos || []).map(p => ({
    id:           `pexels-${p.id}`,
    url:          p.src?.large || p.src?.original || '',
    thumb:        p.src?.medium || p.src?.small || '',
    alt:          p.alt || query,
    photographer: p.photographer || '',
    profileUrl:   p.photographer_url || '',
  }));
}

// Pixabay는 per_page 최소값이 3이라 하한을 맞춰줌. image_type=photo로
// 일러스트/벡터를 제외해 실사 위주로 제한(Unsplash/Pexels와 성격을 맞춤).
async function searchPixabay(apiKey, query, perPage = 30, page = 1) {
  const safePerPage = Math.max(3, Math.min(200, perPage));
  const url = `https://pixabay.com/api/?key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(query)}&per_page=${safePerPage}&page=${page}&image_type=photo&safesearch=true`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Pixabay HTTP ${res.status}`);
  const data = await res.json();
  return (data.hits || []).map(p => ({
    id:           `pixabay-${p.id}`,
    url:          p.largeImageURL || p.webformatURL || '',
    thumb:        p.previewURL || p.webformatURL || '',
    alt:          p.tags || query,
    photographer: p.user || '',
    profileUrl:   p.pageURL || '',
  }));
}

// searchUnsplashWithFallback()와 동일한 3단계 폴백(사전 번역→원본→단순화→
// 번역) 로직을 Pexels/Pixabay에도 각각 적용. 기존 searchUnsplashWithFallback
// 은 이미 실사용 검증된 안정 경로라 건드리지 않고, 이 두 함수는 중복이더라도
// 별도로 새로 작성해 기존 Unsplash 경로에 대한 리스크를 0으로 유지함.
async function searchPexelsWithFallback(apiKey, query, perPage, context, page = 1) {
  if (/[가-힣]/.test(query)) {
    const preTranslated = await translateKeywordToEnglish(query);
    if (preTranslated) {
      const translatedPool = await searchPexels(apiKey, preTranslated, perPage, page);
      if (translatedPool.length) {
        writeLog('INFO', context, `[Pexels] 한글 키워드 사전 번역 후 검색 성공`, `"${query}" → "${preTranslated}"`);
        return translatedPool;
      }
      writeLog('WARN', context, `[Pexels] 사전 번역 검색 결과 0건 — 원본 키워드로 재시도`, `"${preTranslated}"`);
    }
  }
  let pool = await searchPexels(apiKey, query, perPage, page);
  if (pool.length) return pool;
  const simplified = simplifyKeywordQuery(query);
  if (simplified && simplified !== query) {
    writeLog('WARN', context, `[Pexels] 검색 결과 0건 — 키워드 단순화 후 재검색`, `"${query}" → "${simplified}"`);
    pool = await searchPexels(apiKey, simplified, perPage, page);
    if (pool.length) {
      writeLog('INFO', context, `[Pexels] 단순화된 키워드로 이미지 확보 성공`, `"${simplified}"`);
      return pool;
    }
  }
  const translated = await translateKeywordToEnglish(simplified || query);
  if (translated) {
    writeLog('WARN', context, `[Pexels] 단순화 재검색도 0건 — AI 영어 번역 후 재검색 시도`, `"${simplified || query}" → "${translated}"`);
    pool = await searchPexels(apiKey, translated, perPage, page);
    if (pool.length) {
      writeLog('INFO', context, `[Pexels] 영어 번역 키워드로 이미지 확보 성공`, `"${translated}"`);
      return pool;
    }
  }
  writeLog('WARN', context, '[Pexels] 검색 결과 없음(단순화/영어 번역 재검색 모두 실패)', `검색어: "${query}"`);
  return [];
}

async function searchPixabayWithFallback(apiKey, query, perPage, context, page = 1) {
  if (/[가-힣]/.test(query)) {
    const preTranslated = await translateKeywordToEnglish(query);
    if (preTranslated) {
      const translatedPool = await searchPixabay(apiKey, preTranslated, perPage, page);
      if (translatedPool.length) {
        writeLog('INFO', context, `[Pixabay] 한글 키워드 사전 번역 후 검색 성공`, `"${query}" → "${preTranslated}"`);
        return translatedPool;
      }
      writeLog('WARN', context, `[Pixabay] 사전 번역 검색 결과 0건 — 원본 키워드로 재시도`, `"${preTranslated}"`);
    }
  }
  let pool = await searchPixabay(apiKey, query, perPage, page);
  if (pool.length) return pool;
  const simplified = simplifyKeywordQuery(query);
  if (simplified && simplified !== query) {
    writeLog('WARN', context, `[Pixabay] 검색 결과 0건 — 키워드 단순화 후 재검색`, `"${query}" → "${simplified}"`);
    pool = await searchPixabay(apiKey, simplified, perPage, page);
    if (pool.length) {
      writeLog('INFO', context, `[Pixabay] 단순화된 키워드로 이미지 확보 성공`, `"${simplified}"`);
      return pool;
    }
  }
  const translated = await translateKeywordToEnglish(simplified || query);
  if (translated) {
    writeLog('WARN', context, `[Pixabay] 단순화 재검색도 0건 — AI 영어 번역 후 재검색 시도`, `"${simplified || query}" → "${translated}"`);
    pool = await searchPixabay(apiKey, translated, perPage, page);
    if (pool.length) {
      writeLog('INFO', context, `[Pixabay] 영어 번역 키워드로 이미지 확보 성공`, `"${translated}"`);
      return pool;
    }
  }
  writeLog('WARN', context, '[Pixabay] 검색 결과 없음(단순화/영어 번역 재검색 모두 실패)', `검색어: "${query}"`);
  return [];
}

// 2026-08-20 신규: "복합선택" 모드에서 여러 플랫폼 결과 배열을 그냥 이어
// 붙이면(concat) 순서상 맨 앞 플랫폼(Unsplash) 결과만으로 앞쪽 구간이
// 꽉 차버려서, pickImagesFromPool()이 그 앞쪽 구간(count*4~20장)만 보고
// 무작위로 뽑는 구조상 뒤쪽 플랫폼(Pexels/Pixabay) 결과가 사실상 뽑힐
// 기회를 못 얻는 문제가 사용자 리포트로 확인됨(Unsplash가 보통 40장을
// 꽉 채워 반환하기 때문). concat 대신 라운드로빈으로 한 장씩 번갈아
// 배치해, 앞쪽 구간 안에도 세 플랫폼이 고르게 섞이도록 함.
function interleaveArrays(arrays) {
  const out = [];
  const maxLen = arrays.reduce((m, a) => Math.max(m, a.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const arr of arrays) {
      if (i < arr.length) out.push(arr[i]);
    }
  }
  return out;
}

// 호출부(예: image:search IPC)에서 이 함수 하나만 부르면, isDev+설정된
// settings.imagePlatform에 따라 Unsplash/Pexels/Pixabay 중 하나 또는
// 셋을 합친("mixed"=복합선택) 결과를 반환. isDev가 아니면(=배포판) 이
// 설정값 자체를 무시하고 무조건 'unsplash' 경로만 타서, 일반 사용자
// 입장에서는 이 기능 추가 이전과 100% 동일하게 동작함.
async function searchImagesMultiProvider(query, perPage, context, page = 1) {
  const store = getStore();
  const platform = isDev ? (store.get('settings.imagePlatform', 'unsplash') || 'unsplash') : 'unsplash';

  if (platform === 'pexels') {
    const apiKey = store.get('settings.pexelsKey', '');
    if (!apiKey) return { pool: [], error: 'Pexels API 키가 설정되지 않았습니다.\n환경설정에서 키를 입력해 주세요.' };
    return { pool: await searchPexelsWithFallback(apiKey, query, perPage, context, page), error: null };
  }
  if (platform === 'pixabay') {
    const apiKey = store.get('settings.pixabayKey', '');
    if (!apiKey) return { pool: [], error: 'Pixabay API 키가 설정되지 않았습니다.\n환경설정에서 키를 입력해 주세요.' };
    return { pool: await searchPixabayWithFallback(apiKey, query, perPage, context, page), error: null };
  }
  if (platform === 'mixed') {
    const unsplashKey = store.get('settings.unsplashKey', '');
    const pexelsKey    = store.get('settings.pexelsKey', '');
    const pixabayKey   = store.get('settings.pixabayKey', '');
    if (!unsplashKey && !pexelsKey && !pixabayKey) {
      return { pool: [], error: '이미지 API 키가 하나도 설정되지 않았습니다.\n환경설정에서 키를 입력해 주세요.' };
    }
    const tasks = [];
    if (unsplashKey) tasks.push(searchUnsplashWithFallback(unsplashKey, query, perPage, context, page).catch(() => []));
    if (pexelsKey)   tasks.push(searchPexelsWithFallback(pexelsKey, query, perPage, context, page).catch(() => []));
    if (pixabayKey)  tasks.push(searchPixabayWithFallback(pixabayKey, query, perPage, context, page).catch(() => []));
    const results = await Promise.all(tasks);
    // 2026-08-20 수정: concat → 라운드로빈 인터리브(위 interleaveArrays
    // 참고) — 앞쪽에 오는 플랫폼 결과만 뽑히던 문제 수정.
    return { pool: interleaveArrays(results), error: null };
  }

  // 기본값: Unsplash — 배포판(isDev=false)은 항상 이 경로만 탐
  const apiKey = store.get('settings.unsplashKey', '');
  if (!apiKey) return { pool: [], error: 'Unsplash API 키가 설정되지 않았습니다.\n환경설정에서 키를 입력해 주세요.' };
  return { pool: await searchUnsplashWithFallback(apiKey, query, perPage, context, page), error: null };
}

// 주어진 이미지 URL을 다운로드해 base64 data URL로 변환. 실패 시 null.
// (2026-07-07) fetchThumbBackgroundPhoto의 다운로드 로직을 재사용 가능하게 분리 —
// 썸네일 배경으로 "직접 선택한 이미지"를 쓸 때도 동일한 변환이 필요해서 추출.
async function fetchImageAsDataUrl(url) {
  try {
    if (!url) return null;
    // 2026-09-12 추가: 사용자가 로컬 사진을 업로드하면 'image:upload' IPC가
    // 이미 완성된 "data:image/...;base64,..." 문자열을 돌려주는데(썸네일
    // 배경으로 이 사진을 선택했을 때 customBgUrl로 그대로 여기까지 전달됨),
    // 이 경우 fetch()로 다시 내려받을 필요가 없다 — 실사용 확인 결과, 직접
    // 촬영해 업로드한 사진을 썸네일 배경으로 선택해도 실제 발행 결과에는
    // 반영되지 않고 조용히 Unsplash 자동 검색으로 대체되는 문제가 있었음.
    // data: URL은 이미 인코딩이 끝난 데이터이므로 그대로 반환해 이 문제와
    // 불필요한 네트워크 왕복을 함께 없앤다.
    if (url.startsWith('data:')) return url;
    const imgRes = await fetch(url);
    if (!imgRes.ok) return null;
    const arrBuf = await imgRes.arrayBuffer();
    const mime = imgRes.headers.get('content-type') || 'image/jpeg';
    const b64 = Buffer.from(arrBuf).toString('base64');
    return `data:${mime};base64,${b64}`;
  } catch (e) {
    writeLog('WARN', 'THUMB', '이미지 다운로드/인코딩 실패', e.message);
    return null;
  }
}

// Unsplash에서 주제 관련 사진을 검색해 base64 data URL로 반환. 실패 시 null.
// 2026-09-13 신규: 썸네일 배경 사진을 540x540 캔버스에 넣기 전 크기 축소.
// generateThumbnail()은 만들어진 HTML 전체를
// thumbWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
// 로 로드하는데, 사용자가 업로드한 원본 해상도 사진(스마트폰 사진은 보통
// 수 MB, base64 data URL로는 수백만~천만 자 이상)을 그대로 CSS
// background-image로 그 HTML 안에 심으면 최종 data: URL 길이가 크로미움의
// 실질적 URL 길이 한도를 넘어 loadURL이 조용히 실패 — "썸네일 배경으로
// 로컬 사진을 선택해도 썸네일 자체가 아예 안 만들어진다"는 사용자 실사용
// 보고의 원인이었음. 540x540 캔버스에는 원본 해상도가 필요 없으므로,
// 긴 변 기준 900px로 축소 + JPEG 재인코딩(85% 품질)해 data URL 크기를
// 수십 KB 수준으로 줄인다. Unsplash 등 원격 검색 사진에도 동일하게
// 적용해도 무해하다(원본이 이미 작으면 축소하지 않고 그대로 반환).
function shrinkDataUrlForThumbBg(dataUrl, maxDim = 900) {
  try {
    if (!dataUrl || !dataUrl.startsWith('data:')) return dataUrl;
    const { nativeImage } = require('electron');
    let img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) return dataUrl;
    const size = img.getSize();
    if (Math.max(size.width, size.height) > maxDim) {
      const ratio = maxDim / Math.max(size.width, size.height);
      const resized = img.resize({
        width: Math.max(1, Math.round(size.width * ratio)),
        height: Math.max(1, Math.round(size.height * ratio)),
      });
      if (!resized.isEmpty()) img = resized;
    }
    const jpegBuf = img.toJPEG(85);
    if (!jpegBuf || !jpegBuf.length) return dataUrl;
    return `data:image/jpeg;base64,${jpegBuf.toString('base64')}`;
  } catch (e) {
    writeLog('WARN', 'THUMB', '썸네일 배경 사진 축소 실패 — 원본 크기로 진행', e.message);
    return dataUrl;
  }
}

// 2026-09-13 신규: 스톡 사진(Unsplash/Pexels/Pixabay 등 원격 URL로 받아온
// 사진) 자동 가공 — "다른 블로그도 다 쓰는 동일한 스톡 사진을 그대로
// 올리면 네이버가 유사(중복) 이미지로 인식해 노출에 불리할 수 있다"는
// 사용자 우려에 따라 도입. 로컬 업로드 사진(사용자 원본)에는 적용하지
// 않음 — 호출부(insertImageViaClipboard의 원격 URL 분기, generateThumbnail의
// !isLocalUserPhoto 분기)에서만 이 함수를 거치도록 분기한다.
// 숨김 BrowserWindow의 <canvas>에서 (1) 85~95% 무작위 크롭(중요 피사체가
// 잘리지 않도록 중앙 위주로만 위치를 살짝 흔듦), (2) 50% 확률 좌우 반전,
// (3) 밝기·대비·채도를 각각 ±5~10%(채도는 ±10%) 무작위 조정 — 이 세
// 가지를 사진마다 독립적으로 무작위 적용해 매번 다른 결과물이 나오게
// 한다. 사진 데이터는 loadURL이 아니라 executeJavaScript 인자로 전달 —
// 2026-09-13에 겪은 "긴 data: URL을 HTML에 통째로 심어 loadURL 자체가
// 조용히 실패"하는 문제(썸네일 버그, shrinkDataUrlForThumbBg 참고)가
// 여기서 재발하지 않도록 하기 위함. 실패 시 null을 반환하며, 호출부는
// 이 경우 반드시 원본 이미지 그대로 폴백해야 한다(발행이 이 단계에서
// 절대 막히지 않도록).
async function processStockPhotoDataUrl(dataUrl) {
  if (!dataUrl) return null;
  const { BrowserWindow } = require('electron');
  let win = null;
  try {
    win = new BrowserWindow({
      show: false,
      width: 100, height: 100,
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    });
    const shellHtml = `<!DOCTYPE html><html><body>
      <canvas id="c"></canvas>
      <script>
        window.__processStockPhoto = function(dataUrl, opts) {
          return new Promise((resolve) => {
            const img = new Image();
            img.onload = function() {
              try {
                const iw = img.naturalWidth, ih = img.naturalHeight;
                const cw = Math.max(1, Math.round(iw * opts.cropFrac));
                const ch = Math.max(1, Math.round(ih * opts.cropFrac));
                const maxOffX = iw - cw, maxOffY = ih - ch;
                const sx = Math.round((0.5 + opts.offX * 0.5) * maxOffX);
                const sy = Math.round((0.5 + opts.offY * 0.5) * maxOffY);
                const canvas = document.getElementById('c');
                canvas.width = cw; canvas.height = ch;
                const ctx = canvas.getContext('2d');
                ctx.filter = 'brightness(' + opts.brightness + ') contrast(' + opts.contrast + ') saturate(' + opts.saturate + ')';
                if (opts.flip) { ctx.translate(cw, 0); ctx.scale(-1, 1); }
                ctx.drawImage(img, sx, sy, cw, ch, 0, 0, cw, ch);
                resolve(canvas.toDataURL('image/jpeg', 0.9));
              } catch (e) { resolve(null); }
            };
            img.onerror = function() { resolve(null); };
            img.src = dataUrl;
          });
        };
      </script>
    </body></html>`;
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(shellHtml));

    // 무작위 파라미터는 Node 쪽에서 생성 — 크롭 85~95%, 오프셋은 남는
    // 여백의 절반 이내에서만 흔들어 중요 피사체가 잘릴 위험을 줄임,
    // 좌우반전 50%, 밝기/대비 ±5~10%·채도 ±10% 무작위.
    const opts = {
      cropFrac: 0.85 + Math.random() * 0.10,
      offX: (Math.random() * 2 - 1),
      offY: (Math.random() * 2 - 1),
      flip: Math.random() < 0.5,
      brightness: (0.95 + Math.random() * 0.10).toFixed(3),
      contrast: (0.95 + Math.random() * 0.10).toFixed(3),
      saturate: (0.90 + Math.random() * 0.20).toFixed(3),
    };
    const result = await win.webContents.executeJavaScript(
      `window.__processStockPhoto(${JSON.stringify(dataUrl)}, ${JSON.stringify(opts)})`
    );
    return result || null;
  } catch (e) {
    writeLog('WARN', 'PUBLISH', '스톡 사진 자동 가공 실패 — 원본 그대로 진행', e.message);
    return null;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
}

async function fetchThumbBackgroundPhoto(query) {
  try {
    const apiKey = getStore().get('settings.unsplashKey', '');
    if (!apiKey || !query) return null;
    const pool = await searchUnsplashWithFallback(apiKey, query, 10, 'THUMB');
    if (!pool.length) return null;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    return await fetchImageAsDataUrl(pick.url);
  } catch (e) {
    writeLog('WARN', 'THUMB', 'Unsplash 배경 사진 검색/다운로드 실패', e.message);
    return null;
  }
}

async function generateThumbnail(title, hashtags, customBgUrl = null) {
  const os = require('os');

  // 환경설정 "썸네일 스타일" 값: -1(또는 범위 밖) = 랜덤, 0~5 = 특정 색상 고정
  const styleIdx = getStore().get('settings.thumbnailStyle', -1);
  const isFixedStyle = styleIdx >= 0 && styleIdx < THUMB_STYLES.length;

  // 테두리·코너 뱃지·제목 글자색: 고정 스타일이면 해당 색, 랜덤이면 팔레트에서 무작위
  const accent = isFixedStyle
    ? THUMB_STYLES[styleIdx].accent
    : THUMB_ACCENTS[Math.floor(Math.random() * THUMB_ACCENTS.length)];

  // 환경설정 "썸네일 디자인 선택" 값(2026-07-13 신규): 'default'면 기존
  // border-outer/inner+PICK 뱃지 테두리를 그대로 사용, 그 외 22종 중 하나를
  // 고른 상태면 해당 design 객체를 찾아 아래에서 (동일한 사진 배경 위에)
  // renderThumbDesignChrome()의 장식 테두리로 교체한다.
  // 2026-07-17 추가: 'random'이면 매 발행마다 22종 중 무작위로 하나를 골라
  // 적용 — postStyle(-1=랜덤)과 동일한 개념을 디자인 선택에도 도입.
  let designId = getStore().get('settings.thumbnailDesign', 'default');
  if (designId === 'random') {
    designId = THUMB_DESIGNS[Math.floor(Math.random() * THUMB_DESIGNS.length)].id;
  }
  const design = designId !== 'default' ? THUMB_DESIGNS.find(d => d.id === designId) : null;

  // 배경 사진 검색어: 첫 해시태그 우선, 없으면 제목
  const query = (Array.isArray(hashtags) && hashtags[0])
    ? String(hashtags[0]).replace(/^#+/, '').trim()
    : (title || '').trim();
  // 2026-07-13: design(22종 중 하나)을 선택해도 Unsplash 사진 검색은 항상 그대로
  // 수행한다 — 사용자가 "사진 배경은 유지하고 테두리 디자인만 바뀌길" 원한다고
  // 명시적으로 확인했기 때문에, 22종은 전부 기존 포토 프레임형과 같은 사진 배경 위에
  // 얹는 장식일 뿐 사진 검색 로직 자체는 default와 동일하게 유지한다.
  // 2026-09-13 추가: 사용자가 직접 촬영해 업로드한 사진(로컬)인지 여부를
  // customBgUrl이 변환되기 전(원본 값) 시점에 미리 판별해둔다.
  // image:upload IPC는 항상 data: URL을 반환하고, Unsplash/Pexels/Pixabay
  // 등 웹에서 가져온 스톡 사진은 항상 https:// 원격 URL이므로 이 시점의
  // 접두사만으로 정확히 구분 가능 — 별도 플래그 전달(IPC 필드 추가) 없이
  // 기존 값만으로 판별 가능함. 아래에서 bgPhoto가 fetchImageAsDataUrl()을
  // 거치며 어차피 data: URL로 변환되므로, 변환 후 시점엔 출처 구분이
  // 불가능해지기 때문에 반드시 이 시점에 먼저 판별해야 한다.
  const isLocalUserPhoto = !!(customBgUrl && customBgUrl.startsWith('data:'));
  let bgPhoto = customBgUrl ? await fetchImageAsDataUrl(customBgUrl) : null;
  if (!bgPhoto) bgPhoto = await fetchThumbBackgroundPhoto(query);
  // 2026-09-13 신규: 로컬 업로드 사진이 아닌(=스톡) 배경 사진에는 자동
  // 가공(무작위 크롭/좌우반전/색감조정)을 적용 — 본문 이미지와 동일한
  // 목적(동일 스톡 사진을 그대로 쓰면 유사 이미지로 인식될 위험 완화).
  // 로컬 업로드 사진은 사용자 원본이라 대상에서 제외.
  if (bgPhoto && !isLocalUserPhoto && getStore().get('settings.stockPhotoAutoProcess', true)) {
    try {
      const processed = await processStockPhotoDataUrl(bgPhoto);
      if (processed) bgPhoto = processed;
    } catch (e) {
      writeLog('WARN', 'THUMB', '썸네일 배경 스톡 사진 자동 가공 실패 — 원본 사용', e.message);
    }
  }
  // 2026-09-13 추가: loadURL 길이 한도 문제 방지(위 shrinkDataUrlForThumbBg
  // 설명 참고) — 사진 출처(로컬 업로드/원격 검색)와 무관하게 항상 적용.
  if (bgPhoto) bgPhoto = shrinkDataUrlForThumbBg(bgPhoto);

  // 사진을 못 가져온 경우에만 그라데이션 폴백 스타일 선택 (색상 고정 시 동일 인덱스 사용).
  // design이 선택된 경우엔 THUMB_STYLES 대신 design.bg를 폴백 색상으로 사용.
  const fallbackStyle = isFixedStyle
    ? THUMB_STYLES[styleIdx]
    : THUMB_STYLES[Math.floor(Math.random() * THUMB_STYLES.length)];

  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };

    // frame:false + useContentSize:true — 네이티브 창 프레임(타이틀바 등)이
    // width/height에 섞여 실제 콘텐츠(webContents) 영역이 540x540보다 작아지는
    // 문제 방지. 이 불일치가 있으면 캡처된 이미지가 540x540으로 강제 리사이즈될 때
    // 세로 방향으로 불균등하게 늘어나 테두리가 한쪽으로 쏠려 보임(2026-07-02 확인).
    const thumbWin = new BrowserWindow({
      width: 540, height: 540, show: false, frame: false, useContentSize: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    });

    // 제목 줄바꿈 처리: 실제 제목의 띄어쓰기(단어 경계)를 최대한 보존하며
    // 7자 기준으로 줄바꿈. 다만 공백 없이 이어진 단어가 기준보다 길면
    // 그 단어만 강제로 잘라 넘침을 방지.
    const safeTitle = (title || '').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    const TITLE_LINE_LIMIT = 7;
    const rawWords = safeTitle.split(/\s+/).filter(Boolean);
    const titleLines = [];
    let cur = '';
    for (const w of rawWords) {
      if (w.length > TITLE_LINE_LIMIT) {
        if (cur) { titleLines.push(cur); cur = ''; }
        let rest = w;
        while (rest.length > TITLE_LINE_LIMIT) {
          titleLines.push(rest.slice(0, TITLE_LINE_LIMIT));
          rest = rest.slice(TITLE_LINE_LIMIT);
        }
        cur = rest;
        continue;
      }
      const candidate = cur ? cur + ' ' + w : w;
      if (cur && candidate.length > TITLE_LINE_LIMIT) { titleLines.push(cur); cur = w; }
      else { cur = candidate; }
    }
    if (cur) titleLines.push(cur);
    const titleHtml = titleLines.join('<br>');

    // 제목 줄 수에 따라 폰트 크기를 단계적으로 축소(2026-07-03) — 글 생성 프롬프트의
    // 제목 목표 길이(30~50자)가 7자/줄 래핑 기준 6~7줄 이상으로 늘어날 수 있어,
    // 4줄 이하(기존 검증된 디자인, 58px)는 그대로 두고 그 이상만 축소해 부제(BLOG POST)·
    // 하단 문구와 겹치지 않게 한다.
    const TITLE_FONT_STEPS = [
      { maxLines: 4, fontSize: 58, stroke: 5 },
      { maxLines: 5, fontSize: 50, stroke: 4 },
      { maxLines: 6, fontSize: 44, stroke: 4 },
      { maxLines: Infinity, fontSize: 38, stroke: 3 },
    ];
    const { fontSize: titleFontSize, stroke: titleStroke } =
      TITLE_FONT_STEPS.find(s => titleLines.length <= s.maxLines);

    // 2026-07-13(2차 수정): design 선택 여부와 무관하게 사진 배경 + 어두운
    // 오버레이는 항상 동일하게 적용(기존 포토 프레임형과 100% 같은 사진/오버레이
    // 로직). design은 테두리 "모양"만 결정하고, 실제 색(테두리·제목 글자·로고)은
    // 항상 위에서 계산한 accent(환경설정 "썸네일 스타일" 고정 색 또는 랜덤) 하나로
    // 통일 — design.accent는 더 이상 실제 생성에 쓰지 않는다(사용자 요청: 디자인
    // 선택과 색상 선택을 완전히 분리).
    const chrome = design ? renderThumbDesignChrome(design, accent) : null;
    const titleTextColor = accent;
    const borderAccent = accent;

    const bgTint = design ? design.bg : fallbackStyle.bg;
    // 2026-09-13 추가: 사용자가 직접 촬영해 업로드한 사진은 세로/가로 비율이
    // 540x540 정사각형과 다른 경우가 대부분이라, 기존 'cover' 방식(꽉 채우되
    // 넘치는 부분을 무조건 잘라냄)을 쓰면 세로 사진은 위아래가, 가로로 매우
    // 긴 사진은 좌우가 잘리는 문제가 있었음(실사용 보고). 로컬 업로드 사진일
    // 때만 사진 전체가 잘리지 않고 항상 온전히 보이도록 처리한다. 기존
    // Unsplash 등 원격 스톡 사진은 통상 비율이 잘 맞고 지금까지 문제 없이
    // 써왔으므로 그대로 'cover' 단일 레이어 방식 유지.
    // 2026-09-13(같은 날 수정): 처음엔 남는 여백을 ${bgTint}(테마 단색)로
    // 채웠으나, 실제 썸네일을 확인한 사용자가 "사진이 잘리지 않는 대신
    // 단색 여백이 보이는 것"보다 "같은 사진을 확대·블러 처리한 배경으로
    // 자연스럽게 채우는" 방식(처음 제시했던 두 옵션 중 1번)을 원한다고
    // 정정 요청 — 로컬 업로드 사진일 때는 body 자체 배경은 bgTint만 두고,
    // 그 위에 (1) 캔버스를 꽉 채우도록 확대한 블러 레이어, (2) 잘림 없이
    // 그대로 보이는 원본 레이어, 이렇게 두 장을 겹쳐 인스타그램 스토리와
    // 유사한 형태로 구현한다(아래 .bg-blur/.bg-photo, HTML 삽입부 참고).
    const useBlurBg = !!(isLocalUserPhoto && bgPhoto);
    const bodyBg = (bgPhoto && !useBlurBg)
      ? `background:url('${bgPhoto}') center/cover no-repeat, ${bgTint}`
      : `background:${bgTint}`;
    const blurLayerCss = useBlurBg ? `
      .bg-blur{position:absolute;inset:-20px;z-index:0;
        background:url('${bgPhoto}') center/cover no-repeat;
        filter:blur(26px) brightness(0.6);transform:scale(1.15)}
      .bg-photo{position:absolute;inset:0;z-index:1;
        background:url('${bgPhoto}') center/contain no-repeat}` : '';
    const blurLayerHtml = useBlurBg
      ? `<div class="bg-blur"></div><div class="bg-photo"></div>`
      : '';

    const defaultChromeCss = `
      .border-outer{position:absolute;inset:10px;border:3px solid ${borderAccent};border-radius:18px;z-index:2}
      .border-inner{position:absolute;inset:18px;border:1px solid ${borderAccent};border-radius:12px;z-index:2}
      .corner-badge{position:absolute;top:20px;left:20px;z-index:3;
        display:flex;align-items:center;justify-content:center;
        background:${borderAccent};color:#1a1a1a;font-size:18px;font-weight:800;
        letter-spacing:1.5px;padding:10px 22px;border-radius:10px;line-height:1}`;
    const defaultChromeHtml = `
      <div class="border-outer"></div>
      <div class="border-inner"></div>
      <div class="corner-badge">PICK</div>`;

    // 포토 프레임형(기본): 사진 배경 + 어둡게 오버레이 + 이중 테두리 + 코너 액센트.
    // 디자인 선택형(22종): 동일한 사진 배경 + 오버레이 위에 renderThumbDesignChrome()
    // 장식 테두리만 교체(사용자 요청 2026-07-13: "사진 배경은 유지, 테두리만 변경").
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      *{margin:0;padding:0;box-sizing:border-box}
      body{width:540px;height:540px;position:relative;overflow:hidden;
        ${bodyBg};
        font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif}
      ${blurLayerCss}
      .overlay{position:absolute;inset:0;z-index:1;
        background:linear-gradient(180deg, rgba(0,0,0,0.32), rgba(0,0,0,0.5) 55%, rgba(0,0,0,0.68))}
      ${design ? '' : defaultChromeCss}
      ${design ? chrome.css : ''}
      /* 제목을 기준점으로 삼아 캔버스 정중앙(상하좌우)에 절대 배치.
         부제는 로드 후 스크립트로 제목 실측 위치를 구해 "제목 위 20px"에
         재배치(폰트 렌더링 오차 없이 정확한 간격 보장), 하단 문구는 테두리와
         겹치지 않도록 충분히 위로 띄운 고정 위치에 별도 배치 */
      .title{position:absolute;top:50%;left:0;right:0;transform:translateY(-50%);
        z-index:3;color:${titleTextColor};-webkit-text-stroke:${titleStroke}px #000;paint-order:stroke fill;
        font-size:${titleFontSize}px;font-weight:800;text-align:center;line-height:1.12;padding:0 46px}
      .subtitle{position:absolute;left:0;right:0;z-index:3;text-align:center;
        color:#eee;font-size:16px;letter-spacing:3px;font-weight:500}
      .footer{position:absolute;bottom:${design && design.footerBottom ? design.footerBottom : 28}px;left:0;right:0;text-align:center;
        color:rgba(255,255,255,0.7);font-size:13px;z-index:3}
    </style></head><body>
      ${blurLayerHtml}
      <div class="overlay"></div>
      ${design ? chrome.html : defaultChromeHtml}
      <div class="subtitle">BLOG POST</div>
      <div class="title">${titleHtml}</div>
      <div class="footer">@ 네이버 블로그</div>
      <script>
        (function() {
          var title = document.querySelector('.title');
          var subtitle = document.querySelector('.subtitle');
          if (title && subtitle) {
            var tRect = title.getBoundingClientRect();
            var sRect = subtitle.getBoundingClientRect();
            subtitle.style.top = Math.max(20, tRect.top - 20 - sRect.height) + 'px';
          }
        })();
      </script>
    </body></html>`;

    thumbWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    // 2026-07-17 수정: 캡처가 성공/실패로 먼저 끝나도 아래 10초 타임아웃
    // 타이머가 취소되지 않고 계속 돌아가다가, 몇 초 뒤 뒤늦게 발동해
    // 이미 성공한 건에도 "썸네일 생성 타임아웃" WARN이 찍히던 문제 수정
    // (실사용 로그로 확인 — 실제 발행에는 지장 없었지만 오해를 유발함).
    // 타이머 ID를 저장해두고, 어느 쪽이 먼저 끝나든 나머지 타이머를 정리한다.
    let timeoutId;
    thumbWin.webContents.once('did-finish-load', async () => {
      try {
        await new Promise(r => setTimeout(r, 600));
        const img = await thumbWin.webContents.capturePage({ x:0, y:0, width:540, height:540 });
        // Retina(2x) 디스플레이에서 실제 픽셀은 1080x1080 → 정확히 540x540으로 강제
        const resized = img.resize({ width: 540, height: 540, quality: 'best' });
        const buf = resized.toPNG();
        const tmpPath = path.join(os.tmpdir(), `naver_thumb_${Date.now()}.png`);
        fs.writeFileSync(tmpPath, buf);
        clearTimeout(timeoutId);
        if (!thumbWin.isDestroyed()) thumbWin.destroy();
        writeLog('INFO', 'THUMB', '썸네일 생성 성공', `${tmpPath} (design=${design ? design.id : 'default'}, bg=${bgPhoto ? 'unsplash' : 'gradient'}, accent=${borderAccent})`);
        done(tmpPath);
      } catch (e) {
        clearTimeout(timeoutId);
        writeLog('WARN', 'THUMB', '썸네일 캡처 실패', e.message);
        if (!thumbWin.isDestroyed()) thumbWin.destroy();
        done(null);
      }
    });

    timeoutId = setTimeout(() => {
      writeLog('WARN', 'THUMB', '썸네일 생성 타임아웃');
      if (!thumbWin.isDestroyed()) thumbWin.destroy();
      done(null);
    }, 10000);
  });
}

// ── 네이버 블로그 발행 (쿠키 로드 + 에디터 자동입력) ─────────
// forcedStyleIndex: 2026-07-07 신규 — 발행 전 미리보기(post:renderPreview)에서
// 이미 확정한 색상 프리셋 인덱스(0~4)가 있으면 그대로 재사용해, 미리보기 때
// 본 색상과 실제 발행 색상이 달라지는 문제(랜덤 프리셋이 두 번 다르게 뽑히는
// 경우)를 방지한다. null/미지정이면 기존처럼 설정값 기준으로 새로 뽑는다.
// ── 2026-07-13 신규: 발행 DOM 자동화 견고화 ──────────────────────
// 문제: 발행 흐름의 여러 지점(본문 포커스/폰트 버튼/태그 input/발행 버튼/
// 카테고리/최종 발행 버튼 등)이 executeJavaScript로 요소를 "딱 한 번만"
// 조회하고 실패하면 바로 포기하는 구조였음. 개발용 PC에서는 항상 성공했지만,
// 다른(더 느리거나 사양이 다른) PC에서 렌더링이 조금만 늦어도 요소가 아직
// 안 그려진 시점에 조회해 실패하는 사례가 실제로 확인됨(2026-07-13, 지인
// 테스트 PC). 이 프로젝트의 다른 부분(공개설정/태그패널/예약캘린더)은 이미
// 이런 재시도 방식으로 잘 동작하고 있어, 그 패턴을 공용 헬퍼로 뽑아 발행
// 흐름 전체에 일관되게 적용한다.
// queryFn: 매 시도마다 실행할 조회 함수(기존 executeJavaScript 호출을 그대로
// 감싸기만 함 — 조회 로직 자체는 절대 변경하지 않음). isFound: 그 결과가
// "성공"인지 판정하는 함수. 성공하면 즉시 반환(첫 시도에 성공하면 기존과
// 100% 동일한 속도/동작), 실패하면 attempts 횟수까지 intervalMs 간격으로
// 재시도 후 마지막 결과를 반환한다.
async function retryUntilFound(queryFn, isFound, attempts = 6, intervalMs = 350) {
  let result = null;
  for (let i = 0; i < attempts; i++) {
    result = await queryFn();
    if (isFound(result)) return result;
    if (i < attempts - 1) await new Promise(r => setTimeout(r, intervalMs));
  }
  return result;
}

// ── 제휴 광고 "상품 보기" 버튼 이미지 + 네이버 자체 링크 기능 연결
// (2026-07-23 신규) ─────────────────────────────────────────────
// 배경: <a> 태그에 CSS로 버튼 모양을 입혀 붙여넣는 방식을 두 차례(직접
// 스타일, 감싸는 span 스타일) 시도했으나 실사용 테스트 결과 SE3가 <a>
// 태그 내용의 스타일을 계속 무시하고 자체 기본 링크 스타일(밑줄 텍스트)로
// 덮어씀을 확인. 대신 완성된 버튼 "이미지"(public/ad-buttons/*.png, 미리
// 디자인해 앱에 내장)를 다른 본문 사진과 동일한 클립보드 붙여넣기 방식으로
// 삽입한 뒤, 네이버 에디터 자체의 "링크" 기능(사용자가 실제 DOM에서 확인:
// 상단 툴바 .se-oglink-toolbar-button)으로 그 이미지에 하이퍼링크를 연결.
// 팝업의 정확한 입력창/확인버튼 구조는 실사용으로 검증된 적이 없어 방어적
// (여러 후보 텍스트/속성 시도)으로 작성하고, 실패해도 로그를 상세히 남겨
// 다음 라운드에서 바로 고칠 수 있게 한다 — 이미지 자체는 이미 삽입돼
// 있으므로 링크 연결만 실패해도 발행 전체를 막지 않는다.

function resolveAdButtonImagePath(platform) {
  const file = platform === 'aliexpress' ? 'aliexpress.png' : 'coupang.png';
  const buildPath = path.join(__dirname, 'build', 'ad-buttons', file);
  const publicPath = path.join(__dirname, 'public', 'ad-buttons', file);
  return fs.existsSync(buildPath) ? buildPath : publicPath;
}

// 로컬 PNG 파일을 클립보드로 붙여넣기(네트워크 다운로드 없이, 썸네일 삽입과 동일한 방식)
async function insertLocalImageViaClipboard(publishWin, localFilePath) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    if (!fs.existsSync(localFilePath)) {
      writeLog('WARN', 'PUBLISH', '제휴 광고 버튼 이미지 파일 없음', localFilePath);
      return false;
    }
    const { nativeImage } = require('electron');
    const buf = fs.readFileSync(localFilePath);
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return false;
    clipboard.writeImage(img);
    await sleep(200);
    publishWin.webContents.paste();
    await sleep(800);
    return true;
  } catch (e) {
    writeLog('WARN', 'PUBLISH', '제휴 광고 버튼 이미지 삽입 실패', e.message);
    return false;
  }
}

// 방금 삽입된(문서 맨 마지막) 이미지를 선택 → 상단 "링크" 버튼 클릭 →
// 팝업의 URL 입력창에 주소 입력 → 확인.
async function attachLinkToLastImage(publishWin, url) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // 링크 연결에 실패했을 때 팝업을 열어둔 채로 두면 이후 본문/이미지/
  // 관련 사이트 삽입이 전부 이 팝업 위에서 진행되며 꼬이는 문제가
  // 2026-07-23 실사용 테스트에서 확인됨 — 실패하는 모든 경로에서 반드시
  // 이 함수로 팝업을 닫고 나가도록 한다.
  const closeLinkPopup = async () => {
    try {
      const closeBtn = await publishWin.webContents.executeJavaScript(`
        (function() {
          var btn = document.querySelector('.se-popup-close-button');
          if (!btn) return null;
          var r = btn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return null;
          return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch(() => null);
      if (closeBtn) {
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: closeBtn.x, y: closeBtn.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: closeBtn.x, y: closeBtn.y, button: 'left', clickCount: 1 });
        writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 팝업 닫기(닫기 버튼)', JSON.stringify(closeBtn));
      } else {
        publishWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        publishWin.webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'Escape' });
        writeLog('WARN', 'PUBLISH', '제휴 광고 - 링크 팝업 닫기 버튼 못 찾음, Esc로 대체');
      }
      await sleep(300);
    } catch (e) {
      writeLog('WARN', 'PUBLISH', '제휴 광고 - 링크 팝업 닫기 실패', e.message);
    }
  };
  try {
    // 1) 문서에서 마지막 .se-section-image를 스크롤+클릭해서 선택
    const scrollResult = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var imgs = document.querySelectorAll('.se-section-image');
          if (!imgs.length) return 'img_not_found';
          var img = imgs[imgs.length - 1];
          img.scrollIntoView({ block: 'center', inline: 'nearest' });
          return 'scrolled';
        })()
      `).catch((e) => 'scroll_err:' + e.message),
      (v) => v === 'scrolled', 3, 300
    );
    writeLog('INFO', 'PUBLISH', '제휴 광고 버튼 이미지 스크롤', String(scrollResult));
    await sleep(400);

    const imgClickPos = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var imgs = document.querySelectorAll('.se-section-image');
          if (!imgs.length) return null;
          var img = imgs[imgs.length - 1];
          var r = img.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return null;
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()
      `).catch(() => null),
      (v) => !!v, 3, 300
    );
    if (!imgClickPos) {
      writeLog('WARN', 'PUBLISH', '제휴 광고 버튼 이미지 좌표 획득 실패 — 링크 연결 생략');
      return false;
    }
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: imgClickPos.x, y: imgClickPos.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: imgClickPos.x, y: imgClickPos.y, button: 'left', clickCount: 1 });
    writeLog('INFO', 'PUBLISH', '제휴 광고 버튼 이미지 클릭(선택)', JSON.stringify(imgClickPos));
    await sleep(400);

    // 1.5) 가운데 정렬 — 썸네일 가운데 정렬 때 검증된 것과 동일한 방식
    // (.se-context-toolbar-cycle-toggle-container[data-name="align"] 토글
    // 버튼 클릭)을 그대로 재사용. 박스 밖에 독립적으로 삽입되는 이미지라
    // 기본값이 좌측 정렬이므로 여기서 가운데로 바꿔준다(2026-07-23).
    const btnAlignResult = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var container = document.querySelector('.se-context-toolbar-cycle-toggle-container[data-name="align"]');
          if (!container) return { found:false, reason:'container_not_found' };
          var btn = Array.from(container.querySelectorAll('button')).find(function(b) {
            var r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          if (!btn) return { found:false, reason:'no_visible_button' };
          var r = btn.getBoundingClientRect();
          return { found:true, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
      (v) => v && v.found, 3, 300
    );
    writeLog('INFO', 'PUBLISH', '제휴 광고 버튼이미지 정렬 버튼 조회', JSON.stringify(btnAlignResult));
    if (btnAlignResult && btnAlignResult.found) {
      publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: btnAlignResult.x, y: btnAlignResult.y, button: 'left', clickCount: 1 });
      publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: btnAlignResult.x, y: btnAlignResult.y, button: 'left', clickCount: 1 });
      writeLog('INFO', 'PUBLISH', '제휴 광고 버튼이미지 가운데 정렬 클릭', JSON.stringify(btnAlignResult));
      await sleep(300);
    } else {
      writeLog('WARN', 'PUBLISH', '제휴 광고 버튼이미지 정렬 버튼 찾기 실패 — 좌측 정렬 상태로 유지됨');
    }

    // 2) 상단 "링크" 버튼 클릭 (사용자가 실제 DOM에서 확인해 알려준 선택자)
    const linkBtnPos = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var btn = document.querySelector('.se-oglink-toolbar-button');
          if (!btn) return { found:false, reason:'btn_not_found' };
          var r = btn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return { found:false, reason:'btn_zero_size' };
          return { found:true, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
      (v) => v && v.found, 4, 300
    );
    writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 버튼 조회', JSON.stringify(linkBtnPos));
    if (!linkBtnPos || !linkBtnPos.found) {
      writeLog('WARN', 'PUBLISH', '제휴 광고 - 링크 버튼 못 찾음 — 링크 연결 생략');
      return false;
    }
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: linkBtnPos.x, y: linkBtnPos.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: linkBtnPos.x, y: linkBtnPos.y, button: 'left', clickCount: 1 });
    writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 버튼 클릭', JSON.stringify(linkBtnPos));
    await sleep(600);

    // 3) 팝업의 URL 입력창 탐색 — 사용자가 실제 DOM을 확인해 알려준 정확한
    // 선택자(input.se-popup-oglink-input, 2026-07-23)를 최우선 사용하고,
    // 못 찾으면 기존 범용 탐색으로 폴백.
    const linkInputInfo = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var best = document.querySelector('input.se-popup-oglink-input');
          if (!best) {
            var candidates = Array.from(document.querySelectorAll('input[type="text"], input[type="url"], input:not([type])'));
            var visible = candidates.filter(function(el) {
              var r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            if (!visible.length) return { found:false, reason:'no_visible_input', totalInputs: candidates.length };
            best = visible.find(function(el) {
              var ph = (el.placeholder || '').toLowerCase();
              return ph.includes('http') || ph.includes('url') || ph.includes('링크') || ph.includes('주소');
            }) || visible[0];
          }
          var r = best.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return { found:false, reason:'input_zero_size' };
          return { found:true, x: Math.round(r.left + 20), y: Math.round(r.top + r.height/2), placeholder: best.placeholder || '' };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
      (v) => v && v.found, 5, 300
    );
    writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 입력창 조회', JSON.stringify(linkInputInfo));
    if (!linkInputInfo || !linkInputInfo.found) {
      writeLog('WARN', 'PUBLISH', '제휴 광고 - 링크 입력창 못 찾음 — 링크 연결 생략(이미지 자체는 정상 삽입됨)');
      await closeLinkPopup();
      return false;
    }
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: linkInputInfo.x, y: linkInputInfo.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: linkInputInfo.x, y: linkInputInfo.y, button: 'left', clickCount: 1 });
    await sleep(300);
    clipboard.writeText(url);
    publishWin.webContents.paste();
    await sleep(300);
    writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 주소 입력', url.slice(0, 80));

    // 3.5) 신규(2026-07-23, 사용자 실사용 테스트로 확인된 필수 단계): URL을
    // 붙여넣는 것만으로는 "확인" 버튼이 비활성 상태로 남는다. 입력창 옆
    // 돋보기(검색) 버튼(button.se-popup-oglink-button, data-log="pog.search")을
    // 눌러 링크 미리보기 조회를 실행해야 확인 버튼이 활성화됨.
    const searchBtnPos = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var btn = document.querySelector('button.se-popup-oglink-button');
          if (!btn) return { found:false, reason:'search_btn_not_found' };
          var r = btn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return { found:false, reason:'search_btn_zero_size' };
          return { found:true, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
      (v) => v && v.found, 4, 300
    );
    writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 검색(돋보기) 버튼 조회', JSON.stringify(searchBtnPos));
    if (searchBtnPos && searchBtnPos.found) {
      publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: searchBtnPos.x, y: searchBtnPos.y, button: 'left', clickCount: 1 });
      publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: searchBtnPos.x, y: searchBtnPos.y, button: 'left', clickCount: 1 });
      writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 검색(돋보기) 클릭', JSON.stringify(searchBtnPos));
    } else {
      writeLog('WARN', 'PUBLISH', '제휴 광고 - 링크 검색(돋보기) 버튼 못 찾음 — 확인 버튼이 비활성 상태로 남을 수 있음');
    }

    // 미리보기 조회(네트워크 요청)가 끝날 때까지 대기 — 로딩 표시가 사라지거나
    // 미리보기 내용이 채워지면 완료로 판단(최대 약 4초 재시도).
    const previewReady = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var loading = document.querySelector('.se-popup-oglink-loading');
          var loadingVisible = !!(loading && loading.getBoundingClientRect().height > 0 && getComputedStyle(loading).display !== 'none');
          var preview = document.querySelector('.se-popup-oglink-preview');
          var previewHasContent = !!(preview && preview.textContent && preview.textContent.trim().length > 0);
          return { loadingVisible: loadingVisible, previewHasContent: previewHasContent };
        })()
      `).catch((e) => ({ loadingVisible: false, previewHasContent: false, err: e.message })),
      (v) => v && (v.previewHasContent || !v.loadingVisible), 10, 400
    );
    writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 미리보기 로딩 상태', JSON.stringify(previewReady));
    await sleep(300);

    // 4) 확인 버튼 — .se-popup-button-container 내부를 우선 탐색하고,
    // 못 찾으면 기존처럼 라벨 텍스트로 폴백. disabled 상태면(=미리보기가
    // 아직 준비 안 된 경우) 활성화될 때까지 재시도.
    const confirmBtnPos = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var container = document.querySelector('.se-popup-button-container');
          var best = null;
          if (container) {
            best = Array.from(container.querySelectorAll('button')).find(function(b) {
              var r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
          }
          if (!best) {
            var btns = Array.from(document.querySelectorAll('button, [role="button"]'));
            var visible = btns.filter(function(b) {
              var r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            var labels = ['확인', '적용', '등록', '삽입', '연결'];
            best = visible.find(function(b) {
              var t = (b.textContent || '').trim();
              return labels.some(function(l){ return t === l || t.includes(l); });
            });
          }
          if (!best) return { found:false, reason:'no_confirm_btn' };
          var disabled = !!best.disabled || best.getAttribute('aria-disabled') === 'true' || best.classList.contains('disabled');
          var r = best.getBoundingClientRect();
          return { found:true, disabled: disabled, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), text: (best.textContent||'').trim() };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
      (v) => v && v.found && !v.disabled, 6, 400
    );
    writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 확인 버튼 조회', JSON.stringify(confirmBtnPos));
    if (!confirmBtnPos || !confirmBtnPos.found || confirmBtnPos.disabled) {
      writeLog('WARN', 'PUBLISH', '제휴 광고 - 확인 버튼이 끝내 비활성/미발견 — 링크 연결 포기, 팝업 닫음(이미지 자체는 정상 삽입됨)');
      await closeLinkPopup();
      return false;
    }
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: confirmBtnPos.x, y: confirmBtnPos.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: confirmBtnPos.x, y: confirmBtnPos.y, button: 'left', clickCount: 1 });
    writeLog('INFO', 'PUBLISH', '제휴 광고 - 링크 확인 클릭', JSON.stringify(confirmBtnPos));
    await sleep(400);

    // 4.5) 신규(2026-07-23): 확인 클릭이 "좌표는 정상이고 클릭도 보냈는데
    // 실제로는 팝업이 그대로 열려있던" 실사용 사고가 확인됨(미리보기
    // 이미지가 늦게 로드되며 버튼 위치가 클릭 직전에 미세하게 밀렸을
    // 가능성 등, 정확한 원인은 불확실). 클릭을 보냈다고 바로 성공으로
    // 믿지 말고, 팝업이 실제로 사라졌는지 재확인 → 남아있으면 좌표를
    // 새로 다시 재서 1회 더 클릭 → 그래도 남아있으면 닫기 버튼으로
    // 강제 종료하고 실패 처리(이후 자동화가 팝업 위에서 계속 진행되며
    // 전체가 막히는 사고를 방지).
    const popupStillOpen = async () => publishWin.webContents.executeJavaScript(`
      (function() {
        var el = document.querySelector('.se-popup-oglink-input-holder, .se-popup-close-button');
        if (!el) return false;
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })()
    `).catch(() => false);

    let stillOpen = await popupStillOpen();
    writeLog('INFO', 'PUBLISH', '제휴 광고 - 확인 클릭 후 팝업 상태 확인', stillOpen ? '아직 열려있음' : '닫힘(정상)');

    if (stillOpen) {
      // 좌표를 다시 재서 1회 재시도
      const retryBtnPos = await publishWin.webContents.executeJavaScript(`
        (function() {
          var container = document.querySelector('.se-popup-button-container');
          var best = null;
          if (container) {
            best = Array.from(container.querySelectorAll('button')).find(function(b) {
              var r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
          }
          if (!best) {
            var btns = Array.from(document.querySelectorAll('button, [role="button"]'));
            var visible = btns.filter(function(b) {
              var r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            var labels = ['확인', '적용', '등록', '삽입', '연결'];
            best = visible.find(function(b) {
              var t = (b.textContent || '').trim();
              return labels.some(function(l){ return t === l || t.includes(l); });
            });
          }
          if (!best) return { found:false };
          var disabled = !!best.disabled || best.getAttribute('aria-disabled') === 'true' || best.classList.contains('disabled');
          var r = best.getBoundingClientRect();
          return { found:true, disabled: disabled, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message }));
      writeLog('INFO', 'PUBLISH', '제휴 광고 - 확인 버튼 재조회(2차 시도)', JSON.stringify(retryBtnPos));
      if (retryBtnPos && retryBtnPos.found && !retryBtnPos.disabled) {
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: retryBtnPos.x, y: retryBtnPos.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: retryBtnPos.x, y: retryBtnPos.y, button: 'left', clickCount: 1 });
        writeLog('INFO', 'PUBLISH', '제휴 광고 - 확인 재클릭', JSON.stringify(retryBtnPos));
        await sleep(500);
        stillOpen = await popupStillOpen();
        writeLog('INFO', 'PUBLISH', '제휴 광고 - 재클릭 후 팝업 상태 확인', stillOpen ? '아직 열려있음' : '닫힘(정상)');
      } else {
        writeLog('WARN', 'PUBLISH', '제휴 광고 - 확인 버튼 재조회 실패');
      }
    }

    if (stillOpen) {
      writeLog('WARN', 'PUBLISH', '제휴 광고 - 재클릭에도 팝업이 안 닫힘 — 링크 연결 포기, 팝업 강제 닫음(이미지 자체는 정상 삽입됨)');
      await closeLinkPopup();
      return false;
    }
    return true;
  } catch (e) {
    writeLog('WARN', 'PUBLISH', '제휴 광고 - 링크 연결 실패', e.message);
    await closeLinkPopup();
    return false;
  }
}

async function insertLinkCardAtCursor(publishWin, url) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // 링크 연결에 실패했을 때 팝업을 열어둔 채로 두면 이후 본문/이미지/
  // 관련 사이트 삽입이 전부 이 팝업 위에서 진행되며 꼬이는 문제가
  // 2026-07-23 실사용 테스트에서 확인됨 — 실패하는 모든 경로에서 반드시
  // 이 함수로 팝업을 닫고 나가도록 한다.
  const closeLinkPopup = async () => {
    try {
      const closeBtn = await publishWin.webContents.executeJavaScript(`
        (function() {
          var btn = document.querySelector('.se-popup-close-button');
          if (!btn) return null;
          var r = btn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return null;
          return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch(() => null);
      if (closeBtn) {
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: closeBtn.x, y: closeBtn.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: closeBtn.x, y: closeBtn.y, button: 'left', clickCount: 1 });
        writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 팝업 닫기(닫기 버튼)', JSON.stringify(closeBtn));
      } else {
        publishWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        publishWin.webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'Escape' });
        writeLog('WARN', 'PUBLISH', '본문 링크 - 링크 팝업 닫기 버튼 못 찾음, Esc로 대체');
      }
      await sleep(300);
    } catch (e) {
      writeLog('WARN', 'PUBLISH', '본문 링크 - 링크 팝업 닫기 실패', e.message);
    }
  };
  try {
    // 2) 상단 "링크" 버튼 클릭 (사용자가 실제 DOM에서 확인해 알려준 선택자)
    const linkBtnPos = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var btn = document.querySelector('.se-oglink-toolbar-button');
          if (!btn) return { found:false, reason:'btn_not_found' };
          var r = btn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return { found:false, reason:'btn_zero_size' };
          return { found:true, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
      (v) => v && v.found, 4, 300
    );
    writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 버튼 조회', JSON.stringify(linkBtnPos));
    if (!linkBtnPos || !linkBtnPos.found) {
      writeLog('WARN', 'PUBLISH', '본문 링크 - 링크 버튼 못 찾음 — 링크 연결 생략');
      return false;
    }
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: linkBtnPos.x, y: linkBtnPos.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: linkBtnPos.x, y: linkBtnPos.y, button: 'left', clickCount: 1 });
    writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 버튼 클릭', JSON.stringify(linkBtnPos));
    await sleep(600);

    // 3) 팝업의 URL 입력창 탐색 — 사용자가 실제 DOM을 확인해 알려준 정확한
    // 선택자(input.se-popup-oglink-input, 2026-07-23)를 최우선 사용하고,
    // 못 찾으면 기존 범용 탐색으로 폴백.
    const linkInputInfo = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var best = document.querySelector('input.se-popup-oglink-input');
          if (!best) {
            var candidates = Array.from(document.querySelectorAll('input[type="text"], input[type="url"], input:not([type])'));
            var visible = candidates.filter(function(el) {
              var r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            if (!visible.length) return { found:false, reason:'no_visible_input', totalInputs: candidates.length };
            best = visible.find(function(el) {
              var ph = (el.placeholder || '').toLowerCase();
              return ph.includes('http') || ph.includes('url') || ph.includes('링크') || ph.includes('주소');
            }) || visible[0];
          }
          var r = best.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return { found:false, reason:'input_zero_size' };
          return { found:true, x: Math.round(r.left + 20), y: Math.round(r.top + r.height/2), placeholder: best.placeholder || '' };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
      (v) => v && v.found, 5, 300
    );
    writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 입력창 조회', JSON.stringify(linkInputInfo));
    if (!linkInputInfo || !linkInputInfo.found) {
      writeLog('WARN', 'PUBLISH', '본문 링크 - 링크 입력창 못 찾음 — 링크 연결 생략(본문 글 자체는 정상 삽입됨)');
      await closeLinkPopup();
      return false;
    }
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: linkInputInfo.x, y: linkInputInfo.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: linkInputInfo.x, y: linkInputInfo.y, button: 'left', clickCount: 1 });
    await sleep(300);
    clipboard.writeText(url);
    publishWin.webContents.paste();
    await sleep(300);
    writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 주소 입력', url.slice(0, 80));

    // 3.5) 신규(2026-07-23, 사용자 실사용 테스트로 확인된 필수 단계): URL을
    // 붙여넣는 것만으로는 "확인" 버튼이 비활성 상태로 남는다. 입력창 옆
    // 돋보기(검색) 버튼(button.se-popup-oglink-button, data-log="pog.search")을
    // 눌러 링크 미리보기 조회를 실행해야 확인 버튼이 활성화됨.
    const searchBtnPos = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var btn = document.querySelector('button.se-popup-oglink-button');
          if (!btn) return { found:false, reason:'search_btn_not_found' };
          var r = btn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return { found:false, reason:'search_btn_zero_size' };
          return { found:true, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
      (v) => v && v.found, 4, 300
    );
    writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 검색(돋보기) 버튼 조회', JSON.stringify(searchBtnPos));
    if (searchBtnPos && searchBtnPos.found) {
      publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: searchBtnPos.x, y: searchBtnPos.y, button: 'left', clickCount: 1 });
      publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: searchBtnPos.x, y: searchBtnPos.y, button: 'left', clickCount: 1 });
      writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 검색(돋보기) 클릭', JSON.stringify(searchBtnPos));
    } else {
      writeLog('WARN', 'PUBLISH', '본문 링크 - 링크 검색(돋보기) 버튼 못 찾음 — 확인 버튼이 비활성 상태로 남을 수 있음');
    }

    // 미리보기 조회(네트워크 요청)가 끝날 때까지 대기 — 로딩 표시가 사라지거나
    // 미리보기 내용이 채워지면 완료로 판단(최대 약 4초 재시도).
    const previewReady = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var loading = document.querySelector('.se-popup-oglink-loading');
          var loadingVisible = !!(loading && loading.getBoundingClientRect().height > 0 && getComputedStyle(loading).display !== 'none');
          var preview = document.querySelector('.se-popup-oglink-preview');
          var previewHasContent = !!(preview && preview.textContent && preview.textContent.trim().length > 0);
          return { loadingVisible: loadingVisible, previewHasContent: previewHasContent };
        })()
      `).catch((e) => ({ loadingVisible: false, previewHasContent: false, err: e.message })),
      (v) => v && (v.previewHasContent || !v.loadingVisible), 10, 400
    );
    writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 미리보기 로딩 상태', JSON.stringify(previewReady));
    await sleep(300);

    // 4) 확인 버튼 — .se-popup-button-container 내부를 우선 탐색하고,
    // 못 찾으면 기존처럼 라벨 텍스트로 폴백. disabled 상태면(=미리보기가
    // 아직 준비 안 된 경우) 활성화될 때까지 재시도.
    const confirmBtnPos = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
        (function() {
          var container = document.querySelector('.se-popup-button-container');
          var best = null;
          if (container) {
            best = Array.from(container.querySelectorAll('button')).find(function(b) {
              var r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
          }
          if (!best) {
            var btns = Array.from(document.querySelectorAll('button, [role="button"]'));
            var visible = btns.filter(function(b) {
              var r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            var labels = ['확인', '적용', '등록', '삽입', '연결'];
            best = visible.find(function(b) {
              var t = (b.textContent || '').trim();
              return labels.some(function(l){ return t === l || t.includes(l); });
            });
          }
          if (!best) return { found:false, reason:'no_confirm_btn' };
          var disabled = !!best.disabled || best.getAttribute('aria-disabled') === 'true' || best.classList.contains('disabled');
          var r = best.getBoundingClientRect();
          return { found:true, disabled: disabled, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), text: (best.textContent||'').trim() };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
      (v) => v && v.found && !v.disabled, 6, 400
    );
    writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 확인 버튼 조회', JSON.stringify(confirmBtnPos));
    if (!confirmBtnPos || !confirmBtnPos.found || confirmBtnPos.disabled) {
      writeLog('WARN', 'PUBLISH', '본문 링크 - 확인 버튼이 끝내 비활성/미발견 — 링크 연결 포기, 팝업 닫음(본문 글 자체는 정상 삽입됨)');
      await closeLinkPopup();
      return false;
    }
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: confirmBtnPos.x, y: confirmBtnPos.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: confirmBtnPos.x, y: confirmBtnPos.y, button: 'left', clickCount: 1 });
    writeLog('INFO', 'PUBLISH', '본문 링크 - 링크 확인 클릭', JSON.stringify(confirmBtnPos));
    await sleep(400);

    // 4.5) 신규(2026-07-23): 확인 클릭이 "좌표는 정상이고 클릭도 보냈는데
    // 실제로는 팝업이 그대로 열려있던" 실사용 사고가 확인됨(미리보기
    // 이미지가 늦게 로드되며 버튼 위치가 클릭 직전에 미세하게 밀렸을
    // 가능성 등, 정확한 원인은 불확실). 클릭을 보냈다고 바로 성공으로
    // 믿지 말고, 팝업이 실제로 사라졌는지 재확인 → 남아있으면 좌표를
    // 새로 다시 재서 1회 더 클릭 → 그래도 남아있으면 닫기 버튼으로
    // 강제 종료하고 실패 처리(이후 자동화가 팝업 위에서 계속 진행되며
    // 전체가 막히는 사고를 방지).
    const popupStillOpen = async () => publishWin.webContents.executeJavaScript(`
      (function() {
        var el = document.querySelector('.se-popup-oglink-input-holder, .se-popup-close-button');
        if (!el) return false;
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })()
    `).catch(() => false);

    let stillOpen = await popupStillOpen();
    writeLog('INFO', 'PUBLISH', '본문 링크 - 확인 클릭 후 팝업 상태 확인', stillOpen ? '아직 열려있음' : '닫힘(정상)');

    if (stillOpen) {
      // 좌표를 다시 재서 1회 재시도
      const retryBtnPos = await publishWin.webContents.executeJavaScript(`
        (function() {
          var container = document.querySelector('.se-popup-button-container');
          var best = null;
          if (container) {
            best = Array.from(container.querySelectorAll('button')).find(function(b) {
              var r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
          }
          if (!best) {
            var btns = Array.from(document.querySelectorAll('button, [role="button"]'));
            var visible = btns.filter(function(b) {
              var r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            var labels = ['확인', '적용', '등록', '삽입', '연결'];
            best = visible.find(function(b) {
              var t = (b.textContent || '').trim();
              return labels.some(function(l){ return t === l || t.includes(l); });
            });
          }
          if (!best) return { found:false };
          var disabled = !!best.disabled || best.getAttribute('aria-disabled') === 'true' || best.classList.contains('disabled');
          var r = best.getBoundingClientRect();
          return { found:true, disabled: disabled, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch((e) => ({ found:false, reason:'js_err:' + e.message }));
      writeLog('INFO', 'PUBLISH', '본문 링크 - 확인 버튼 재조회(2차 시도)', JSON.stringify(retryBtnPos));
      if (retryBtnPos && retryBtnPos.found && !retryBtnPos.disabled) {
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: retryBtnPos.x, y: retryBtnPos.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: retryBtnPos.x, y: retryBtnPos.y, button: 'left', clickCount: 1 });
        writeLog('INFO', 'PUBLISH', '본문 링크 - 확인 재클릭', JSON.stringify(retryBtnPos));
        await sleep(500);
        stillOpen = await popupStillOpen();
        writeLog('INFO', 'PUBLISH', '본문 링크 - 재클릭 후 팝업 상태 확인', stillOpen ? '아직 열려있음' : '닫힘(정상)');
      } else {
        writeLog('WARN', 'PUBLISH', '본문 링크 - 확인 버튼 재조회 실패');
      }
    }

    if (stillOpen) {
      writeLog('WARN', 'PUBLISH', '본문 링크 - 재클릭에도 팝업이 안 닫힘 — 링크 연결 포기, 팝업 강제 닫음(본문 글 자체는 정상 삽입됨)');
      await closeLinkPopup();
      return false;
    }

    // 5) 가운데 정렬(2026-10-01 추가, 사용자 요청 — 삽입된 카드가 기본값인
    // 좌측 정렬로 남는 문제 수정). 이미지 가운데 정렬(insertImgSection)에서
    // 검증된 "요소 선택 → .se-context-toolbar-cycle-toggle-container
    // [data-name="align"] 토글 버튼 클릭" 방식을 재사용하되, 네이버 에디터
    // 내부의 정확한 카드 섹션 클래스명을 추측하지 않고 방금 삽입한 URL과
    // 일치하는 <a href>를 역으로 찾아 그 카드(가장 가까운 se-component/
    // se-section-* 조상)를 특정한다. 실패해도 치명적이지 않도록(좌측
    // 정렬로만 남음, 본문 글 자체는 이미 정상 삽입된 상태) 보수적으로
    // 설계 — 이미지 쪽처럼 misclick으로 엉뚱한 팝업(지도 등)이 뜨면 자동
    // 복구하되, 클릭 반영을 맹목적으로 재시도하지는 않는다(cycle 토글이라
    // 잘못 재시도하면 우측 정렬로 넘어갈 위험이 있음 — 1회만 안전하게
    // 시도하고, 실패 시 다음 테스트 발행 로그로 원인 확인 후 보강 예정).
    try {
      // 2026-10-01 2차 수정: 1차(URL href 역추적) 방식이 실사용 테스트에서
      // anchor_not_found로 매번 실패함(사용자 로그로 확인) — 편집 중인
      // SE3 화면에서는 이 카드가 실제 <a href="URL"> 형태로 렌더링되지
      // 않는 것으로 추정됨. URL 매칭 대신, 우리가 직접 통제하는 삽입 순서
      // (본문 → <hr> → [커서 위치에 카드 삽입])를 이용해 "방금 삽입한
      // <hr> 바로 다음에 오는, 보이는(텍스트/이미지/링크를 포함한) 첫
      // 형제 요소"를 카드로 간주하는 방식으로 교체. 네이버 에디터 내부의
      // 카드 전용 클래스명을 전혀 몰라도 되는 더 안전한 방식.
      // 2026-10-01 3차 수정: 2차(hr의 "형제" 요소 탐색) 방식이 실사용
      // 테스트에서 엉뚱한 요소(cls:"se-canvas-bottom" — 에디터 캔버스
      // 맨 아래의 여백/스페이서로 추정)를 카드로 잘못 인식함(사용자 로그로
      // 확인). 원인은 두 가지로 추정: (1) hr 조상 탐색이 실제로 se-component/
      // se-section- 클래스를 못 찾았는데도 그냥 6단계 조상을 그대로 쓴 버그
      // (매칭 여부를 검증하지 않았음), (2)애초에 새 카드가 hr과 "같은
      // 레벨의 형제"로 삽입되지 않고 다른 위치(예: hr 다음 빈 문단 컴포넌트
      // 내부)에 중첩되어 들어갔을 가능성 — 즉 "형제" 가정 자체가 구조에
      // 안 맞을 수 있음. 그래서 "형제" 레벨 탐색 대신, hr 이후의 모든
      // 요소를 문서 순서대로 훑어(querySelectorAll('*')은 document order
      // 보장) 그중 "카드처럼 보이는"(이미지를 포함하고 텍스트가 있는, 또는
      // 최소한 텍스트가 꽤 있는) 가장 먼저 나오는 요소를 카드로 간주하는
      // 더 구조-불가지론적인 방식으로 교체. 알려진 스페이서/placeholder
      // 패턴은 명시적으로 제외. 성공/실패 여부와 무관하게 후보 목록을
      // 항상 로그에 남겨, 혹시 이번에도 틀리면 다음 로그만으로 확정 가능.
      const findCardAnchorJs = (extra) => `
        (function() {
          try {
            var root = document.querySelector('.se-main-container') || document.body;
            var hrs = root.querySelectorAll('hr');
            if (!hrs.length) return { found:false, reason:'hr_not_found' };
            var lastHr = hrs[hrs.length - 1];
            var all = root.querySelectorAll('*');
            var hrIndex = -1;
            for (var ai = 0; ai < all.length; ai++) { if (all[ai] === lastHr) { hrIndex = ai; break; } }
            if (hrIndex === -1) return { found:false, reason:'hr_index_not_found' };
            var DENY = /se-canvas-bottom|se-help|se-placeholder|se-dummy|se-scroll-spacer/i;
            var candidates = [];
            var section = null;
            var scanEnd = Math.min(all.length, hrIndex + 60);
            for (var bi = hrIndex + 1; bi < scanEnd; bi++) {
              var node = all[bi];
              var cls = (node.className || '').toString();
              if (DENY.test(cls)) continue;
              var r = node.getBoundingClientRect();
              if (r.width < 20 || r.height < 20) continue;
              var txt = (node.textContent || '').trim();
              var hasImg = !!node.querySelector('img');
              if (candidates.length < 20) {
                candidates.push({ idx: bi - hrIndex, tag: node.tagName, cls: cls.slice(0, 100), w: Math.round(r.width), h: Math.round(r.height), textLen: txt.length, hasImg: hasImg, textSnippet: txt.slice(0, 60) });
              }
              if (!section && hasImg && txt.length > 5) { section = node; break; }
            }
            if (!section) {
              for (var bj = hrIndex + 1; bj < scanEnd; bj++) {
                var node2 = all[bj];
                var cls2 = (node2.className || '').toString();
                if (DENY.test(cls2)) continue;
                var r2 = node2.getBoundingClientRect();
                if (r2.width < 20 || r2.height < 20) continue;
                var txt2 = (node2.textContent || '').trim();
                if (txt2.length > 10) { section = node2; break; }
              }
            }
            if (!section) {
              return { found:false, reason:'card_not_found_after_hr', candidates: candidates };
            }
            ${extra}
          } catch (e) {
            return { found:false, reason:'js_err:' + e.message };
          }
        })()
      `;

      const cardScroll = await retryUntilFound(
        () => publishWin.webContents.executeJavaScript(findCardAnchorJs(`
            section.scrollIntoView({ block:'center', inline:'nearest', behavior:'instant' });
            return { found:true, cls: (section.className || '').toString().slice(0, 80), tag: section.tagName, candidates: candidates };
        `)).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
        (v) => v && v.found, 5, 400
      );
      writeLog('INFO', 'PUBLISH', '본문 링크 - 카드 요소 탐색/스크롤', JSON.stringify(cardScroll));

      if (cardScroll && cardScroll.found) {
        await sleep(500);

        const cardClickPos = await retryUntilFound(
          () => publishWin.webContents.executeJavaScript(findCardAnchorJs(`
              var r = section.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return { found:false, reason:'zero_size' };
              var x = Math.round(r.left + r.width / 2);
              var y = Math.round(r.top + Math.min(r.height / 2, 40));
              var hit = document.elementFromPoint(x, y);
              var safe = !!(hit && (hit === section || section.contains(hit)));
              return { found:true, x:x, y:y, safe:safe, hitTag: hit ? hit.tagName : null };
          `)).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
          (v) => v && v.found, 3, 300
        );
        writeLog('INFO', 'PUBLISH', '본문 링크 - 카드 선택 클릭 좌표', JSON.stringify(cardClickPos));

        if (cardClickPos && cardClickPos.found && cardClickPos.safe) {
          publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: cardClickPos.x, y: cardClickPos.y, button: 'left', clickCount: 1 });
          publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: cardClickPos.x, y: cardClickPos.y, button: 'left', clickCount: 1 });
          writeLog('INFO', 'PUBLISH', '본문 링크 - 카드 클릭(선택)', JSON.stringify(cardClickPos));
          await sleep(400);

          const alignBtnPos = await retryUntilFound(
            () => publishWin.webContents.executeJavaScript(`
              (function() {
                var container = document.querySelector('.se-context-toolbar-cycle-toggle-container[data-name="align"]');
                if (!container) return { found:false, reason:'container_not_found' };
                var btn = Array.from(container.querySelectorAll('button')).find(function(b) {
                  var r = b.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                if (!btn) return { found:false, reason:'no_visible_button' };
                var r = btn.getBoundingClientRect();
                var x = Math.round(r.left + r.width/2);
                var y = Math.round(r.top + r.height/2);
                var hit = document.elementFromPoint(x, y);
                var safe = !!(hit && (hit === btn || btn.contains(hit) || (hit.closest && hit.closest('button') === btn)));
                return { found:true, x:x, y:y, safe:safe, hitTag: hit ? hit.tagName : null, hitClass: hit ? (hit.className || '').toString().slice(0, 80) : null };
              })()
            `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
            (v) => v && v.found, 5, 400
          );
          writeLog('INFO', 'PUBLISH', '본문 링크 - 카드 정렬 버튼 조회', JSON.stringify(alignBtnPos));

          // 2026-10-01 추가: 본문 이미지 가운데 정렬(insertImgSection)에서
          // 이미 실사용 테스트로 검증된 benignMiss 예외를 재사용. elementFromPoint
          // 안전검증에서 "SPAN.se-toolbar-icon"(버튼 안의 아이콘 글자일 뿐,
          // 장소/링크 등 위험한 다른 버튼이 아님)에 걸린 경우에 한해서만
          // 좌표를 믿고 클릭을 강행한다 — 그 외의(진짜 위험할 수 있는) 장애물은
          // 여전히 클릭을 막는다.
          const benignMiss = !!(alignBtnPos && alignBtnPos.found && !alignBtnPos.safe
            && alignBtnPos.hitTag === 'SPAN' && alignBtnPos.hitClass === 'se-toolbar-icon');

          if (alignBtnPos && alignBtnPos.found && (alignBtnPos.safe || benignMiss)) {
            if (benignMiss) {
              writeLog('WARN', 'PUBLISH', '본문 링크 - 정렬 버튼 안전 확인 실패했으나 위험하지 않은 장애물(아이콘)로 판단 — 클릭 강행', JSON.stringify(alignBtnPos));
            }
            publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: alignBtnPos.x, y: alignBtnPos.y, button: 'left', clickCount: 1 });
            publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: alignBtnPos.x, y: alignBtnPos.y, button: 'left', clickCount: 1 });
            writeLog('INFO', 'PUBLISH', '본문 링크 - 카드 가운데 정렬 클릭', JSON.stringify(alignBtnPos));
            await sleep(400);

            // misclick으로 엉뚱한 팝업(지도 등)이 열렸다면 자동 복구
            const popupAfterAlign = await publishWin.webContents.executeJavaScript(`
              (function() {
                var btn = document.querySelector('.se-popup-close-button');
                if (!btn) return { found:false };
                var r = btn.getBoundingClientRect();
                return { found: r.width > 0 && r.height > 0 };
              })()
            `).catch(() => ({ found:false }));
            if (popupAfterAlign && popupAfterAlign.found) {
              writeLog('WARN', 'PUBLISH', '본문 링크 - 정렬 클릭 후 예상치 못한 팝업 감지 — 자동으로 닫음');
              await publishWin.webContents.executeJavaScript(`
                (function() { var btn = document.querySelector('.se-popup-close-button'); if (btn) btn.click(); })()
              `).catch(() => {});
              await sleep(300);
            }
          } else {
            writeLog('WARN', 'PUBLISH', '본문 링크 - 카드 정렬 버튼 안전 위치 확보 실패 — 좌측 정렬 상태로 유지됨', JSON.stringify(alignBtnPos));
          }

          // 정렬 처리 후 카드 선택 해제(다음 본문 붙여넣기가 선택 상태
          // 위에서 엉뚱하게 반영되는 것을 방지) — Escape로 안전하게 해제.
          publishWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
          publishWin.webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'Escape' });
          await sleep(150);
        } else {
          writeLog('WARN', 'PUBLISH', '본문 링크 - 카드 선택 좌표 확보 실패 — 좌측 정렬 상태로 유지됨(본문 글 자체는 정상 삽입됨)', JSON.stringify(cardClickPos));
        }
      } else {
        writeLog('WARN', 'PUBLISH', '본문 링크 - 삽입된 카드 요소를 못 찾음 — 가운데 정렬 생략(본문 글 자체는 정상 삽입됨)');
      }
    } catch (e) {
      writeLog('WARN', 'PUBLISH', '본문 링크 - 가운데 정렬 처리 중 예외(무시, 본문 글 자체는 정상 삽입됨)', e.message);
    }

    return true;
  } catch (e) {
    writeLog('WARN', 'PUBLISH', '본문 링크 - 링크 연결 실패', e.message);
    await closeLinkPopup();
    return false;
  }
}


async function publishToNaver({ accountId, postId, title, thumbText = null, content, hashtags, images, category, visibility, autoThumbnail, headless = true, reserveAt = null, preGeneratedThumbPath = null, forcedStyleIndex = null, forcedLayoutId = null, thumbBgUrl = null, testMode = false, bonusPoints = null, reviewProductName = null }) {
  // 2026-07-24 신규: 테스트 모드(개발자 전용) — 실제 발행 버튼 클릭 직전까지만
  // 자동화를 수행하고 멈춘다. 실제 SE3 붙여넣기 결과를 검사(DevTools)로 그대로
  // 확인할 수 있으면서도 실제로는 아무것도 게시되지 않아 삭제할 필요가 없고
  // 계정에도 영향이 없다. 테스트 모드는 항상 창을 보이게 강제한다(검사 필요).
  const effectiveHeadless = testMode ? false : headless;
  // reserveAt: 'YYYY-MM-DDTHH:MM' 형식이 오면, 즉시발행과 동일하게 전체 자동화를
  // 수행하되 최종 발행 직전 네이버 자체 "예약" 기능으로 등록한다(2026-07-03).
  // 이렇게 하면 앱/PC가 꺼져 있어도 네이버 서버가 예약 시각에 알아서 발행한다.
  // 전체 선택 단축키는 OS마다 다름(macOS: Cmd/meta, Windows/Linux: Ctrl) —
  // Electron sendInputEvent의 modifiers 값도 그에 맞춰야 실제로 동작함.
  // (2026-07-02: 'ctrl' 고정 사용 시 macOS에서 아무것도 선택되지 않는 버그 확인)
  const SELECT_ALL_MOD = process.platform === 'darwin' ? 'meta' : 'ctrl';

  // content.links 기본값
  if (!Array.isArray(content.links)) content.links = [];
  const { getDB } = require('./src/db');
  const db = getDB();

  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account?.cookies_encrypted) throw new Error('계정 정보를 찾을 수 없습니다');

  const cookies = JSON.parse(decrypt(account.cookies_encrypted) || '[]');
  let naverId = account.naver_id;

  // 독립 파티션 세션 생성 (발행마다 격리)
  const partition = `noinit:publish-${postId || Date.now()}`;
  const ses = electronSession.fromPartition(partition);

  // 쿠키 주입
  for (const cookie of cookies) {
    try {
      const urlBase = cookie.domain?.startsWith('.')
        ? `https://www${cookie.domain}`
        : `https://${cookie.domain || 'naver.com'}`;
      await ses.cookies.set({
        url: urlBase,
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || '/',
        secure: !!cookie.secure,
        httpOnly: !!cookie.httpOnly,
        expirationDate: cookie.expirationDate,
      });
    } catch { /* 개별 쿠키 오류 무시 */ }
  }

  // ── 실제 네이버 ID 실시간 추출 ────────────────────────────────
  // 저장된 ID가 임시값이거나 없으면 쿠키 세션으로 직접 확인
  const needsIdRefresh = !naverId || naverId.startsWith('naver_') || !isValidNaverId(naverId);
  if (needsIdRefresh) {
    writeLog('INFO', 'PUBLISH', '저장 ID 불량 — 실시간 ID 추출 시도', naverId || 'none');
    const extracted = await extractIdViaNetRedirect(ses);
    if (extracted) {
      naverId = extracted;
      db.prepare('UPDATE accounts SET naver_id = ? WHERE id = ?').run(naverId, accountId);
      writeLog('INFO', 'PUBLISH', '실시간 ID 추출 성공 → DB 업데이트', naverId);
    }
  }

  // 발행 창 생성 (headless=true → 백그라운드, false → 사용자에게 표시)
  // 2026-07-16 추가: backgroundThrottling: false — Electron은 show:false인
  // 창을 기본적으로 "백그라운드 탭"처럼 취급해 렌더링/타이머를 억제하고
  // document.hidden=true로 인식되게 한다. 완전자동 루프(headless:true)에서
  // 본문 편집 영역(SE3 body)·공개설정 라디오·썸네일 정렬 버튼 등이 재시도
  // 시간을 늘려도 계속 못 찾던 문제가, 네이버 에디터가 이런 무거운 구성
  // 요소를 "페이지가 보일 때만" 지연 초기화하기 때문일 가능성이 높다고
  // 보고 이 옵션을 끔(반면 제목 입력처럼 가벼운 요소는 계속 정상 동작했음
  // — 지연 초기화 여부의 차이로 설명됨). 수동/반자동(headless:false)
  // 발행에는 원래 영향 없던 부분이라 변화가 없다.
  // [진단 마커 2026-07-16] publishToNaver에 실제로 전달된 headless 값 확인
  writeLog('INFO', 'PUBLISH', '[진단] publishWin 생성 직전 headless 값', JSON.stringify({ headless: effectiveHeadless, testMode, willShow: !effectiveHeadless }));

  const publishWin = new BrowserWindow({
    width: 1300,
    height: 860,
    title: testMode ? `[테스트] 네이버 블로그 발행 — ${title}` : `네이버 블로그 발행 — ${title}`,
    show: !effectiveHeadless,
    webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false },
  });
  publishWin.setMenuBarVisibility(false);

  // 닫기 버튼으로 즉시 종료 (Naver SE3의 beforeunload 무시)
  publishWin.webContents.on('will-prevent-unload', (e) => e.preventDefault());

  // 여전히 ID를 모르면 로그인 상태로 my.naver 경유 — 리다이렉트에서 ID 캡처
  let writeUrl;
  if (naverId && !naverId.startsWith('naver_') && isValidNaverId(naverId)) {
    writeUrl = `https://blog.naver.com/PostWriteForm.naver?blogId=${naverId}`;
  } else {
    // 마지막 수단: blogId 없이 접속 → Naver가 로그인 세션으로 자동 라우팅
    writeUrl = 'https://blog.naver.com/PostWriteForm.naver';
    writeLog('WARN', 'PUBLISH', 'blogId 없이 글쓰기 폼 접속 시도');
  }

  // 리다이렉트 감지 → 실제 blogId 포착 + DB 갱신
  // ※ 경로 세그먼트 방식 제거 — PostView.naver 등 페이지명을 ID로 오인하는 버그 방지
  // ※ 유효 ID가 이미 확보된 경우 잠금(idLocked)으로 이후 덮어쓰기 차단
  let idLocked = !!(naverId && !naverId.startsWith('naver_') && isValidNaverId(naverId) && !naverId.includes('View') && !naverId.includes('Form') && !naverId.includes('List'));
  publishWin.webContents.on('did-navigate', (_, url) => {
    if (idLocked) return;
    // blogId= 쿼리 파라미터에서만 추출 (경로 세그먼트는 페이지명과 혼동 위험)
    const qm = url.match(/[?&]blogId=([a-zA-Z0-9][a-zA-Z0-9_]{2,19})(?:[&?#]|$)/i);
    if (qm) {
      const detectedId = qm[1].toLowerCase();
      if (isValidNaverId(detectedId) && !detectedId.startsWith('naver_')) {
        idLocked = true;  // 이후 추가 덮어쓰기 차단
        if (detectedId !== naverId) {
          naverId = detectedId;
          db.prepare('UPDATE accounts SET naver_id = ? WHERE id = ?').run(naverId, accountId);
          writeLog('INFO', 'PUBLISH', '리다이렉트에서 blogId 감지 → DB 업데이트', naverId);
        } else {
          writeLog('INFO', 'PUBLISH', '리다이렉트 blogId 확인 (변경 없음)', naverId);
        }
      }
    }
  });

  await publishWin.loadURL(writeUrl);

  // ### 마크다운 헤더 제거 (SE3에는 plain text로 입력)
  const stripMd = (text) => (text || '')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/`(.+?)`/g, '$1');

  const tagList = (Array.isArray(hashtags) ? hashtags : [])
    .map(t => t.startsWith('#') ? t.slice(1) : t);  // SE3는 # 없이 입력

  // ── SE3 에디터 준비 대기 (최대 25초 폴링) ───────────────────
  writeLog('INFO', 'PUBLISH', 'SE3 에디터 초기화 대기 시작');
  await new Promise((resolve) => {
    let attempts = 0;
    const iv = setInterval(async () => {
      attempts++;
      if (publishWin.isDestroyed()) { clearInterval(iv); resolve(); return; }
      try {
        const ready = await publishWin.webContents.executeJavaScript(`
          !!(document.querySelector('.se-title-input') && document.querySelector('.se-main-container'))
        `);
        if (ready) { clearInterval(iv); resolve(); return; }
      } catch { /* 로딩 중 오류 무시 */ }
      if (attempts >= 50) { clearInterval(iv); resolve(); }
    }, 500);
  });
  if (publishWin.isDestroyed()) { writeLog('WARN', 'PUBLISH', '발행 창이 닫힘'); return { success: true }; }
  writeLog('INFO', 'PUBLISH', 'SE3 에디터 준비 완료 — 주입 시작');
  await new Promise(r => setTimeout(r, 800));

  // ── "작성 중인 글이 있습니다" 팝업 처리 (2026-07-16 추가) ──────
  // 이전 발행 시도가 어떤 이유로 중단되면 네이버 쪽에 임시저장된 초안이
  // 남아, 다음 발행 시작 시 이 팝업이 뜨며 실제 에디터를 완전히 가린다.
  // 프로그램은 이 팝업 존재를 몰라 그 뒤로도 계속 붙여넣기/클릭을
  // "시도"만 하고, 실제로는 팝업에 막혀 아무 것도 반영되지 않는데도
  // 최종 발행 버튼 클릭만 성공하면 "발행 완료"로 보고되는 문제가 실사용
  // 중 확인됨(2026-07-16, 화면 직접 확인으로 원인 특정). 여기서 이
  // 팝업을 감지해 "취소"(이어서 작성하지 않고 새로 시작)를 눌러 제거한
  // 뒤 이후 로직을 진행한다.
  for (let popupCheck = 0; popupCheck < 3; popupCheck++) {
    const cancelPos = await publishWin.webContents.executeJavaScript(`
      (function() {
        // 팝업 안내 문구를 가진, 자식 요소가 없는(=텍스트 노드만 있는) 요소로 팝업 존재 확인
        var popupTextEl = Array.from(document.querySelectorAll('*')).find(function(el) {
          return el.children.length === 0 && (el.textContent||'').trim() === '작성 중인 글이 있습니다.';
        });
        if (!popupTextEl) return null;
        // 그 요소에서 위로 올라가며(최대 8단계) 같은 팝업 안의 '취소' 버튼을 찾음
        var container = popupTextEl;
        for (var i = 0; i < 8 && container; i++) {
          var cancelBtn = Array.from(container.querySelectorAll('button, [role="button"]')).find(function(b) {
            return (b.textContent||'').trim() === '취소';
          });
          if (cancelBtn) {
            var r = cancelBtn.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
            }
          }
          container = container.parentElement;
        }
        return null;
      })()
    `).catch(() => null);

    if (!cancelPos) {
      if (popupCheck === 0) { await new Promise(r => setTimeout(r, 300)); continue; }
      break; // 팝업 없음 — 정상 케이스, 조용히 진행
    }

    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: cancelPos.x, y: cancelPos.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: cancelPos.x, y: cancelPos.y, button: 'left', clickCount: 1 });
    writeLog('WARN', 'PUBLISH', '이어작성 팝업 감지 — 취소 클릭', `x=${cancelPos.x} y=${cancelPos.y}`);
    await new Promise(r => setTimeout(r, 500));
    break;
  }

  // ── 도움말 패널 닫기 (show:false 창 호환 — reactFiber + DOM 숨김) ──
  const closeHelpPanel = async () => {
    return publishWin.webContents.executeJavaScript(`
      (function() {
        function reactClick(el) {
          var key = Object.keys(el).find(function(k){
            return k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance');
          });
          if (!key) return false;
          var fiber = el[key];
          while (fiber) {
            if (fiber.memoizedProps && fiber.memoizedProps.onClick) {
              try { fiber.memoizedProps.onClick({ preventDefault:function(){}, stopPropagation:function(){} }); return true; } catch(e) {}
            }
            fiber = fiber.return;
          }
          return false;
        }

        // 1순위: 패널 자체 CSS 숨김 (가장 확실)
        var panelSels = [
          '.se-help-panel','[class*="helpPanel"]','[class*="help-panel"]',
          '[class*="HelpPanel"]','[class*="tutorial"]','[class*="guide-panel"]',
        ];
        for (var i = 0; i < panelSels.length; i++) {
          var panel = document.querySelector(panelSels[i]);
          if (panel && panel.offsetParent !== null) {
            panel.style.display = 'none';
            panel.style.visibility = 'hidden';
            return 'panel_hidden:' + panelSels[i];
          }
        }

        var allBtns = Array.from(document.querySelectorAll('button,[role="button"]'));

        // 2순위: 텍스트 기반
        var byText = allBtns.find(function(b) {
          var t = (b.textContent||'').trim();
          return (t==='닫기'||t==='확인'||t==='시작하기'||t==='×'||t==='X') && b.offsetParent!==null;
        });
        if (byText) { reactClick(byText) || byText.click(); return 'closed_text:' + (byText.textContent||'').trim(); }

        // 3순위: aria-label
        var byAria = allBtns.find(function(b) {
          var lbl = (b.getAttribute('aria-label')||'').toLowerCase();
          return (lbl==='닫기'||lbl==='close') && b.offsetParent!==null;
        });
        if (byAria) { reactClick(byAria) || byAria.click(); return 'closed_aria'; }

        // 4순위: 클래스 기반 셀렉터
        var closeSels = [
          '.se-help-panel .se-close-btn','.se-help-panel button',
          '[class*="help"] button[class*="close"]','[class*="help"] button',
          '[class*="guide"] button','.se-popup-button-close',
        ];
        for (var j = 0; j < closeSels.length; j++) {
          var el = document.querySelector(closeSels[j]);
          if (el && el.offsetParent !== null) { reactClick(el) || el.click(); return 'closed_sel:' + closeSels[j]; }
        }

        // 5순위: SVG 전용 버튼 (우측 패널 영역)
        var svgBtns = allBtns.filter(function(b) {
          var r = b.getBoundingClientRect();
          return !!b.querySelector('svg') && (b.textContent||'').trim().length === 0
            && r.width > 0 && r.height > 0 && r.left > 700;
        });
        if (svgBtns.length > 0) {
          svgBtns.sort(function(a,b){ return b.getBoundingClientRect().left - a.getBoundingClientRect().left; });
          var btn = svgBtns[0]; var r = btn.getBoundingClientRect();
          reactClick(btn) || btn.click();
          return 'closed_svg:x' + Math.round(r.left) + 'y' + Math.round(r.top);
        }

        var dbg = allBtns.slice(0,6).map(function(b){
          var r = b.getBoundingClientRect();
          return (b.className||'').slice(0,12) + '|' + (b.textContent||'').trim().slice(0,5) + '|x' + Math.round(r.left);
        }).join(' ');
        return 'not_found|' + dbg;
      })()
    `).catch(() => 'err');
  };

  // 에디터 로드 후 1.5초 대기 후 닫기 시도 (패널 늦게 렌더링됨)
  await new Promise(r => setTimeout(r, 1500));
  for (let hi = 0; hi < 4; hi++) {
    const helpResult = await closeHelpPanel();
    writeLog('INFO', 'PUBLISH', '도움말 닫기 시도' + (hi+1), String(helpResult).slice(0, 200));
    if (typeof helpResult === 'string' && (helpResult.startsWith('closed') || helpResult.startsWith('panel_hidden'))) break;
    await new Promise(r => setTimeout(r, 1000));
  }

  // ── 전체 글감 패널 접기 (2026-07-15 추가) ──────────────────
  // [진단 마커 2026-07-15] 이 블록 진입 자체를 확실히 찍기 위한 로그.
  // 원인 확인 후 제거 예정.
  writeLog('INFO', 'PUBLISH', '[진단] 접기 단계 진입');
  // 네이버가 에디터 하단에 '전체 글감' 검색 툴바(se-flayer-unified-toolbar)를
  // 추가한 뒤로, 이 패널이 펼쳐진 상태로 남아있으면 이후 태그 입력 단계의
  // 폴백 매칭을 오염시키는 문제가 발견됨(사용자 실사용 테스트, 2026-07-15).
  // 도움말 닫기 직후, 다른 DOM 조작을 하기 전에 우측 끝 '접기' 버튼
  // (aria-label="접기", data-log="matuni.fold")을 눌러 항상 접어둔 상태로
  // 진행한다.
  const foldMaterialPanel = await retryUntilFound(
    () => publishWin.webContents.executeJavaScript(`
      (function() {
        var btn = document.querySelector('button[data-log="matuni.fold"]')
          || document.querySelector('button.se-flayer-unified-fold-button[aria-label="접기"]')
          || Array.from(document.querySelectorAll('button[aria-label="접기"]')).find(function(b){ return b.offsetParent !== null; });
        if (!btn) return null;
        var r = btn.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return null;
        return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
      })()
    `).catch(() => null),
    (v) => !!v,
    4, 400
  );
  // [진단 마커 2026-07-15] retryUntilFound를 빠져나온 직후 — 결과값 자체를 그대로 찍음.
  writeLog('INFO', 'PUBLISH', '[진단] 접기 결과 수신', JSON.stringify(foldMaterialPanel));
  if (foldMaterialPanel) {
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: foldMaterialPanel.x, y: foldMaterialPanel.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: foldMaterialPanel.x, y: foldMaterialPanel.y, button: 'left', clickCount: 1 });
    writeLog('INFO', 'PUBLISH', '전체 글감 패널 접기', `x=${foldMaterialPanel.x} y=${foldMaterialPanel.y}`);
    await new Promise(r => setTimeout(r, 500));
  } else {
    writeLog('WARN', 'PUBLISH', '전체 글감 접기 버튼 못 찾음 — 건너뜀 (없는 계정/버전일 수 있음)');
  }

  // ── DOM 전체 스냅샷 (디버그) ────────────────────────────────
  const snap = await publishWin.webContents.executeJavaScript(`
    (function() {
      var info = [];
      // contenteditable 요소
      document.querySelectorAll('[contenteditable]').forEach(function(el, i) {
        var r = el.getBoundingClientRect();
        info.push('CE['+i+'] cls='+el.className+' tag='+el.tagName+' y='+Math.round(r.top));
      });
      // iframe
      document.querySelectorAll('iframe').forEach(function(fr, i) {
        info.push('IFRAME['+i+'] id='+fr.id+' src='+fr.src.slice(0,50));
      });
      // SE 관련 클래스
      ['se-main-container','se-wrap','se-editor','smartEditor','se2_inputarea'].forEach(function(c) {
        var el = document.querySelector('.'+c) || document.querySelector('#'+c);
        info.push(c+':'+(el?'FOUND':'NF'));
      });
      return info.join(' | ');
    })()
  `).catch(() => 'snap_error');
  writeLog('INFO', 'PUBLISH', 'DOM 스냅샷', snap);

  // ── ① 제목 입력 ─────────────────────────────────────────────
  // .se-title-text 는 이전 테스트에서 OK 확인
  const titleSels = [
    '.se-title-input [contenteditable="true"]',
    '.se-title-input [contenteditable]',
    '.se-title-text',
    'h2[contenteditable]',
    '[contenteditable]',  // 마지막 수단: 첫 번째 contenteditable
  ];
  let titleRect = null;
  for (const sel of titleSels) {
    const res = await publishWin.webContents.executeJavaScript(`
      (function() {
        var el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return null;
        var r = el.getBoundingClientRect();
        return { x: Math.round(r.left + 40), y: Math.round(r.top + r.height/2 + 5) };
      })()
    `).catch(() => null);
    if (res) { titleRect = res; writeLog('INFO', 'PUBLISH', '제목 셀렉터 OK', sel); break; }
  }

  if (titleRect) {
    // 실제 마우스 클릭으로 제목 영역 활성화
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: titleRect.x, y: titleRect.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: titleRect.x, y: titleRect.y, button: 'left', clickCount: 1 });
    await new Promise(r => setTimeout(r, 400));
    // 전체 선택(플랫폼별 Cmd/Ctrl+A) 후 붙여넣기
    publishWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: [SELECT_ALL_MOD] });
    publishWin.webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'A', modifiers: [SELECT_ALL_MOD] });
    await new Promise(r => setTimeout(r, 100));
    clipboard.writeText(title);
    publishWin.webContents.paste();
    writeLog('INFO', 'PUBLISH', '제목 paste 완료');
    await new Promise(r => setTimeout(r, 600));
  } else {
    writeLog('WARN', 'PUBLISH', '제목 요소 좌표 획득 실패');
  }

  // ── ② 본문 입력 — 도입부 → 이미지1 → 본문(대분류1 도입) → 이미지2 →
  //    본문(중분류1) → 이미지3 → 본문(중분류2) → 이미지4 → 본문(대분류2) →
  //    이미지5 → 마무리 (2026-07-07: 이미지 3장→5장 확대) ─────────────
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const imgs = Array.isArray(images) ? images : [];

  // 2026-08-04 신규: 보너스 이미지(추가 5슬롯, imgs[5]~imgs[9]) — 기존 5곳
  // (imgs[0]~imgs[4])의 삽입 위치·순서는 절대 변경하지 않고, 그 중 일부
  // 지점에만 바로 뒤에 이미지를 한 장 더 붙인다. bonusPoints는 프론트
  // "글 생성" 화면에서 사용자가 더블클릭으로 직접 고른 지점(0~4) 배열을
  // 그대로 전달하거나, 고른 게 없으면 프론트가 1~5개를 무작위로 골라
  // 전달한다. bonusPoints가 아예 안 넘어온 경우(자동화 루프·예약 발행
  // 재실행 등 프론트 UI가 없는 경로)는 여기서 자체적으로 1~5개 지점을
  // 무작위로 고른다 — 어떤 경로로 발행되든 항상 결정되도록 하는 안전망.
  // 2026-09-13 변경: "개수를 1~5 중 균등 추첨 → 그 개수만큼 무작위로 고름"
  // 방식은 슬롯 5개가 한 덩어리로 묶여 있어(개수 자체가 20%씩 균등) 실사용
  // 체감상 "대부분 4~5장이 들어가다가 가끔 뚝 떨어진다"는 인상을 줌.
  // 사용자 요청으로 5개 슬롯이 각각 독립적으로 75% 확률로 포함되도록 변경
  // (평균 3.75장, 기존보다 더 촘촘하고 자연스러운 분포). 5개 모두 제외되는
  // 극희박한 경우(0.25^5 ≈ 0.1%)에 대비해 안전장치로 최소 1장은 무작위로
  // 강제 포함한다.
  const BONUS_SLOT_INCLUDE_RATE = 0.75;
  const pickRandomBonusPoints = () => {
    const pts = [0, 1, 2, 3, 4].filter(() => Math.random() < BONUS_SLOT_INCLUDE_RATE);
    if (pts.length === 0) pts.push(Math.floor(Math.random() * 5));
    return pts;
  };
  const bonusSet = new Set(Array.isArray(bonusPoints) ? bonusPoints : pickRandomBonusPoints());

  // 폰트 설정 읽기
  const editorFont = (getStore().get('settings.editorFont', '') || '').trim();

  // 본문 영역 포커스는 pasteHtml 내부 focusBodyEditor()에서 JS로 처리
  await sleep(300);

  // 헬퍼: 본문 contenteditable 포커스 (JS 직접 — 헤드리스 창 대응)
  const focusBodyEditor = async () => {
    // 2026-07-13: 다른 PC에서 SE3 렌더링이 늦어 요소가 아직 없을 때를
    // 대비해 재시도 — 첫 시도에 찾으면 지금까지와 완전히 동일하게 즉시 반환됨.
    // 2026-07-16: 완전자동 루프로 계정을 연달아 처리할 때(대기 0분) 이
    // 단계만 유독 재시도 예산이 짧아(기존 6회×350ms≈2.1초) 다른 단계
    // (태그 입력 8회×500ms≈4초)보다 렌더링 지연에 더 취약했던 것으로
    // 보여 예산을 늘림. 이 단계는 본문 전체 구간(도입부~마무리)마다
    // 반복 호출되는 핵심 경로라 실패 시 영향이 가장 크다.
    return retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
      (function() {
        // SE3 본문 영역: title 제외한 contenteditable 중 가장 큰 것
        var candidates = Array.from(document.querySelectorAll('[contenteditable]'));
        var body = null;
        var maxArea = 0;
        for (var i = 0; i < candidates.length; i++) {
          var el = candidates[i];
          var cls = (el.className || '').toLowerCase();
          // title 계열 제외
          if (cls.includes('title') || cls.includes('subject')) continue;
          var r = el.getBoundingClientRect();
          if (r.height < 50) continue; // 너무 작은 요소 제외
          var area = r.width * r.height;
          if (area > maxArea) { maxArea = area; body = el; }
        }
        if (body) {
          body.focus();
          // 커서를 끝으로 이동
          try {
            var sel = window.getSelection();
            var range = document.createRange();
            range.selectNodeContents(body);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          } catch(e) {}
          return 'se3_focused:' + (body.className || '').slice(0, 60);
        }
        return 'se3_body_not_found';
      })()
    `).catch(() => 'focus_err'),
      (v) => typeof v === 'string' && v.startsWith('se3_focused:'),
      10, 400
    );
  };

  // 헬퍼: HTML 주입 — SE3 표준 클립보드 붙여넣기
  // ※ 과거 코드는 input_buffer iframe에 execCommand('insertHTML')로 먼저 주입을 시도했으나
  //   (당시 "구형 SE2 에디터 경로"로 오인), 실제로는 새 글 작성 시 항상 SE3만 사용되고
  //   이 iframe은 SE3 내부 붙여넣기 버퍼로 추정됨. execCommand로 직접 주입하면 true는
  //   반환되지만 표(색상 박스) 서식과 텍스트가 소실되는 문제가 확인되어(2026-07-02),
  //   이 경로는 제거하고 실제 사용자가 Cmd+V 하는 것과 동일한 클립보드 붙여넣기만 사용.
  const pasteHtml = async (html, label) => {
    if (!html) return true; // 붙여넣을 내용 자체가 없는 경우는 실패가 아님

    // 2026-08-24 추가(사용자 리포트: 가운데 정렬된 이미지 바로 뒤에
    // 붙는 첫 본문 텍스트가 함께 중앙정렬로 나오는 문제) — 원래
    // insertImgSection() 끝에서 이미지마다 무조건 실행했었는데, 이미지
    // 뒤에 바로 다른 이미지(보너스 등)가 이어질 때도 매번 실행되면서
    // 보너스 이미지 사이 간격이 재발하는 부작용이 발견됨(사용자 실사용
    // 로그로 확인). 이 처리는 "텍스트를 붙여넣기 직전"에만 필요하므로,
    // 여기(pasteHtml 시작)로 옮기고 "마지막 이미지가 아직 선택된
    // 상태인지"를 실시간으로 확인해 그럴 때만 실행하도록 함 — 이미지→
    // 이미지 전환(보너스 포함, 랜덤 위치 여부와 무관)에는 전혀 영향을
    // 주지 않음.
    const lastImgSelected = await publishWin.webContents.executeJavaScript(`
      (function() {
        var imgs = document.querySelectorAll('.se-section-image');
        if (!imgs.length) return false;
        var sec = imgs[imgs.length - 1];
        return (sec.className || '').indexOf('se-is-selected') !== -1;
      })()
    `).catch(() => false);

    if (lastImgSelected) {
      const resetAlignResult = await publishWin.webContents.executeJavaScript(`
        (function() {
          var imgs = document.querySelectorAll('.se-section-image');
          if (!imgs.length) return { done:false, reason:'img_not_found' };
          var img = imgs[imgs.length - 1];
          var comp = img.closest ? img.closest('.se-component') : null;
          var touched = [];
          var next = comp ? comp.nextElementSibling : null;
          var clickPos = null;
          var scrolled = false;
          if (next) {
            next.style.textAlign = 'left';
            var innerEls = next.querySelectorAll('p, span, div');
            innerEls.forEach(function(el) { el.style.textAlign = 'left'; });
            touched.push('next_sibling:' + next.tagName);
            if (next.scrollIntoView) {
              next.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
              scrolled = true;
            }
          }
          if (comp) {
            var innerP = comp.querySelectorAll('p, span');
            innerP.forEach(function(el) {
              if (el !== img && !img.contains(el)) { el.style.textAlign = 'left'; }
            });
          }
          if (next) {
            var r = next.getBoundingClientRect();
            clickPos = { x: Math.round(r.left + 10), y: Math.round(r.top + (r.height > 0 ? r.height / 2 : 10)) };
          }
          return { done:true, hasNext: !!next, touched: touched, scrolled: scrolled, clickPos: clickPos, innerHeight: window.innerHeight };
        })()
      `).catch((e) => ({ done:false, reason:'js_err:' + e.message }));
      writeLog('INFO', 'PUBLISH', label + ' 정렬 물림 방지(스타일 초기화+스크롤)', JSON.stringify(resetAlignResult));
      if (resetAlignResult && resetAlignResult.scrolled) {
        await sleep(400); // 스크롤 안정화 대기(다른 스크롤 보정과 동일한 패턴)
      }

      if (resetAlignResult && resetAlignResult.clickPos) {
        // 스크롤 직후 좌표가 실제로 화면 안(0~innerHeight)에 들어왔는지
        // 재확인 — 혹시라도 스크롤이 무효했던 경우 화면 밖 클릭을
        // 다시 반복하지 않도록 재측정.
        const recheckPos = await publishWin.webContents.executeJavaScript(`
          (function() {
            var imgs = document.querySelectorAll('.se-section-image');
            if (!imgs.length) return null;
            var img = imgs[imgs.length - 1];
            var comp = img.closest ? img.closest('.se-component') : null;
            var next = comp ? comp.nextElementSibling : null;
            if (!next) return null;
            var r = next.getBoundingClientRect();
            return { x: Math.round(r.left + 10), y: Math.round(r.top + (r.height > 0 ? r.height / 2 : 10)), inView: r.top >= 0 && r.top <= window.innerHeight };
          })()
        `).catch(() => null);
        const finalClickPos = (recheckPos && recheckPos.inView) ? recheckPos : resetAlignResult.clickPos;
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: finalClickPos.x, y: finalClickPos.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: finalClickPos.x, y: finalClickPos.y, button: 'left', clickCount: 1 });
        writeLog('INFO', 'PUBLISH', label + ' 정렬 물림 방지(이미지 선택 해제 클릭)', JSON.stringify({ used: finalClickPos, recheckPos: recheckPos }));
        await sleep(200);

        const deselectCheck = await publishWin.webContents.executeJavaScript(`
          (function() {
            var imgs = document.querySelectorAll('.se-section-image');
            if (!imgs.length) return { checked:false };
            var sec = imgs[imgs.length - 1];
            return { checked:true, stillSelected: (sec.className || '').indexOf('se-is-selected') !== -1 };
          })()
        `).catch((e) => ({ checked:false, err: e.message }));
        writeLog('INFO', 'PUBLISH', label + ' 이미지 선택 해제 확인', JSON.stringify(deselectCheck));
      }
    }

    // SE3 — webContents 포커스 + JS 본문 포커스 + clipboard paste (표준 붙여넣기 경로)
    // 헤드리스 창에서 SE3가 document.hasFocus()=false 시 paste 무시 → webContents.focus()로 해결
    publishWin.webContents.focus();            // renderer 내부 포커스 활성화
    await sleep(200);

    const focusResult = await focusBodyEditor();
    const focusOk = typeof focusResult === 'string' && focusResult.startsWith('se3_focused:');
    writeLog(focusOk ? 'INFO' : 'WARN', 'PUBLISH', label + ' SE3 포커스', String(focusResult));

    // 2026-07-16 추가: 포커스 실패 시 붙여넣기를 강행하지 않음.
    // 기존 코드는 focusResult를 확인하지 않고 무조건 클립보드 붙여넣기를
    // 진행해, 실제 발행에서는 본문 포커스가 전부 실패했는데도 매 섹션
    // "붙여넣기 완료" 로그만 남기며 계속 진행되고, 결국 "완전자동 발행
    // 완료"로 성공 처리되는 문제가 실사용 중 발견됨(2026-07-16). 포커스에
    // 실패하면 엉뚱한 곳에 붙여넣기 되는 것을 막기 위해 이 섹션은
    // 건너뛰고 실패로 기록한다.
    if (!focusOk) {
      writeLog('WARN', 'PUBLISH', label + ' 붙여넣기 건너뜀(포커스 실패)');
      return false;
    }

    await sleep(400); // SE3 React 재렌더링 안정화 대기
    clipboard.writeHTML(html);
    await sleep(150);
    publishWin.webContents.paste();
    writeLog('INFO', 'PUBLISH', label + ' SE3 clipboard paste');
    await sleep(900);
    return true;
  };

  // 헬퍼: 이미지 클립보드 삽입 (사진 버튼 불필요)
  // opts.scale(2026-07-23 신규, 기본 1)/opts.center(기본 false): 제휴 광고
  // 상품 이미지에만 사용 — 본문 이미지 5장 호출부는 opts를 안 넘기므로
  // 기존과 동일하게 동작.
  // 2026-10-06 수정(사용자 요청): fixedSize:700 축소는 사용자가 직접
  // 촬영/업로드한 사진(네이버 에디터에서 너무 크게 보이던 문제)에만
  // 필요했던 것으로 확인됨 — 글감 수집(언스플래시/픽사베이/펙셀스)
  // 스톡 사진은 실사용 테스트(발행 전/후 비교) 결과 축소 적용 여부에
  // 체감 차이가 없다고 판단되어 제외. 로컬 업로드 사진은 image:upload
  // 단계에서 data: URL로 저장되고, 스톡 사진은 원격 http(s) URL 그대로
  // 쓰이므로(insertImageViaClipboard의 isLocalDataUrl 분기와 동일 판별
  // 기준) url이 'data:'로 시작할 때만 700px 축소를 적용한다.
  const localFixedSize = (img) => (img && typeof img.url === 'string' && img.url.startsWith('data:')) ? 700 : null;
  const insertImgSection = async (img, label, opts = {}) => {
    if (!img || !img.url) return;
    // 2026-09-13 추가: skipStockProcess — 제휴 광고 상품 이미지처럼 원본
    // 그대로 보여줘야 하는 경우에만 true로 넘겨 스톡 사진 자동 가공을
    // 건너뛴다(기본 false = 본문 이미지 5장/보너스 이미지는 그대로 적용).
    const { scale = 1, center = false, fixedSize = null, skipStockProcess = false } = opts;
    // 이미지 앞 줄바꿈
    publishWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    publishWin.webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'Return' });
    await sleep(200);
    const ok = await insertImageViaClipboard(publishWin, img.url, scale, fixedSize, skipStockProcess);
    writeLog('INFO', 'PUBLISH', label + ' 이미지 삽입', ok ? 'OK' : 'FAIL/SKIP');
    await sleep(300);

    if (ok && center) {
      // 2026-07-23 실사용 테스트로 발견/수정: 삽입된 이미지가 화면
      // 아래쪽(뷰포트 밖)에 있으면 정렬 토글 컨테이너 자체가 렌더링되지
      // 않아(container_not_found) 정렬이 안 먹는 문제 확인. 썸네일
      // 정렬 때처럼 정렬 버튼을 찾기 전에 반드시 먼저 스크롤해서 이미지를
      // 화면에 보이게 해야 함.
      await retryUntilFound(
        () => publishWin.webContents.executeJavaScript(`
          (function() {
            var imgs = document.querySelectorAll('.se-section-image');
            if (!imgs.length) return 'img_not_found';
            imgs[imgs.length - 1].scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            return 'scrolled';
          })()
        `).catch((e) => 'scroll_err:' + e.message),
        (v) => v === 'scrolled', 6, 500
      );
      // 2026-08-24 추가(사용자 실측: 스크롤 후 정렬 버튼 클릭이 시간 내
      // 반영되지 않는 사례 확인): SE3가 플로팅 정렬 툴바 위치를 스크롤에
      // 맞춰 다시 그리는 데 걸리는 시간을 넉넉히 확보하기 위해 대기를
      // 늘림(400ms → 600ms), scrollIntoView도 애니메이션 없이 즉시
      // 이동하도록 behavior:'instant' 명시.
      await sleep(600);

      // 2026-08-24 추가(HARD LESSON, [[body-image-center-align-fix-2026-08-20]]
      // 참고): 아래 두 클릭(이미지 선택 클릭 / 정렬 토글 버튼 클릭) 모두
      // 좌표의 y값이 60 미만이면 상단 고정 발행 툴바(사진/MYBOX/.../장소/
      // 쇼핑커넥트/글감 아이콘 행)와 겹쳐 클릭이 그쪽 아이콘으로 새어갈
      // 수 있다. 예전에는 "위로 120px 스크롤 후 한 번만 재조회"하고
      // 결과를 검증 없이 그대로 클릭했는데, 도입부가 짧아 이미지1이
      // 문서 맨 위쪽에 오는 경우 이 한 번의 보정으로도 안전 구간을 못
      // 벗어나 상단 툴바의 "장소" 아이콘이 대신 눌리고, 그 결과 열린
      // 지도 팝업이 이후 발행 전체를 깨뜨리는 사고로 이어진 바 있다.
      // resolveSafePos()는 보정→재검증을 최대 3회 반복하고, 그래도 안전
      // 구간을 못 찾으면 클릭 자체를 생략해(좌측 정렬로 남음) 최악의
      // 경우에도 "이미지 하나 정렬 실패"에 그치도록 한다.
      // 2026-08-24 수정(실사용 테스트로 발견 — 사용자가 직접 화면을 캡처해
      // 확인): "y >= 60이면 안전하다"는 고정 임계값 자체가 틀렸음이 확인됨.
      // 이미지 삽입 직후 스크롤 위치에 따라 정렬 툴바가 y=60 이상인데도
      // 상단 고정 툴바(아이콘 행 + 서식 행, 실제 높이가 60px보다 훨씬 큼)에
      // 여전히 가려진 채로 렌더링되는 경우가 있었음 — 이 경우 좌표 자체는
      // "찾음"으로 기록되고 클릭도 정상 디스패치되지만, 실제로는 클릭이
      // 가려진 버튼이 아니라 그 위에 얹힌 상단 고정 툴바(또는 그 사이의
      // 투명 영역)에 먹혀 아무 효과가 없었던 것으로 추정됨. 따라서 "y<60"
      // 같은 임의의 숫자 대신, 그 좌표를 실제로 클릭했을 때 무엇이 맞는지를
      // document.elementFromPoint()로 직접 확인하는 방식으로 교체함 —
      // queryJs가 { found, x, y, safe, ... } 형태로 safe(진짜 클릭 가능
      // 여부)까지 계산해 반환하고, 여기서는 그 safe 값만 확인한다.
      // 2026-08-24 추가 재수정(실사용 테스트로 발견 — 사용자가 테스트
      // 발행 도중 실시간으로 보고): elementFromPoint 실측 자체는 정확했지만,
      // 가려짐이 확인된 뒤의 보정 스크롤을 여전히 "-120px 고정, 최대 3회"
      // 라는 짐작값으로 하고 있었음. 세로로 긴 이미지일수록 필요한 보정량이
      // -120px×3(=−360px)로도 부족할 수 있어, 여러 장 모두 "가려짐"이
      // 해소되지 않은 채 안전하게 클릭을 생략(=정렬 실패)하는 사례가 계속
      // 발생함. 고정값 대신, 실제로 가리고 있는 요소(hit)의 화면상 하단
      // 경계(hitBottom, 아래 쿼리에서 함께 반환)를 이용해 "그 요소를 딱
      // 벗어날 만큼만" 정확히 계산해서 스크롤하도록 변경 — 매 시도마다
      // 새로 측정하므로 한 번에 부족했더라도 다음 시도에서 나머지를 마저
      // 보정한다. hitBottom을 못 구한 경우(예외적 상황 대비)에만 기존처럼
      // 넉넉한 고정값(-150)을 사용.
      // 2026-08-24 추가 재재수정(사용자가 앱 재시작 후에도 재현 확인, 직접
      // 수동 조작으로 원인까지 특정해줌): 위 delta 계산은 맞았지만
      // `window.scrollBy()`가 애초에 아무 효과가 없었음 — 사용자가 "사진
      // 추가 후 스크롤이 전혀 올라갈 기미가 없다"고 확인했고, 반면
      // 키보드 위쪽 화살표를 누르면 스크롤이 실제로 움직였다고 확인해 줌.
      // 즉 이 SE3 에디터의 실제 스크롤 컨테이너는 `window`/`document`가
      // 아니라 내부의 별도 스크롤 가능 요소이고, `window.scrollBy()`는
      // 그 요소에 아무 영향을 주지 못해 계속 "가려짐"이 그대로 남았던
      // 것으로 확정. 이미지 조상 요소를 거슬러 올라가며 실제로 스크롤
      // 가능한(overflow:auto/scroll이면서 scrollHeight>clientHeight인)
      // 요소를 찾아 그 요소의 scrollTop을 직접 조정하도록 교체(못 찾으면
      // document.scrollingElement로 폴백 + window.scrollBy도 안전망으로
      // 함께 시도 — 어느 쪽이 맞든 무해하게 둘 다 시도).
      const resolveSafePos = async (queryJs, label2, existAttempts, existIntervalMs) => {
        let pos = null;
        for (let i = 0; i < existAttempts; i++) {
          pos = await publishWin.webContents.executeJavaScript(queryJs).catch((e) => ({ found: false, reason: 'js_err:' + e.message }));
          if (pos && pos.found) break;
          if (i < existAttempts - 1) await sleep(existIntervalMs);
        }
        let attempts = 0;
        while (pos && pos.found && !pos.safe && attempts < 4) {
          attempts++;
          const margin = 20;
          const delta = (typeof pos.hitBottom === 'number')
            ? -(pos.hitBottom - pos.y + margin)
            : -150;
          writeLog('WARN', 'PUBLISH', label2 + ' 좌표가 다른 요소(상단 고정 툴바 등)에 가려져 클릭 불가 — 보정 스크롤(' + attempts + '/4, delta=' + delta + ')', JSON.stringify(pos));
          const scrollResult = await publishWin.webContents.executeJavaScript(`
            (function() {
              var imgs = document.querySelectorAll('.se-section-image');
              var anchor = imgs.length ? imgs[imgs.length - 1] : document.body;
              var node = anchor;
              var scroller = null;
              while (node && node !== document.documentElement && node !== document.body) {
                var cs = window.getComputedStyle(node);
                if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) {
                  scroller = node;
                  break;
                }
                node = node.parentElement;
              }
              if (!scroller) scroller = document.scrollingElement || document.documentElement;
              var before = scroller.scrollTop;
              scroller.scrollTop = scroller.scrollTop + (${delta});
              window.scrollBy({ top: ${delta}, left: 0, behavior: 'instant' });
              return { scrollerTag: scroller.tagName, scrollerClass: (scroller.className || '').toString().slice(0, 60), scrollTopBefore: before, scrollTopAfter: scroller.scrollTop };
            })()
          `).catch((e) => ({ err: e.message }));
          writeLog('INFO', 'PUBLISH', label2 + ' 실제 스크롤 대상/결과', JSON.stringify(scrollResult));
          // 2026-08-24 추가(사용자 실측: "스크롤은 올라가지만 정렬 버튼을
          // 누를 시간이 안 된다"): 스크롤 자체는 이제 실제 컨테이너에
          // 반영되지만, SE3가 플로팅 정렬 툴바 위치를 스크롤에 맞춰
          // 다시 계산해 그리는 데 300ms로는 부족할 수 있음(레이아웃/
          // 리스너 반응 지연). 이후 클릭이 아직 재배치 전인 좌표를 보고
          // 나가 헛클릭이 되는 것을 막기 위해 대기 시간을 늘림.
          await sleep(600);
          pos = await publishWin.webContents.executeJavaScript(queryJs).catch((e) => ({ found: false, reason: 'js_err_after_correction:' + e.message }));
        }
        return pos;
      };

      // 2026-07-29 수정(실사용 테스트로 발견 — container_not_found 지속
      // 발생): "방금 삽입된 이미지는 SE3가 자동으로 선택 상태를 유지한다"는
      // 가정이 실제로는 보장되지 않음. 썸네일 가운데 정렬(위쪽,
      // imgClickPos 로직)과 제휴 광고 버튼이미지 링크 첨부 경로는 이미
      // 이 문제를 실사용으로 확인해 정렬 버튼을 찾기 전에 이미지를 한 번
      // 클릭해 선택 상태를 보장하는 안전장치가 있었는데, 이 경로(제휴
      // 상품이미지 가운데 정렬)만 빠져 있었음. 동일한 안전장치를 추가.
      const productImgClickPos = await resolveSafePos(`
        (function() {
          var imgs = document.querySelectorAll('.se-section-image');
          if (!imgs.length) return { found:false, reason:'img_not_found' };
          var img = imgs[imgs.length - 1];
          var r = img.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return { found:false, reason:'zero_size' };
          var x = Math.round(r.left + r.width / 2);
          var y = Math.round(r.top + Math.min(r.height / 2, 40));
          var hit = document.elementFromPoint(x, y);
          var safe = !!(hit && (hit === img || img.contains(hit) || (hit.closest && hit.closest('.se-section-image') === img)));
          var hitRect = (!safe && hit) ? hit.getBoundingClientRect() : null;
          return { found:true, x:x, y:y, safe:safe, hitTag: hit ? hit.tagName : null, hitClass: hit ? (hit.className || '').toString().slice(0, 60) : null, hitBottom: hitRect ? Math.round(hitRect.bottom) : null };
        })()
      `, label + ' 이미지 선택 클릭', 3, 300);
      if (productImgClickPos && productImgClickPos.found && productImgClickPos.safe) {
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: productImgClickPos.x, y: productImgClickPos.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: productImgClickPos.x, y: productImgClickPos.y, button: 'left', clickCount: 1 });
        writeLog('INFO', 'PUBLISH', label + ' 클릭(선택)', JSON.stringify(productImgClickPos));
        // 2026-08-24 축소(사용자 리포트: 발행 지연): 스크롤/정렬 관련
        // 600ms 대기들은 방금 해결한 타이밍 버그 재발 위험이 있어 그대로
        // 두고, 상대적으로 덜 민감한 이 대기만 400ms→250ms로 축소.
        await sleep(250);
      } else {
        writeLog('WARN', 'PUBLISH', label + ' 요소 좌표 획득/안전구간 확보 실패 — 클릭 생략', JSON.stringify(productImgClickPos));
      }

      // 썸네일 가운데 정렬 때 검증된 것과 동일한 방식(선택 → 정렬 토글
      // 버튼 클릭) 재사용.
      // 2026-08-24 추가: 실사용 테스트에서 이미지1은 정렬에 성공했지만
      // 이후 이미지들(3/4/5 등)에서 container_not_found가 반복 발생하는
      // 새로운 패턴이 확인됨(y<60 위험구간과는 무관 — 애초에 컨테이너
      // 자체가 없음). 정확한 원인을 다음 테스트 로그로 특정하기 위해
      // 썸네일 정렬 진단 로직(2026-07-17)과 동일한 수준의 진단 정보를
      // 함께 수집한다(원인 확정 전까지는 동작 자체를 바꾸지 않음).
      const finalCenterAlign = await resolveSafePos(`
        (function() {
          var container = document.querySelector('.se-context-toolbar-cycle-toggle-container[data-name="align"]');
          var allContainers = document.querySelectorAll('.se-context-toolbar-cycle-toggle-container');
          var imgs = document.querySelectorAll('.se-section-image');
          var lastImg = imgs.length ? imgs[imgs.length - 1] : null;
          var imgRect = lastImg ? lastImg.getBoundingClientRect() : null;
          var base = {
            scrollY: window.scrollY,
            innerHeight: window.innerHeight,
            docHeight: document.documentElement.scrollHeight,
            imgCount: imgs.length,
            imgRect: imgRect ? { top: Math.round(imgRect.top), left: Math.round(imgRect.left), width: Math.round(imgRect.width), height: Math.round(imgRect.height) } : null,
            otherContainerCount: allContainers.length,
            otherContainerNames: Array.from(allContainers).map(function(c) { return c.getAttribute('data-name') || ''; }),
            activeElementTag: document.activeElement ? document.activeElement.tagName : null,
            activeElementClass: document.activeElement ? (document.activeElement.className || '').toString().slice(0, 60) : null,
          };
          if (!container) return Object.assign({ found:false, reason:'container_not_found' }, base);
          var btn = Array.from(container.querySelectorAll('button')).find(function(b) {
            var r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          if (!btn) return Object.assign({ found:false, reason:'no_visible_button' }, base);
          var r = btn.getBoundingClientRect();
          var x = Math.round(r.left + r.width/2);
          var y = Math.round(r.top + r.height/2);
          var hit = document.elementFromPoint(x, y);
          var safe = !!(hit && (hit === btn || btn.contains(hit) || (hit.closest && hit.closest('button') === btn)));
          var hitRect = (!safe && hit) ? hit.getBoundingClientRect() : null;
          return Object.assign({ found:true, x:x, y:y, safe:safe, hitTag: hit ? hit.tagName : null, hitClass: hit ? (hit.className || '').toString().slice(0, 80) : null, hitBottom: hitRect ? Math.round(hitRect.bottom) : null }, base);
        })()
      `, label + ' 정렬 버튼', 6, 500);
      writeLog('INFO', 'PUBLISH', label + ' 정렬 버튼 조회', JSON.stringify(finalCenterAlign));

      // 2026-08-24 추가(사용자 질문 계기로 재분석): 썸네일 정렬 코드는
      // elementFromPoint 안전검증 자체가 없어 계산된 좌표를 그냥 믿고
      // 클릭하는데, 본문 이미지는 과거 "장소" 아이콘 오클릭(지도 팝업 →
      // 발행 전체 실패) 사고를 막으려고 이 안전검증을 추가했었다. 그런데
      // 실사용 로그를 보면, 보정을 4회 다 써도 safe:false로 남는 "마지막"
      // 장애물이 매번 SPAN.se-toolbar-icon(위험한 상단 삽입 아이콘이 아니라
      // 그냥 흔한 아이콘 하나)인 사례가 반복 확인됨 — 반면 실제 사고를 냈던
      // 진짜 위험군(장소/링크 등 se-toolbar-item-* 계열)은 이미 1~2회
      // 보정 안에서 대부분 벗어나고 있었다. 즉 "100% 확실하지 않으면 아예
      // 클릭 안 함"이라는 원칙이 이런 애매한(위험하지 않은) 경우까지
      // 지나치게 막아 정렬 실패로 이어지고 있던 것. 그래서 마지막 장애물이
      // 정확히 이 특정 패턴(SPAN.se-toolbar-icon)일 때만, 썸네일처럼
      // 좌표를 믿고 클릭을 강행하는 최후 수단을 추가한다 — 그 외의(진짜
      // 위험할 수 있는) 장애물은 여전히 클릭을 막는다.
      const benignMiss = !!(finalCenterAlign && finalCenterAlign.found && !finalCenterAlign.safe
        && finalCenterAlign.hitTag === 'SPAN' && finalCenterAlign.hitClass === 'se-toolbar-icon');

      if (finalCenterAlign && finalCenterAlign.found && (finalCenterAlign.safe || benignMiss)) {
        if (benignMiss) {
          writeLog('WARN', 'PUBLISH', label + ' 정렬 버튼 안전 확인 실패했으나 위험하지 않은 장애물(아이콘)로 판단 — 클릭 강행', JSON.stringify(finalCenterAlign));
        }
        // 2026-08-24 추가(실사용 테스트로 발견, 이후 사용자가 화면 캡처로
        // 확정): 로그상으로는 이 버튼이 정상 좌표(found:true)에서 클릭까지
        // 디스패치됐다고 기록되는데도, 실제 화면에서는 좌측 정렬이 그대로
        // 남아있는 사례가 확인됨. 사용자가 직접 캡처한 화면을 보니, 이미지
        // 삽입 직후 스크롤 위치에 따라 정렬 툴바가 상단 고정 툴바(아이콘
        // 행+서식 행)에 가려 사실상 클릭이 그 위에 얹힌 다른 요소에 먹히고
        // 있었던 것 — 좌표 자체는 "찾음"으로 기록되지만 실제로 클릭 가능한
        // 상태는 아니었던 것으로 확정. resolveSafePos()가 이제 y<60 같은
        // 임의의 숫자 대신 elementFromPoint() 실측으로 이 문제를 걸러내므로,
        // 이 지점에 도달했다면 최소한 "가려짐" 문제는 해소된 상태다.
        // 다만 만약을 위해(다른 미확인 원인 대비) 클릭 반영 여부를 한 번 더
        // 검증하는 지문 비교 안전망은 그대로 유지한다. 사용자가 같은 위치의
        // 버튼을 직접 클릭하면 정렬이 바뀌는 것도 확인됨 — 즉 버튼 자체는
        // 유효하고, 이 컨테이너는 (여러 개의 정렬 버튼이 아니라) 클릭할
        // 때마다 좌→가운데→우 순으로 넘어가는 단일 cycle-toggle 버튼이
        // 맞음(스크린샷으로 재확인). 클릭 전/후 이미지의 정렬 상태를 나타낼
        // 만한 지문(조상 요소 class/style, computed text-align/margin,
        // 화면상 left 좌표)을 비교해 반영 여부를 확인한다.
        // 지문이 "바뀌지 않았다"면 클릭 자체가 안 먹은 것으로 보고 안전하게
        // 한 번 더 재시도한다(이 경우는 상태 전환이 안 일어난 것이므로
        // 추가 클릭이 잘못된 상태로 넘길 위험이 없음). 반대로 지문이
        // "바뀌었다"면 이미 cycle이 한 칸 넘어간 것이므로 그 상태가
        // 정확히 "가운데"인지는 알 수 없어도(모르는 상태에서 추가로 또
        // 클릭하면 우측 정렬 등 엉뚱한 상태로 또 넘어갈 위험이 있음)
        // 여기서 멈추고 지문을 로그로 남긴다 — 다음 테스트의 시각 확인과
        // 이 지문을 대조하면 "가운데 정렬 상태의 지문"을 정확히 특정할
        // 수 있고, 그 후에 최종적으로 이 검증 로직을 "지문이 이 특정
        // 값과 일치하는지"로 확정할 수 있다.
        const captureAlignFingerprint = `
          (function() {
            var imgs = document.querySelectorAll('.se-section-image');
            if (!imgs.length) return null;
            var img = imgs[imgs.length - 1];
            var chain = [];
            var el = img;
            for (var i = 0; i < 4 && el; i++) {
              chain.push({ tag: el.tagName, cls: (el.className || '').toString(), style: (el.getAttribute('style') || '') });
              el = el.parentElement;
            }
            var cs = window.getComputedStyle(img);
            var r = img.getBoundingClientRect();
            return { chain: chain, textAlign: cs.textAlign, marginLeft: cs.marginLeft, marginRight: cs.marginRight, left: Math.round(r.left) };
          })()
        `;
        const fpBefore = await publishWin.webContents.executeJavaScript(captureAlignFingerprint).catch(() => null);

        let clickPos = finalCenterAlign;
        for (let attempt = 1; attempt <= 2; attempt++) {
          if (attempt > 1) {
            // 재시도 직전 좌표를 한 번 더 재조회(그 사이 애니메이션/레이아웃이
            // 움직였을 가능성 대비). 실패하면 직전 좌표를 그대로 사용.
            const recheck = await publishWin.webContents.executeJavaScript(`
              (function() {
                var container = document.querySelector('.se-context-toolbar-cycle-toggle-container[data-name="align"]');
                if (!container) return { found:false };
                var btn = Array.from(container.querySelectorAll('button')).find(function(b) {
                  var r = b.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                if (!btn) return { found:false };
                var r = btn.getBoundingClientRect();
                var x = Math.round(r.left + r.width/2);
                var y = Math.round(r.top + r.height/2);
                var hit = document.elementFromPoint(x, y);
                var safe = !!(hit && (hit === btn || btn.contains(hit) || (hit.closest && hit.closest('button') === btn)));
                return { found:true, x:x, y:y, safe:safe };
              })()
            `).catch(() => ({ found: false }));
            if (recheck && recheck.found && recheck.safe) clickPos = recheck;
          }

          publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: clickPos.x, y: clickPos.y, button: 'left', clickCount: 1 });
          publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: clickPos.x, y: clickPos.y, button: 'left', clickCount: 1 });
          writeLog('INFO', 'PUBLISH', label + ' 가운데 정렬 클릭(시도 ' + attempt + '/2)', JSON.stringify(clickPos));
          await sleep(300);

          // 2026-08-24 추가: 위 예방책에도 불구하고 혹시 모를 오클릭으로
          // 예상치 못한 SE3 팝업(지도/장소 팝업 등)이 열렸다면 자동으로
          // 감지해 닫는 복구 안전망. 기존 코드에서 이미 검증되어 쓰이고
          // 있는 SE3 팝업 닫기 버튼 선택자(.se-popup-close-button)를 그대로
          // 재사용한다.
          const popupCheck = await publishWin.webContents.executeJavaScript(`
            (function() {
              var btn = document.querySelector('.se-popup-close-button');
              if (!btn) return { found:false };
              var r = btn.getBoundingClientRect();
              return { found: r.width > 0 && r.height > 0 };
            })()
          `).catch(() => ({ found: false }));
          if (popupCheck && popupCheck.found) {
            writeLog('WARN', 'PUBLISH', label + ' 정렬 클릭 후 예상치 못한 팝업 감지 — 자동으로 닫음');
            await publishWin.webContents.executeJavaScript(`
              (function() {
                var btn = document.querySelector('.se-popup-close-button');
                if (btn) btn.click();
              })()
            `).catch(() => {});
            await sleep(300);
          }

          const fpAfter = await publishWin.webContents.executeJavaScript(captureAlignFingerprint).catch(() => null);
          const changed = JSON.stringify(fpBefore) !== JSON.stringify(fpAfter);
          writeLog('INFO', 'PUBLISH', label + ' 정렬 클릭 반영 여부(지문 비교)', JSON.stringify({ changed: changed, fpBefore: fpBefore, fpAfter: fpAfter }));

          if (changed) {
            break; // 상태 전환 확인됨 — cycle 특성상 추가 클릭은 하지 않음
          }
          if (attempt === 1) {
            writeLog('WARN', 'PUBLISH', label + ' 정렬 클릭이 반영되지 않음(지문 변화 없음) — 재시도');
          } else {
            writeLog('WARN', 'PUBLISH', label + ' 정렬 클릭 재시도 후에도 반영되지 않음 — 좌측 정렬 상태로 남을 수 있음');
          }
        }
      } else {
        writeLog('WARN', 'PUBLISH', label + ' 정렬 버튼 안전 위치 확보 실패 — 좌측 정렬 상태로 유지됨', JSON.stringify(finalCenterAlign));
      }
      // 2026-08-24: 정렬 후 이미지 선택 해제(정렬 물림 방지) 로직은
      // 이 함수가 아니라 pasteHtml() 시작 부분으로 이동됨 — 이미지 뒤에
      // 바로 다른 이미지(보너스 등)가 올 때도 매번 실행되면서 보너스
      // 이미지 사이 간격이 재발하는 부작용이 있었음. pasteHtml()은
      // 실제로 텍스트를 붙여넣기 직전이라, 거기서 "마지막 이미지가
      // 아직 선택 상태인지"를 확인해 필요한 경우에만 해제하도록 수정
      // (상세 사유는 pasteHtml() 쪽 주석 참고). 이미지-이미지 전환에는
      // 전혀 영향 없음.
    }

    // 이미지 뒤 줄바꿈 (다음 섹션을 위해)
    // 2026-08-24 수정(사용자 리포트 2건 종합): 직전에 시도했던 "Right
    // 방향키로 선택 해제 후 Return" 방식은 오히려 빈 줄을 1개→2개로
    // 악화시킴이 확인됨(잘못된 진단이었음, 되돌림). 재분석 결과: 이미지
    // 클릭 선택 → 정렬 버튼 클릭이라는 흐름 자체가 SE3에서 이미지 뒤에
    // 빈 문단을 자동으로 하나 만들어 두는데, 그 위에 우리가 수동으로
    // 보내는 이 Return이 하나 더 겹쳐 빈 줄이 생기는 것으로 판단됨
    // (center:false였던 예전엔 이미지 클릭 자체가 없어 이 자동 빈 문단이
    // 생기지 않았음). center:true(=클릭 기반 정렬을 탄 경우)일 때만 이
    // 수동 Return을 생략 — 다음 섹션의 leading Return(또는 pasteHtml의
    // 자체 블록 삽입)만으로 구분이 충분할 것으로 예상. center:false
    // 경로는 기존 동작 그대로 유지.
    if (!center) {
      publishWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      publishWin.webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'Return' });
      await sleep(200);
    }
  };

  // ── 썸네일 생성 및 삽입 (본문 맨 앞) ────────────────────────
  if (autoThumbnail && title) {
    // 2026-07-07: 완전자동 발행 전 누락 검사 단계(processLoopStep)에서 이미
    // 썸네일을 한 번 생성해 성공 여부를 확인한 경우, 그 결과를 그대로
    // 재사용해 여기서 또 생성하지 않도록(중복 생성/불필요한 언스플래시
    // 요청 방지) preGeneratedThumbPath가 있으면 우선 사용한다.
    // 2026-07-08: 썸네일 전용 문구(thumbText)가 있으면 제목 대신 사용.
    const thumbPath = preGeneratedThumbPath || await generateThumbnail((thumbText || '').trim() || title, hashtags, thumbBgUrl);
    if (thumbPath) {
      try {
        const thumbBuf = fs.readFileSync(thumbPath);
        const { nativeImage: ni } = require('electron');
        const thumbImg = ni.createFromBuffer(thumbBuf);
        if (!thumbImg.isEmpty()) {
          clipboard.writeImage(thumbImg);
          publishWin.webContents.paste();
          await sleep(800);

          // 정렬 버튼 클릭 전, 삽입된 썸네일을 화면(뷰포트)에 스크롤해서 보이게 함
          // — 제목 입력 직후엔 스크롤이 아래로 내려가 있어 정렬 툴바가 화면 밖에
          //   있을 수 있고, 그 상태에서 좌표를 클릭하면 아무 반응이 없음.
          // 이 시점엔 썸네일이 첫/유일한 이미지이므로 se-is-selected 여부와
          // 무관하게 .se-section-image 첫 번째 요소를 기준으로 스크롤한다.
          // 2026-07-13: 재시도 추가(3회, 300ms) — 이미지 삽입 직후 DOM 반영이
          // 아직 안 끝났을 수 있음. 실패해도 이후 로직이 완전히 막히지는 않는
          // 낮은 우선순위 지점이라 재시도 횟수는 짧게 유지.
          const scrollResult = await retryUntilFound(
            () => publishWin.webContents.executeJavaScript(`
            (function() {
              var img = document.querySelector('.se-section-image');
              if (img && img.scrollIntoView) {
                img.scrollIntoView({ block: 'center', inline: 'nearest' });
                return 'scrolled';
              }
              return 'img_not_found';
            })()
          `).catch((e) => 'scroll_err:' + e.message),
            (v) => v === 'scrolled',
            3, 300
          );
          writeLog('INFO', 'PUBLISH', '썸네일 스크롤', String(scrollResult));
          await sleep(500); // 스크롤 + 리렌더링 안정화 대기

          // 스크롤 후 이미지가 실제로 선택 상태인지 보장하기 위해 이미지를 한 번 클릭
          // (paste 직후 선택 상태가 유지되지 않는 경우를 대비한 안전장치)
          // 2026-07-13: 재시도 추가(3회, 300ms)
          const imgClickPos = await retryUntilFound(
            () => publishWin.webContents.executeJavaScript(`
            (function() {
              var img = document.querySelector('.se-section-image');
              if (!img) return null;
              var r = img.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return null;
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 40)) };
            })()
          `).catch(() => null),
            (v) => !!v,
            3, 300
          );
          if (imgClickPos) {
            publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: imgClickPos.x, y: imgClickPos.y, button: 'left', clickCount: 1 });
            publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: imgClickPos.x, y: imgClickPos.y, button: 'left', clickCount: 1 });
            writeLog('INFO', 'PUBLISH', '썸네일 클릭(선택)', JSON.stringify(imgClickPos));
            await sleep(400);
          } else {
            writeLog('WARN', 'PUBLISH', '썸네일 요소 좌표 획득 실패 — 클릭 생략');
          }

          // 정렬 버튼(가운데 정렬로 전환되는 cycle-toggle 버튼) 좌표를
          // 스크롤/클릭 이후 다시 조회해서 클릭 — 3개(좌/중앙/우) 버튼 중
          // 현재 화면에 보이는(폭·높이 > 0) 것이 지금 상태(좌측)를 나타내며,
          // 클릭하면 다음 상태(가운데)로 전환됨.
          // 2026-07-13: 재시도 추가(3회, 300ms)
          const alignBtnResult = await retryUntilFound(
            () => publishWin.webContents.executeJavaScript(`
            (function() {
              // 2026-07-17 추가: 좌표 이상 원인을 다음 실패 시 바로 특정하기
              // 위해 진단 정보를 대폭 확장. "제목 줄바꿈으로 좌표가
              // 바뀐다"는 가설이 실사용 확인으로 반박되어(1줄 확정된
              // 사례에서도 실패), 다른 가능성(예: 토글 버튼 3개 중 실제로는
              // 여러 개가 동시에 "보이는" 상태라 엉뚱한 버튼을 클릭하는
              // 경우, 혹은 스크롤/문서 높이 자체의 이상)까지 함께 남긴다.
              var container = document.querySelector('.se-context-toolbar-cycle-toggle-container[data-name="align"]');
              var img = document.querySelector('.se-section-image');
              var imgRect = img ? img.getBoundingClientRect() : null;
              var base = {
                scrollY: window.scrollY,
                innerHeight: window.innerHeight,
                docHeight: document.documentElement.scrollHeight,
                thumbRect: imgRect ? { top: Math.round(imgRect.top), left: Math.round(imgRect.left), width: Math.round(imgRect.width), height: Math.round(imgRect.height) } : null,
              };
              if (!container) return Object.assign({ found:false, reason:'container_not_found' }, base);
              var cRect = container.getBoundingClientRect();
              base.containerRect = { top: Math.round(cRect.top), left: Math.round(cRect.left), width: Math.round(cRect.width), height: Math.round(cRect.height) };
              var btns = Array.from(container.querySelectorAll('button'));
              var btnInfo = btns.map(function(b) {
                var r = b.getBoundingClientRect();
                return {
                  visible: r.width > 0 && r.height > 0,
                  x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2),
                  w: Math.round(r.width), h: Math.round(r.height),
                  cls: (b.className||'').slice(0,40),
                  aria: b.getAttribute('aria-label') || b.getAttribute('aria-pressed') || ''
                };
              });
              base.totalButtons = btns.length;
              base.allButtons = btnInfo;
              var visibleCount = btnInfo.filter(function(b){ return b.visible; }).length;
              base.visibleCount = visibleCount;
              var btn = btns.find(function(b) {
                var r = b.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              if (!btn) return Object.assign({ found:false, reason:'no_visible_button' }, base);
              var r = btn.getBoundingClientRect();
              return Object.assign({ found:true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }, base);
            })()
          `).catch((e) => ({ found:false, reason:'js_err:' + e.message })),
            (v) => v && v.found,
            3, 300
          );

          writeLog('INFO', 'PUBLISH', '썸네일 정렬 버튼 조회', JSON.stringify(alignBtnResult));

          // 2026-07-17 추가: 썸네일이 문서 맨 위쪽에 가까우면
          // scrollIntoView({block:'center'})가 스크롤 상한(0)에 막혀
          // 실제로는 정중앙에 못 오고 화면 맨 위쪽(상단 고정 발행 툴바와
          // 겹치는 위치, y<60)에 눌려버리는 경우가 있음(제목 길이에 따라
          // 간헐적으로 발생 — 실사용 중 확인). 이 경우 클릭 좌표는 정상
          // 계산되지만 실제 클릭이 겹쳐진 상단 고정 툴바로 전달돼 아무
          // 반응이 없었던 것으로 추정. 위험 구간이면 보정 스크롤 후
          // 좌표를 다시 측정한다.
          let finalAlignBtn = alignBtnResult;
          if (finalAlignBtn && finalAlignBtn.found && finalAlignBtn.y < 60) {
            writeLog('WARN', 'PUBLISH', '썸네일 정렬 버튼이 상단 고정 툴바와 겹침 — 보정 스크롤', JSON.stringify(finalAlignBtn));
            await publishWin.webContents.executeJavaScript(`window.scrollBy(0, -120);`).catch(() => {});
            await sleep(300);
            finalAlignBtn = await publishWin.webContents.executeJavaScript(`
              (function() {
                var container = document.querySelector('.se-context-toolbar-cycle-toggle-container[data-name="align"]');
                if (!container) return { found:false, reason:'container_not_found_after_correction' };
                var btns = Array.from(container.querySelectorAll('button'));
                var btn = btns.find(function(b) {
                  var r = b.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                if (!btn) return { found:false, reason:'no_visible_button_after_correction' };
                var r = btn.getBoundingClientRect();
                return { found:true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
              })()
            `).catch((e) => ({ found:false, reason:'js_err_after_correction:' + e.message }));
            writeLog('INFO', 'PUBLISH', '썸네일 정렬 버튼 보정 후 재조회', JSON.stringify(finalAlignBtn));
          }

          if (finalAlignBtn && finalAlignBtn.found) {
            publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: finalAlignBtn.x, y: finalAlignBtn.y, button: 'left', clickCount: 1 });
            publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: finalAlignBtn.x, y: finalAlignBtn.y, button: 'left', clickCount: 1 });
            writeLog('INFO', 'PUBLISH', '썸네일 가운데 정렬 클릭', JSON.stringify(finalAlignBtn));
            await sleep(300);
          } else {
            writeLog('WARN', 'PUBLISH', '썸네일 정렬 버튼 찾기 실패 — 좌측 정렬 상태로 유지됨');
          }

          // 썸네일 뒤 줄바꿈
          publishWin.webContents.sendInputEvent({ type:'keyDown', keyCode:'Return' });
          publishWin.webContents.sendInputEvent({ type:'keyUp',   keyCode:'Return' });
          await sleep(200);
          writeLog('INFO', 'PUBLISH', '썸네일 삽입 완료');
        }
        try { fs.unlinkSync(thumbPath); } catch {}
      } catch(e) {
        writeLog('WARN', 'PUBLISH', '썸네일 삽입 실패', e.message);
      }
    }
  }

  // 본문 서식 스타일(색상 프리셋 + 구조) — settings.postStyle(색상,
  // -1=랜덤/0~4=고정)과 settings.postLayout(구조, -1=랜덤/id=고정)을
  // 이번 발행 1건에 대해 각각 한 번만 뽑아 병합, 도입부/본문/마무리
  // 전체에 동일하게 적용. forcedStyleIndex/forcedLayoutId가 있으면
  // (발행 전 미리보기에서 이미 확정된 값) 그걸 그대로 사용(2026-07-24:
  // 색상/구조 분리 이후에도 미리보기-실제발행 일치 보장 유지).
  const resolvedColorIdx = (forcedStyleIndex !== null && forcedStyleIndex >= 0 && forcedStyleIndex < POST_STYLE_PRESETS.length)
    ? forcedStyleIndex
    : (getStore().get('settings.postStyle', -1) === -1 ? Math.floor(Math.random() * POST_STYLE_PRESETS.length) : getStore().get('settings.postStyle', -1));
  const resolvedLayoutId = resolvePostLayout(forcedLayoutId !== null ? forcedLayoutId : getStore().get('settings.postLayout', -1));
  const postStylePreset = { ...(POST_STYLE_PRESETS[resolvedColorIdx] || POST_STYLE_PRESETS[0]), layout: resolvedLayoutId };

  // 대주제(H2) 아이콘 순환자 — 도입부→본문→마무리 전체에서 선택된 프리셋의
  // 아이콘 목록을 공유 순환
  const iconCycler = makeIconCycler(postStylePreset.h2.icons);

  // 2026-07-23 신규: 제휴 광고(쿠팡파트너스/알리익스프레스) — 글 톤이
  // "리뷰형"이고 환경설정에 API 키가 등록되어 있을 때만 동작(무분별한
  // 삽입 방지, 사용자 확인 완료). 검색 실패해도 발행 전체를 막지 않도록
  // resolveAffiliateAd 내부에서 예외를 흡수해 null을 반환한다.
  // 2026-08-07 신규: 사용자가 리뷰형 선택 시 입력한 제품명(reviewProductName)이
  // 있으면 제목 대신 그 제품명을 검색어로 우선 사용 — composePreviewSections와
  // 동일한 처리(미리보기와 실제 발행 결과가 어긋나지 않도록).
  // 2026-08-19 신규: 발행 중인 네이버 계정의 naver_id를 쿠팡 subId로 전달 —
  // 쿠팡 파트너스 계정은 하나뿐이지만 실적 리포트에서 어느 네이버 계정
  // 발행분인지 구분할 수 있게 함(사용자 요청).
  const affiliateAd = await resolveAffiliateAd((reviewProductName || title || '').trim(), content.tone, account.naver_id);
  const affiliateAdHtml = affiliateAd ? buildAffiliateAdHtml(affiliateAd.product, affiliateAd.platform, editorFont) : '';
  const insertAffiliateAd = async (label) => {
    if (!affiliateAd) return;
    // 2026-07-23(5차 수정 — 원래 방식으로 복귀): 버튼 이미지+SE3 "링크"
    // 자동화(이전 버전 참고: insertLocalImageViaClipboard/
    // attachLinkToLastImage)는 (1) 원치 않는 og 미리보기 카드가 추가로
    // 생기고 (2) 그 카드 자체도 클릭이 "사용권한이 없습니다" 오류로
    // 막히는 것이 실사용 테스트로 확인되어 전면 폐기. 원래 방식(상품
    // 이미지 + 박스 안 텍스트 링크)으로 복귀 — 이 방식은 예전에 실제
    // 발행 후 클릭 이동이 정상 작동한 전례가 있음. 상품 보기 링크는
    // buildAffiliateAdHtml()이 박스 안에 이미 포함해서 만들어준다.
    if (affiliateAd.product.image) {
      // 2026-07-23: 상품 이미지가 너무 크게 보인다는 지적으로 "원본 대비
      // 70%" 축소 적용했으나, 원본이 크면(1200x1200 등) 축소해도 네이버
      // 블로그 본문 폭(약 650~700px)보다 여전히 커서 브라우저가 자동으로
      // 100% 폭에 맞춰버려 시각적 축소 효과가 없는 문제 확인(실사용
      // 테스트). 원본 크기와 무관하게 항상 고정 560px(긴 쪽 기준, 비율
      // 유지)로 축소하는 방식으로 교체(본문 이미지 5장에는 영향 없음,
      // 이 호출부만 적용).
      // 2026-09-13 추가: 제휴 광고 상품 이미지는 원본 그대로(신뢰도 문제로
      // 가공 대상에서 제외) — skipStockProcess: true.
      await insertImgSection({ url: affiliateAd.product.image }, `${label} 상품이미지`, { fixedSize: 560, center: true, skipStockProcess: true });
    }
    await pasteHtml(affiliateAdHtml, `${label} 상품정보`);
  };

  // 도입부 (HTML 빌더 — 폰트 포함)
  await pasteHtml(buildIntroHtml(content.intro, editorFont, iconCycler, postStylePreset), '도입부');
  // 이미지 1 (도입부 아래, 본문 시작 전)
  // 2026-08-20 임시 롤백 → 2026-08-24 원인 진단 후 재적용: center:true
  // 추가(가운데 정렬 자동 클릭) 이후 게시글이 정상 발행되지 않는 문제가
  // 실사용으로 확인돼 원인 파악 전까지 롤백했었음. 이미지1이 도입부
  // 바로 다음(문서 맨 위쪽)에 위치해 정렬 버튼 좌표가 상단 고정 툴바와
  // 겹치는 위험 구간(y<60)에 걸리기 쉬웠고, 그 경우 보정 없이 클릭을
  // 강행해 상단 툴바의 다른 아이콘("장소")이 잘못 눌리는 것이 원인으로
  // 진단됨. insertImgSection() 내부에 보정→재검증 반복 + 팝업 자동 복구
  // 안전장치를 추가한 뒤 재적용 ([[body-image-center-align-fix-2026-08-20]]
  // 참고, 실사용 재검증 전까지는 신중히 지켜볼 것).
  // 백업: backups/2026-08-20/main.js_backup_2026-08-20
  // _pre-body-image-center-align.js(최초 수정 전) /
  // _pre-revert-body-image-center-align.js(1차 롤백 직전, center:true 버전) /
  // backups/2026-08-24/main.js_backup_2026-08-24_pre-body-image-align-hardening.js
  // (이번 하드닝 수정 전, 즉 "언스플래시만 안전하게 쓰던" 롤백 상태 지점).
  // 2026-10-06 수정(사용자 요청): 본문 삽입 이미지가 네이버 에디터에서
  // 너무 크게 보여 fixedSize:700(긴 변 기준 700px)을 추가 — 블로그 본문
  // 표시폭(약 650~700px)과 맞춰, 에디터에 붙여넣는 순간부터 실제로 작게
  // 들어가도록 함(업로드 단계의 1920px 축소와는 별개로 본문 삽입 시점에
  // 한 번 더 축소). 본문 5장 + 보너스 5장(총 10곳) 전부 동일 적용.
  await insertImgSection(imgs[0], '이미지1', { center: true, fixedSize: localFixedSize(imgs[0]) });
  // 2026-08-04 신규: 보너스 이미지 — 이 지점(0)이 선택된 경우만 이미지1
  // 바로 뒤에 한 장 더 삽입(기존 이미지1 위치/순서는 변경하지 않음)
  if (bonusSet.has(0) && imgs[5]) await insertImgSection(imgs[5], '이미지1-보너스', { center: true, fixedSize: localFixedSize(imgs[5]) });
  // 제휴 광고 — 도입부 아래(위치 설정 'intro'|'both'일 때만)
  if (affiliateAd && (affiliateAd.position === 'intro' || affiliateAd.position === 'both')) {
    await insertAffiliateAd('제휴 광고(도입부 아래)');
  }

  // 본문 — 2026-07-07: 이미지 3장 → 5장 확대에 따라 본문을 4조각으로
  // 나눠 대분류1 도입문장 뒤 / 중분류1→2 경계 / 대분류2 시작 지점에도
  // 이미지를 추가 삽입 (splitBodyForImages 참고: [[body-structure-fixed-counts]]).
  // 일부 분할이 실패하면(AI가 H2/H3 개수를 정확히 안 지킨 경우) 해당
  // 이미지 삽입을 건너뛰고 남은 텍스트를 이어붙이며, 끝까지 중간 이미지를
  // 하나도 못 넣은 예외적인 경우엔 본문 전체 뒤에서 한꺼번에 삽입한다
  // (이미지가 통째로 버려지지 않도록 하는 안전장치).
  const { part1, part2, part3, part4 } = splitBodyForImages(content.body);
  let usedMidImages = false;
  if (part1) {
    await pasteHtml(buildBodyHtml(part1, editorFont, iconCycler, postStylePreset), '본문(대분류1 도입)');
    await insertImgSection(imgs[1], '이미지2', { center: true, fixedSize: localFixedSize(imgs[1]) });
    if (bonusSet.has(1) && imgs[6]) await insertImgSection(imgs[6], '이미지2-보너스', { center: true, fixedSize: localFixedSize(imgs[6]) });
    usedMidImages = true;
  }
  if (part2) {
    // 2026-10-01 신규: 본문 중간 링크 카드(네이버 에디터 "링크" 버튼으로
    // 생성되는 썸네일+제목+설명 미리보기 카드) 삽입 — content.bodyLink에
    // 실제 URL이 채워져 있을 때만 동작(사용자가 글쓰기 화면에서 "본문에
    // 삽입" 체크 + URL 입력 시). part2 안에는 항상 대분류2(H2) 제목이
    // 포함돼 있고([[body-structure-fixed-counts]]: 대분류 정확히 2개 ×
    // 중분류 각 2개), toNaverHtml()이 그 제목 직전에 자동으로 <hr>을
    // 넣는 지점이 바로 이 구분선 — 사용자가 지금까지 수동으로 링크를
    // 넣어오던 자리와 정확히 동일한 위치(실제 발행 게시글 3~4건을
    // 사용자가 직접 비교해 확인한 패턴). splitBodyAtNthH2로 그 경계에서
    // part2를 한 번 더 쪼개 가운데 끼워 넣는다. 분할 실패(AI가 대분류/
    // 중분류 개수 규칙을 정확히 안 지킨 예외 상황) 시에는 조용히 건너뛰고
    // 기존처럼 part2를 통째로 붙여넣어 발행 자체는 막히지 않도록 한다.
    const bodyLinkUrlRaw = (content.bodyLink && String(content.bodyLink.url || '').trim()) || '';
    const h2Split = bodyLinkUrlRaw ? splitBodyAtNthH2(part2, 1) : null;
    if (h2Split) {
      await pasteHtml(buildBodyHtml(h2Split.before, editorFont, iconCycler, postStylePreset), '본문(중분류1)');
      await pasteHtml('<hr>', '본문 중간 구분선');
      const bodyLinkSafeUrl = /^https?:\/\//i.test(bodyLinkUrlRaw) ? bodyLinkUrlRaw : `https://${bodyLinkUrlRaw}`;
      const bodyLinkOk = await insertLinkCardAtCursor(publishWin, bodyLinkSafeUrl);
      writeLog(bodyLinkOk ? 'INFO' : 'WARN', 'PUBLISH', '본문 중간 링크 카드 삽입', bodyLinkOk ? 'OK' : 'FAIL/SKIP');
      await pasteHtml(buildBodyHtml(h2Split.after, editorFont, iconCycler, postStylePreset), '본문(대분류2 제목)');
    } else {
      if (bodyLinkUrlRaw) {
        writeLog('WARN', 'PUBLISH', '본문 중간 링크 카드 삽입 생략(구조 분할 실패)', 'part2 내 대분류2 제목을 찾지 못함');
      }
      await pasteHtml(buildBodyHtml(part2, editorFont, iconCycler, postStylePreset), '본문(중분류1)');
    }
    await insertImgSection(imgs[2], '이미지3', { center: true, fixedSize: localFixedSize(imgs[2]) });
    if (bonusSet.has(2) && imgs[7]) await insertImgSection(imgs[7], '이미지3-보너스', { center: true, fixedSize: localFixedSize(imgs[7]) });
    usedMidImages = true;
  }
  if (part3) {
    await pasteHtml(buildBodyHtml(part3, editorFont, iconCycler, postStylePreset), '본문(중분류2)');
    await insertImgSection(imgs[3], '이미지4', { center: true, fixedSize: localFixedSize(imgs[3]) });
    if (bonusSet.has(3) && imgs[8]) await insertImgSection(imgs[8], '이미지4-보너스', { center: true, fixedSize: localFixedSize(imgs[8]) });
    usedMidImages = true;
  }
  await pasteHtml(buildBodyHtml(part4, editorFont, iconCycler, postStylePreset), '본문(대분류2)');
  if (!usedMidImages) {
    await insertImgSection(imgs[1], '이미지2', { center: true, fixedSize: localFixedSize(imgs[1]) });
    if (bonusSet.has(1) && imgs[6]) await insertImgSection(imgs[6], '이미지2-보너스', { center: true, fixedSize: localFixedSize(imgs[6]) });
    await insertImgSection(imgs[2], '이미지3', { center: true, fixedSize: localFixedSize(imgs[2]) });
    if (bonusSet.has(2) && imgs[7]) await insertImgSection(imgs[7], '이미지3-보너스', { center: true, fixedSize: localFixedSize(imgs[7]) });
    await insertImgSection(imgs[3], '이미지4', { center: true, fixedSize: localFixedSize(imgs[3]) });
    if (bonusSet.has(3) && imgs[8]) await insertImgSection(imgs[8], '이미지4-보너스', { center: true, fixedSize: localFixedSize(imgs[8]) });
  }

  // 제휴 광고 — 본문 아래(위치 설정 'body'|'both'일 때만, 기본값)
  if (affiliateAd && (affiliateAd.position === 'body' || affiliateAd.position === 'both')) {
    await insertAffiliateAd('제휴 광고(본문 아래)');
  }

  // 이미지 5 (마무리 시작 지점 — 2026-07-07: 기존엔 마무리 "뒤"였으나
  // 마무리를 읽는 도중 시각적 전환을 주도록 마무리 "시작 지점"으로 변경)
  await insertImgSection(imgs[4], '이미지5', { center: true, fixedSize: localFixedSize(imgs[4]) });
  if (bonusSet.has(4) && imgs[9]) await insertImgSection(imgs[9], '이미지5-보너스', { center: true, fixedSize: localFixedSize(imgs[9]) });
  // 마무리
  await pasteHtml(buildConclusionHtml(content.conclusion, editorFont, iconCycler, postStylePreset), '마무리');
  // 관련 사이트 링크 섹션 — 2026-07-23: 게시 직전 실제 접속 가능한
  // 주소만 검증해 남기고(존재하지 않는 사이트는 자동 제외), 남은 게 있을 때만 삽입
  const verifiedLinks = await filterReachableLinks(content.links);
  if (verifiedLinks.length > 0) {
    await pasteHtml(buildLinksHtml(verifiedLinks, editorFont), '관련 사이트');
  }

  // ── 에디터 폰트 적용 (본문 전체 선택 후 상단 서식 툴바에서 실제 클릭) ──
  // (2026-07-02) 인라인 font-family CSS는 과거 SE2 execCommand 붙여넣기
  // 경로에서 스타일이 제거되던 것과 같은 이유로 반영되지 않았던 것으로
  // 추정. 이번엔 실제 사용자가 하듯 전체 선택(Ctrl+A) 후 툴바의 "서체 변경"
  // 버튼 → 드롭다운에서 목표 폰트 옵션을 진짜 마우스 클릭으로 선택.
  // 버튼 셀렉터는 실제 네이버 에디터 DOM Inspect로 확인한 값:
  //   토글 버튼: button[data-name="font-family"][data-type="label-select"]
  //   옵션 버튼: button[data-name="font-family"][data-role="option"]
  //             (하위 span.se-toolbar-option-label 텍스트로 폰트명 매칭)
  if (editorFont) {
    publishWin.webContents.focus();
    await sleep(150);

    // (2026-07-02) focusBodyEditor()로 특정 컴포넌트(se-module-text) 안쪽에
    // 커서를 두면 Cmd/Ctrl+A가 "그 컴포넌트 안"만 선택하고 전체 문서를
    // 선택하지 못함(SE3가 컴포넌트별로 로컬 편집 영역을 가짐). 실제
    // 사용자가 수동 테스트로 확인한 대로, 모든 컴포넌트 바깥의 "빈 캔버스
    // 영역"을 클릭해야 문서 전체 선택 스코프로 포커스가 잡힘.
    // (2026-07-03) 1차 시도는 scrollIntoView({block:'end'})로 마지막
    // 컴포넌트의 "아래쪽"을 노렸는데, block:'end'는 그 컴포넌트의 하단을
    // 뷰포트 맨 아래에 딱 붙여버려서 정작 클릭할 빈 공간이 화면 밖으로
    // 밀려남(좌표 y가 창 높이(860)에 거의 딱 붙어 있었던 게 그 증거).
    // block:'center'로 바꿔 아래쪽 여백을 확보하고, 클릭 좌표도 뷰포트
    // 높이를 넘지 않도록 clamp 처리.
    await publishWin.webContents.executeJavaScript(`
      (function() {
        var comps = document.querySelectorAll('.se-component');
        if (comps.length) comps[comps.length - 1].scrollIntoView({ block: 'center' });
      })()
    `).catch(() => null);
    await sleep(400); // 스크롤 안정화 대기

    const emptyAreaPos = await publishWin.webContents.executeJavaScript(`
      (function() {
        var comps = document.querySelectorAll('.se-component');
        if (!comps.length) return null;
        var last = comps[comps.length - 1];
        var r = last.getBoundingClientRect();
        var y = Math.min(r.bottom + 60, window.innerHeight - 30);
        return { x: Math.round(r.left + 20), y: Math.round(y) };
      })()
    `).catch(() => null);
    writeLog('INFO', 'PUBLISH', '폰트 적용 - 빈 영역 좌표 조회', JSON.stringify(emptyAreaPos));

    if (emptyAreaPos) {
      publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: emptyAreaPos.x, y: emptyAreaPos.y, button: 'left', clickCount: 1 });
      publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: emptyAreaPos.x, y: emptyAreaPos.y, button: 'left', clickCount: 1 });
      writeLog('INFO', 'PUBLISH', '폰트 적용 - 빈 영역 클릭', JSON.stringify(emptyAreaPos));
      await sleep(300);
    } else {
      // 폴백: 기존 방식(특정 컴포넌트 포커스)이라도 시도
      const fontFocusResult = await focusBodyEditor();
      writeLog('WARN', 'PUBLISH', '폰트 적용 - 빈 영역 못 찾음, 폴백 포커스', String(fontFocusResult));
      await sleep(300);
    }

    publishWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: [SELECT_ALL_MOD] });
    publishWin.webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'A', modifiers: [SELECT_ALL_MOD] });
    writeLog('INFO', 'PUBLISH', '폰트 적용 - 전체 선택(' + SELECT_ALL_MOD + '+A)');
    await sleep(300);

    // 2026-07-13: 재시도 추가(5회, 350ms)
    const fontBtnPos = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
      (function() {
        var btn = document.querySelector('button[data-name="font-family"][data-type="label-select"]');
        if (!btn) return null;
        var r = btn.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return null;
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()
    `).catch(() => null),
      (v) => !!v,
      5, 350
    );
    writeLog('INFO', 'PUBLISH', '폰트 버튼 조회', JSON.stringify(fontBtnPos));

    if (fontBtnPos) {
      publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: fontBtnPos.x, y: fontBtnPos.y, button: 'left', clickCount: 1 });
      publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: fontBtnPos.x, y: fontBtnPos.y, button: 'left', clickCount: 1 });
      await sleep(400);

      // 2026-07-13: 재시도 추가(5회, 350ms)
      const fontOptResult = await retryUntilFound(
        () => publishWin.webContents.executeJavaScript(`
        (function() {
          var target = ${JSON.stringify(editorFont)};
          var opts = Array.from(document.querySelectorAll('button[data-name="font-family"][data-role="option"]'));
          var match = opts.find(function(b) {
            var label = b.querySelector('.se-toolbar-option-label');
            var t = label ? (label.textContent || '').trim() : (b.textContent || '').trim();
            return t === target;
          });
          if (!match) {
            var dbg = opts.slice(0, 12).map(function(b) {
              var l = b.querySelector('.se-toolbar-option-label');
              return l ? (l.textContent || '').trim() : '?';
            }).join(' / ');
            return { found: false, debug: dbg };
          }
          var r = match.getBoundingClientRect();
          return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()
      `).catch((e) => ({ found: false, debug: 'js_err:' + e.message })),
        (v) => v && v.found,
        5, 350
      );

      writeLog('INFO', 'PUBLISH', '폰트 옵션 조회', JSON.stringify(fontOptResult));

      if (fontOptResult && fontOptResult.found) {
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: fontOptResult.x, y: fontOptResult.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: fontOptResult.x, y: fontOptResult.y, button: 'left', clickCount: 1 });
        writeLog('INFO', 'PUBLISH', '폰트 옵션 클릭', JSON.stringify(fontOptResult));
        await sleep(500);
      } else {
        writeLog('WARN', 'PUBLISH', '폰트 옵션 찾기 실패 — 인라인 CSS만 적용된 상태로 유지');
      }
    } else {
      writeLog('WARN', 'PUBLISH', '폰트 버튼 찾기 실패 — 인라인 CSS만 적용된 상태로 유지');
    }
  }

  // ── ③ 태그 입력 (2026-07-15 비활성화) ───────────────────────
  // 발행 버튼을 누르기 전 화면에는 실제 해시태그 입력창이 존재하지
  // 않음(진짜 입력창은 발행 버튼 클릭 후 열리는 패널 안에만 있음).
  // 이 블록은 항상 페이지 안의 "그나마 비슷해 보이는" 다른 요소를
  // 잘못 붙잡아 왔음 — 처음엔 '전체 글감' 검색창(2026-07-15 오전),
  // 매칭 조건을 보강한 뒤에는 본문 내 다른 요소(추정: SmartEditor
  // 인라인 해시태그 자동완성)로 오작동 대상만 바뀜(2026-07-15 저녁,
  // 수동으로 '전체 글감' 패널을 접은 상태에서 재현). 근본 원인은
  // 이 블록 자체가 존재할 이유가 없다는 것 — 태그는 발행 버튼을
  // 누른 뒤 열리는 패널 안의 '④ 발행 패널 태그 입력' 로직이 이미
  // 정상적으로 처리하고 있어 이 블록 없이도 기능 손실이 없음.
  if (false && tagList.length > 0) {
    await new Promise(r => setTimeout(r, 600));

    // 페이지 하단으로 스크롤 → 태그 input 노출
    await publishWin.webContents.executeJavaScript(
      'window.scrollTo(0, document.body.scrollHeight);'
    ).catch(() => {});
    await new Promise(r => setTimeout(r, 500));

    // 태그 input 탐색: placeholder 다국어 + 클래스명 fallback
    // 2026-07-13: 재시도 추가(6회, 400ms) — 다른 PC에서 렌더링이 늦어 이
    // 시점에 아직 input이 없을 수 있음.
    const tagInfo = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
      (function() {
        var inputs = Array.from(document.querySelectorAll('input, textarea'));
        var tagKw = ['태그', 'tag', 'Tag', '해시태그', 'hashtag'];
        var excludeKw = ['글감', '검색', 'search'];
        function isExcludedInput(inp) {
          var ph = (inp.placeholder||'').toLowerCase();
          var cls = (inp.className||'').toLowerCase();
          return excludeKw.some(function(k){ return ph.includes(k.toLowerCase()) || cls.includes(k.toLowerCase()); });
        }
        // 1순위: placeholder에 태그 관련 단어 포함 (글감/검색 계열 제외)
        var found = inputs.find(function(inp) {
          if (isExcludedInput(inp)) return false;
          return tagKw.some(function(k) { return (inp.placeholder||'').toLowerCase().includes(k.toLowerCase()); });
        });
        // 2순위: 클래스명에 'tag' 포함 (글감/검색 계열 제외)
        if (!found) {
          found = inputs.find(function(inp) {
            if (isExcludedInput(inp)) return false;
            return (inp.className||'').toLowerCase().includes('tag');
          });
        }
        // 2026-07-15: 3순위(가장 아래쪽 input 무조건 선택) 폴백 제거 —
        // 네이버가 에디터 하단에 '전체 글감' 검색창을 추가한 뒤로 이 폴백이
        // 그 검색창을 태그 입력창으로 오인해 해시태그를 붙여넣고 엔터를 치는
        // 오작동이 실사용 중 발견됨. 확실한 매칭(1·2순위)이 없으면 이 단계는
        // 건너뛰고, 태그는 발행 패널 안의 재시도 로직(하단 '④ 발행 패널
        // 태그 입력')에서 처리한다.
        if (!found) {
          return { found: false, list: inputs.map(function(e,i){ return i+':'+e.placeholder+':y='+Math.round(e.getBoundingClientRect().top); }).join(' | ') };
        }
        var r = found.getBoundingClientRect();
        // 화면 밖에 있으면 스크롤해서 보이게
        found.scrollIntoView({ block: 'center' });
        return { found: true, x: Math.round(r.left + 30), y: Math.round(r.top + r.height/2), ph: found.placeholder };
      })()
    `).catch(() => null),
      (v) => v && v.found,
      6, 400
    );
    writeLog('INFO', 'PUBLISH', '태그 input', tagInfo ? JSON.stringify(tagInfo) : 'null');

    if (tagInfo && tagInfo.found) {
      await new Promise(r => setTimeout(r, 300));
      publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: tagInfo.x, y: tagInfo.y, button: 'left', clickCount: 1 });
      publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: tagInfo.x, y: tagInfo.y, button: 'left', clickCount: 1 });
      await new Promise(r => setTimeout(r, 400));
      // 태그는 쉼표 구분으로 한 번에 입력
      const tagStr = tagList.slice(0, 30).join(',');
      clipboard.writeText(tagStr);
      publishWin.webContents.paste();
      await new Promise(r => setTimeout(r, 300));
      publishWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      publishWin.webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'Return' });
      writeLog('INFO', 'PUBLISH', '태그 paste 완료', tagStr.slice(0, 80));
    } else {
      writeLog('WARN', 'PUBLISH', '태그 input 못 찾음', tagInfo?.list?.slice(0, 200) || '');
    }
  }

  // ── ④ 발행 버튼 클릭 → 발행 패널 자동 설정 ─────────────────
  await sleep(800);

  // 에디터 상단 발행 버튼 클릭
  // 2026-07-13: 재시도 추가(6회, 400ms) — 매 발행마다 항상 거치는 지점이라
  // 실패 시 파급력이 큼.
  const publishBtnPos = await retryUntilFound(
    () => publishWin.webContents.executeJavaScript(`
    (function() {
      var btns = Array.from(document.querySelectorAll('button, [role="button"]'));
      var found = btns.find(function(b) {
        var t = (b.textContent || '').trim();
        return (t === '발행' || t.startsWith('발행')) && b.getBoundingClientRect().top < 200;
      });
      if (!found) return null;
      var r = found.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  `).catch(() => null),
    (v) => !!v,
    6, 400
  );

  if (publishBtnPos) {
    publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: publishBtnPos.x, y: publishBtnPos.y, button: 'left', clickCount: 1 });
    publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: publishBtnPos.x, y: publishBtnPos.y, button: 'left', clickCount: 1 });
    writeLog('INFO', 'PUBLISH', '발행 버튼 클릭', `x=${publishBtnPos.x} y=${publishBtnPos.y}`);
    await sleep(2200);  // 패널 애니메이션 대기
  } else {
    writeLog('WARN', 'PUBLISH', '발행 버튼 못 찾음 — 패널 설정 건너뜀');
  }

  // 발행 패널이 열렸으면 카테고리·공개설정·태그 자동 입력
  if (publishBtnPos) {
    // ── 카테고리 설정 (React fiber 직접 호출 방식) ─────────────
    if (category) {
      // ① <select> 직접 변경 시도
      // 2026-07-13: 재시도 추가(6회, 400ms) — 발행 패널이 카테고리 목록까지
      // 완전히 그려지기 전에 조회되면 못 찾을 수 있음.
      const catResult = await retryUntilFound(
        () => publishWin.webContents.executeJavaScript(`
        (function() {
          var cat = ${JSON.stringify(category)};

          // React fiber onClick 헬퍼
          function reactClick(el) {
            var key = Object.keys(el).find(function(k){ return k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'); });
            if (!key) return false;
            var fiber = el[key];
            while (fiber) {
              if (fiber.memoizedProps && fiber.memoizedProps.onClick) {
                try { fiber.memoizedProps.onClick({ preventDefault: function(){}, stopPropagation: function(){} }); return true; } catch(e) {}
              }
              fiber = fiber.return;
            }
            return false;
          }

          // ① <select> 직접 변경
          var sel = document.querySelector('select');
          if (sel) {
            var opt = Array.from(sel.options).find(function(o){ return o.textContent.trim().includes(cat); });
            if (opt) {
              sel.value = opt.value;
              sel.dispatchEvent(new Event('change', { bubbles: true }));
              sel.dispatchEvent(new Event('input',  { bubbles: true }));
              return 'SELECT_OK:' + opt.textContent.trim();
            }
          }

          // ② 드롭다운 항목 탐색 (스크롤 포함) → scrollIntoView + reactClick + 좌표 반환
          // 2026-07-16 추가: 사용자 카테고리 이름이 네이버 자체 내장 기능
          // (예: "내돈내산 상품 첨부" 툴바 버튼)과 우연히 같은 단어를 포함할
          // 경우, 문서 전체 substring 매칭이 그 기능 버튼을 잘못 클릭해
          // "내돈내산 기능 이용안내" 같은 전혀 다른 동의 팝업을 띄우고
          // 이후 발행 패널 전체가 막히는 문제가 실사용 중 발견됨. 네이버
          // 내장 기능 특유의 문구("상품 첨부")가 포함된 후보는 제외한다.
          var items = Array.from(document.querySelectorAll('li, [role="option"], [role="listitem"]'));
          var target = items.find(function(el) {
            var txt = (el.textContent||'').trim();
            if (txt.includes('상품 첨부')) return false;
            return txt.includes(cat);
          });
          if (target) {
            target.scrollIntoView({ block: 'nearest' });
            var r = target.getBoundingClientRect();
            reactClick(target);
            return { method: 'fiber_item', ok: true, txt: target.textContent.trim(),
                     x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) };
          }

          // ③ 드롭다운 버튼 탐색 → 좌표만 반환 (JS click 없음, sendInputEvent로 열기)
          var SYSTEM_BTN = /^(전체보기|저장|발행|예약|취소|닫기|전체공개|비공개|이웃공개|서로이웃|댓글|공감|검색|링크|외부|CCL|설정|새 글|관리|통계|기본 서체|사진|MYBOX|동영상|스티커|인용구|구분선|파일|일정)$/;
          var dropBtn = null;
          // categ 클래스 우선
          dropBtn = Array.from(document.querySelectorAll('[class*="categ"], [class*="Categ"]')).find(function(el) {
            return el.getBoundingClientRect().height > 0;
          });
          if (!dropBtn) {
            // 발행 패널 버튼 중 시스템 버튼 제외
            dropBtn = Array.from(document.querySelectorAll('button')).find(function(el) {
              var t = (el.textContent||'').trim();
              var r = el.getBoundingClientRect();
              return r.height > 0 && r.top < 700 && !SYSTEM_BTN.test(t) && t.length > 0 && t.length <= 20;
            });
          }
          if (dropBtn) {
            var r = dropBtn.getBoundingClientRect();
            return { method: 'open_btn', x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) };
          }

          return 'CAT_NOT_FOUND';
        })()
      `).catch(() => 'ERR'),
        (v) => v && v !== 'ERR' && v !== 'CAT_NOT_FOUND',
        6, 400
      );
      writeLog('INFO', 'PUBLISH', '카테고리 설정', JSON.stringify(catResult).slice(0, 150));

      if (catResult && typeof catResult === 'object' && catResult.method === 'open_btn') {
        // 드롭다운 열기 → 항목 선택
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: catResult.x, y: catResult.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: catResult.x, y: catResult.y, button: 'left', clickCount: 1 });
        await sleep(700);
        // 2026-07-13: 재시도 추가(5회, 400ms)
        const catOptResult = await retryUntilFound(
          () => publishWin.webContents.executeJavaScript(`
          (function() {
            var cat = ${JSON.stringify(category)};
            function reactClick(el) {
              var key = Object.keys(el).find(function(k){ return k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'); });
              if (!key) return false;
              var fiber = el[key];
              while (fiber) {
                if (fiber.memoizedProps && fiber.memoizedProps.onClick) {
                  try { fiber.memoizedProps.onClick({ preventDefault: function(){}, stopPropagation: function(){} }); return true; } catch(e) {}
                }
                fiber = fiber.return;
              }
              return false;
            }
            var items = Array.from(document.querySelectorAll('li, [role="option"]'));
            var target = items.find(function(el) {
              var txt = (el.textContent||'').trim();
              // 2026-07-16 추가: 네이버 내장 "내돈내산 상품 첨부" 기능 제외 (위와 동일 이유)
              if (txt.includes('상품 첨부')) return false;
              return txt.includes(cat);
            });
            if (!target) return { ok: false, debug: '항목없음' };
            target.scrollIntoView({ block: 'nearest' });
            var r = target.getBoundingClientRect();
            reactClick(target);
            return { ok: true, x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2), txt: target.textContent.trim() };
          })()
        `).catch(() => ({ ok: false })),
          (v) => v && v.ok,
          5, 400
        );
        if (catOptResult && catOptResult.ok) {
          publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: catOptResult.x, y: catOptResult.y, button: 'left', clickCount: 1 });
          publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: catOptResult.x, y: catOptResult.y, button: 'left', clickCount: 1 });
          writeLog('INFO', 'PUBLISH', '카테고리 옵션 클릭', catOptResult.txt);
          await sleep(400);
        }
      } else if (catResult && typeof catResult === 'object' && catResult.x) {
        // fiber_item의 sendInputEvent fallback
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: catResult.x, y: catResult.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: catResult.x, y: catResult.y, button: 'left', clickCount: 1 });
        await sleep(400);
      }
    }

    // ── 공개/비공개 설정 (전체공개 / 비공개만 지원) ─────────────
    // (2026-07-02) DOM checked 속성 + change/input 이벤트만으로는 리액트 내부
    // 상태가 갱신되지 않아(리액트는 라디오/체크박스 onChange를 내부적으로 click
    // 이벤트 기반 합성 이벤트로 처리) 로그는 성공으로 찍혀도 실제 발행 값은
    // 바뀌지 않는 문제가 있었음. 발행/카테고리/태그/썸네일 정렬 버튼과 동일하게
    // 실제 좌표에 마우스 클릭(mouseDown+mouseUp)을 시뮬레이션하고, 클릭 후
    // checked 상태를 재조회해 실제로 반영됐는지 검증한다. 태그 입력 등 후속
    // 상호작용 중 값이 되돌아가는 경우가 있어, 최종 발행 버튼 클릭 직전에도
    // 한 번 더 호출해 재확정한다.
    const visTarget = visibility === 'private' ? '비공개' : '전체공개';
    const applyVisibility = async (logLabel) => {
      // 2026-07-16: 완전자동 루프 연속 실행 시 발행 패널 렌더링이 늦어
      // 이 라디오 자체가 아직 안 뜬 상태에서 조회되는 경우가 있어(공개설정
      // 조회 시 후보가 0개로 나오는 사례 확인) 재시도 횟수를 늘림.
      for (let attempt = 0; attempt < 5; attempt++) {
        // 1) 이미 선택돼 있는지 + 클릭할 좌표 한 번에 조회
        const info = await publishWin.webContents.executeJavaScript(`
          (function() {
            var target = ${JSON.stringify(visTarget)};
            var radios = Array.from(document.querySelectorAll('input[type="radio"]'));
            function labelOf(r) { return r.id ? document.querySelector('label[for="' + r.id + '"]') : null; }

            for (var i = 0; i < radios.length; i++) {
              var r = radios[i];
              var lbl = labelOf(r);
              var t = lbl ? (lbl.textContent||'').trim() : '';
              if (t === target && r.checked) return { already: true };
            }

            for (var i = 0; i < radios.length; i++) {
              var r = radios[i];
              var lbl = labelOf(r);
              var t = lbl ? (lbl.textContent||'').trim() : '';
              if (t !== target) continue;
              var el = lbl;
              var rect = el ? el.getBoundingClientRect() : { width: 0, height: 0 };
              if (!el || rect.width === 0 || rect.height === 0) { el = r; rect = r.getBoundingClientRect(); }
              if (rect.width === 0 || rect.height === 0) continue;
              el.scrollIntoView({ block: 'nearest' });
              rect = el.getBoundingClientRect();
              return { found: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
            }

            // 부모 텍스트 매칭 폴백 (label 연결이 없는 커스텀 마크업 대비)
            for (var i = 0; i < radios.length; i++) {
              var r = radios[i];
              var el2 = r.parentElement;
              for (var d = 0; d < 3 && el2; d++) {
                var t2 = (el2.textContent || '').replace(/\\s+/g, ' ').trim();
                if (t2 === target) {
                  var rect2 = el2.getBoundingClientRect();
                  if (rect2.width > 0 && rect2.height > 0) {
                    return { found: true, x: Math.round(rect2.left + rect2.width / 2), y: Math.round(rect2.top + rect2.height / 2) };
                  }
                }
                el2 = el2.parentElement;
              }
            }

            // 2026-07-16 추가: 실패 원인을 다음 실패 시 바로 특정할 수 있도록
            // 디버그 정보 확장 — 캡차 iframe이 실제로 화면을 덮고 있는지,
            // 그 시점에 화면에 보이는 버튼들이 뭐가 있는지까지 같이 남긴다.
            var captchaFrame = document.querySelector('iframe[id*="ncaptcha"]');
            var captchaInfo = 'no-iframe';
            if (captchaFrame) {
              var cr = captchaFrame.getBoundingClientRect();
              var cs = window.getComputedStyle(captchaFrame);
              captchaInfo = 'w=' + Math.round(cr.width) + ',h=' + Math.round(cr.height) + ',display=' + cs.display + ',visibility=' + cs.visibility;
            }
            var visibleBtns = Array.from(document.querySelectorAll('button'))
              .filter(function(b) { var r = b.getBoundingClientRect(); return r.top > 200 && r.height > 0; })
              .map(function(b) { return (b.textContent || '').trim().slice(0, 15); })
              .slice(0, 10).join('|');
            var dbg = 'radios=' + radios.length + ' captcha[' + captchaInfo + '] visibleBtns[' + visibleBtns + ']';
            return { found: false, debug: dbg };
          })()
        `).catch(() => ({ found: false, debug: 'js_err' }));

        if (info && info.already) {
          writeLog('INFO', 'PUBLISH', logLabel, 'ALREADY_OK:' + visTarget);
          return 'ALREADY_OK';
        }

        if (!info || !info.found) {
          writeLog('WARN', 'PUBLISH', logLabel + ' 시도' + (attempt + 1), 'NOT_FOUND:' + (info && info.debug));
          if (attempt < 4) await sleep(400);
          continue;
        }

        // 2) 실제 마우스 클릭 (리액트가 인식하는 진짜 click 이벤트)
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: info.x, y: info.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: info.x, y: info.y, button: 'left', clickCount: 1 });
        await sleep(250);

        // 3) 클릭 후 실제 반영 여부 검증
        const verified = await publishWin.webContents.executeJavaScript(`
          (function() {
            var target = ${JSON.stringify(visTarget)};
            var radios = Array.from(document.querySelectorAll('input[type="radio"]'));
            for (var i = 0; i < radios.length; i++) {
              var r = radios[i];
              var lbl = r.id ? document.querySelector('label[for="' + r.id + '"]') : null;
              var t = lbl ? (lbl.textContent||'').trim() : '';
              if (t === target) return r.checked;
            }
            return false;
          })()
        `).catch(() => false);

        writeLog('INFO', 'PUBLISH', logLabel + ' 시도' + (attempt + 1), 'CLICKED@' + info.x + ',' + info.y + ' verified=' + verified);
        if (verified) return 'VERIFIED_OK';
        if (attempt < 4) await sleep(300);
      }
      writeLog('WARN', 'PUBLISH', logLabel, 'FAILED_ALL_ATTEMPTS:' + visTarget);
      return 'FAILED';
    };

    await sleep(400);
    await applyVisibility('공개설정');

    // ── 발행 패널 태그 입력 (재시도 방식) ────────────────────────
    if (tagList.length > 0) {
      let panelTagPos = null;
      for (let tagAttempt = 0; tagAttempt < 8; tagAttempt++) {
        panelTagPos = await publishWin.webContents.executeJavaScript(`
          (function() {
            // 방법 1: input/textarea — placeholder에 '태그' 포함
            var inputs = Array.from(document.querySelectorAll('input, textarea'));
            var inp = inputs.find(function(el) {
              var r = el.getBoundingClientRect();
              var ph = (el.placeholder||'').toLowerCase();
              // 2026-07-16 추가: '글감'/'검색' 계열은 제외 — ①번 태그 입력
              // 블록(2026-07-15)과 동일한 문제가 이 블록(④번, 발행 패널
              // 안)에도 있을 수 있어 동일하게 적용.
              if (ph.includes('글감') || ph.includes('검색')) return false;
              return r.height > 0 && (ph.includes('태그') || ph.includes('tag') || ph.includes('해시'));
            });
            if (inp) {
              inp.scrollIntoView({ block: 'center' });
              inp.focus();
              var r = inp.getBoundingClientRect();
              return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), kind: 'input', ph: inp.placeholder };
            }
            // 방법 2: contenteditable — class/placeholder에 'tag' 포함
            var ces = Array.from(document.querySelectorAll('[contenteditable="true"], [contenteditable=""]'));
            var ce = ces.find(function(el) {
              var r = el.getBoundingClientRect();
              var cls = (el.className||'').toLowerCase();
              var ph = (el.getAttribute('placeholder')||el.getAttribute('data-placeholder')||'').toLowerCase();
              // 2026-07-16 추가: '글감'/'검색' 계열 제외
              if (ph.includes('글감') || ph.includes('검색') || cls.includes('search')) return false;
              return r.height > 0 && (cls.includes('tag') || ph.includes('태그') || ph.includes('tag'));
            });
            if (ce) {
              ce.scrollIntoView({ block: 'center' });
              ce.focus();
              var r = ce.getBoundingClientRect();
              return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), kind: 'contenteditable' };
            }
            // 디버그: 보이는 모든 input placeholder
            var dbg = Array.from(document.querySelectorAll('input, textarea, [contenteditable]'))
              .filter(function(e){ return e.getBoundingClientRect().height > 0; })
              .map(function(e){ return (e.placeholder||e.getAttribute('placeholder')||e.className||'').slice(0,30); })
              .filter(Boolean).join(' | ');
            return { kind: 'NOT_FOUND', debug: dbg };
          })()
        `).catch(() => null);

        if (panelTagPos && panelTagPos.kind !== 'NOT_FOUND') break;
        writeLog('WARN', 'PUBLISH', '패널 태그 재시도 ' + (tagAttempt+1), panelTagPos?.debug || '');
        await sleep(500);
      }

      writeLog('INFO', 'PUBLISH', '패널 태그 input', panelTagPos ? JSON.stringify(panelTagPos) : 'null');

      if (panelTagPos && panelTagPos.kind !== 'NOT_FOUND') {
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: panelTagPos.x, y: panelTagPos.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: panelTagPos.x, y: panelTagPos.y, button: 'left', clickCount: 1 });
        await sleep(400);
        // 태그 한 개씩 입력 + Enter (# 기호는 제거하고 입력)
        for (const tag of tagList.slice(0, 30)) {
          const cleanTag = (tag || '').replace(/^#+/, '').trim();
          if (!cleanTag) continue;
          clipboard.writeText(cleanTag);
          publishWin.webContents.paste();
          await sleep(250);
          publishWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
          publishWin.webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'Return' });
          await sleep(250);
        }
        writeLog('INFO', 'PUBLISH', '패널 태그 입력 완료', `${tagList.length}개`);
      }
    }

    // ── 최종 발행 직전, 공개 설정 재확인 ────────────────────────
    // 태그 입력 등 후속 상호작용 중 패널이 공개설정을 기본값으로 되돌리는
    // 경우가 있어(2026-07-02 확인), 발행 버튼을 찾기 직전에 한 번 더 확정한다.
    await applyVisibility('공개설정(최종 확인)');

    // ── 네이버 자체 "예약" 발행 설정 (2026-07-03) ────────────────
    // reserveAt이 있으면, 최종 발행 버튼을 누르기 전에 네이버 에디터의
    // "발행 시간" 옵션을 "예약"으로 바꾸고 날짜/시(時)/분(分)을 맞춘다.
    // DOM 구조는 실제 사용자 확인(스크린샷+DOM 캡처)으로 확보한 셀렉터:
    //   예약 라디오: input#radio_time2[name="radio_time"][value="pre"]
    //   날짜 입력(readonly, 클릭 시 jQuery UI 달력): input[class*="input_date"]
    //   시(時) select: select[class*="hour_option"]
    //   분(分) select: select[class*="minute_option"] — 10분 단위(00/10/.../50)만 존재
    if (reserveAt) {
      // 분은 네이버가 10분 단위만 지원하므로 가장 가까운 단위로 반올림
      // (Date의 자동 롤오버를 이용해 시/일 단위 넘어가는 경우까지 안전하게 처리)
      const targetDate = new Date(reserveAt);
      targetDate.setSeconds(0, 0);
      targetDate.setMinutes(Math.round(targetDate.getMinutes() / 10) * 10);

      // 1) "예약" 라디오 클릭
      // 2026-07-13: 재시도 추가(5회, 350ms)
      const reserveRadioPos = await retryUntilFound(
        () => publishWin.webContents.executeJavaScript(`
        (function() {
          var radio = document.querySelector('input#radio_time2[name="radio_time"][value="pre"]')
            || document.querySelector('input[data-testid="preTimeRadioBtn"]');
          if (!radio) return null;
          var label = radio.id ? document.querySelector('label[for="' + radio.id + '"]') : null;
          var target = label || radio;
          target.scrollIntoView({ block: 'center' });
          var r = target.getBoundingClientRect();
          return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch(() => null),
        (v) => !!v,
        5, 350
      );
      if (reserveRadioPos) {
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: reserveRadioPos.x, y: reserveRadioPos.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: reserveRadioPos.x, y: reserveRadioPos.y, button: 'left', clickCount: 1 });
        writeLog('INFO', 'PUBLISH', '예약 라디오 클릭', JSON.stringify(reserveRadioPos));
        await sleep(600);
      } else {
        writeLog('WARN', 'PUBLISH', '예약 라디오 못 찾음 — 즉시발행으로 진행될 수 있음');
      }

      // 2) 날짜 입력 클릭 → 달력 열기
      // 2026-07-13: 재시도 추가(5회, 350ms)
      const dateInputPos = await retryUntilFound(
        () => publishWin.webContents.executeJavaScript(`
        (function() {
          var inp = document.querySelector('input[class*="input_date"]');
          if (!inp) return null;
          inp.scrollIntoView({ block: 'center' });
          var r = inp.getBoundingClientRect();
          return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
        })()
      `).catch(() => null),
        (v) => !!v,
        5, 350
      );
      if (dateInputPos) {
        publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: dateInputPos.x, y: dateInputPos.y, button: 'left', clickCount: 1 });
        publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: dateInputPos.x, y: dateInputPos.y, button: 'left', clickCount: 1 });
        await sleep(500);

        // 달력 렌더링 대기 (페이드인 등으로 지연될 수 있어 짧은 간격으로 재시도) +
        // 화면 아래로 잘리면 스크롤 (사용자 확인 사항)
        for (let calTries = 0; calTries < 10; calTries++) {
          const calReady = await publishWin.webContents.executeJavaScript(`
            (function() {
              var cal = document.querySelector('.ui-datepicker');
              var title = document.querySelector('.ui-datepicker-title');
              if (cal && title) { cal.scrollIntoView({ block: 'center' }); return true; }
              return false;
            })()
          `).catch(() => false);
          if (calReady) break;
          await sleep(150);
        }
        await sleep(200);

        // 목표 월까지 이전/다음 화살표 클릭 (최대 24회 안전장치)
        const targetYM = targetDate.getFullYear() * 12 + targetDate.getMonth();
        for (let i = 0; i < 24; i++) {
          const monthInfo = await publishWin.webContents.executeJavaScript(`
            (function() {
              var titleEl = document.querySelector('.ui-datepicker-title');
              if (!titleEl) return null;
              var m = titleEl.textContent.match(/(\\d{4})\\D+(\\d{1,2})/);
              if (!m) return null;
              return { year: parseInt(m[1],10), month: parseInt(m[2],10) };
            })()
          `).catch(() => null);
          if (!monthInfo) break;
          const curYM = monthInfo.year * 12 + (monthInfo.month - 1);
          if (curYM === targetYM) break;
          const dir = curYM < targetYM ? 'next' : 'prev';
          const navBtnPos = await publishWin.webContents.executeJavaScript(`
            (function() {
              var el = document.querySelector('.ui-datepicker-${dir}');
              if (!el) return null;
              var r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
            })()
          `).catch(() => null);
          if (!navBtnPos) break;
          publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: navBtnPos.x, y: navBtnPos.y, button: 'left', clickCount: 1 });
          publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: navBtnPos.x, y: navBtnPos.y, button: 'left', clickCount: 1 });
          await sleep(250);
        }

        // 목표 날짜(일) 클릭 — 렌더링 지연 대비 짧은 간격으로 재시도
        const targetDay = targetDate.getDate();
        let dayPos = null;
        for (let dayTries = 0; dayTries < 10; dayTries++) {
          dayPos = await publishWin.webContents.executeJavaScript(`
            (function() {
              var targetDay = ${targetDay};
              // 네이버 예약 달력은 .ui-datepicker-calendar 클래스가 없고, 날짜 칸이 <table> 안의
              // <button class="ui-state-default">로 렌더됨 (2026-07-03 로그로 확인). 이전/다음달
              // 버튼(ui-datepicker-prev/next)은 ui-state-default 클래스가 없어 자동으로 제외됨.
              var links = Array.from(document.querySelectorAll('.ui-datepicker table button.ui-state-default'));
              var link = links.find(function(a) {
                var td = a.closest('td');
                if (td && td.className && td.className.indexOf('ui-state-disabled') !== -1) return false;
                return parseInt((a.textContent||'').trim(), 10) === targetDay;
              });
              if (!link) return null;
              link.scrollIntoView({ block: 'center' });
              var r = link.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return null;
              return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
            })()
          `).catch(() => null);
          if (dayPos) break;
          await sleep(200);
        }
        if (dayPos) {
          publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: dayPos.x, y: dayPos.y, button: 'left', clickCount: 1 });
          publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: dayPos.x, y: dayPos.y, button: 'left', clickCount: 1 });
          writeLog('INFO', 'PUBLISH', '예약 날짜 클릭', targetDate.toISOString().slice(0,10));
          await sleep(400);
        } else {
          writeLog('WARN', 'PUBLISH', '예약 날짜 못 찾음', String(targetDay));
          // 진단용: 실제 달력에 렌더된 날짜 링크 텍스트 목록 + 달력 HTML 일부를 남겨서
          // 텍스트 매칭 실패의 정확한 원인(요일 라벨 포함, other-month 중복, 구조 변경 등)을 확인
          const debugInfo = await publishWin.webContents.executeJavaScript(`
            (function() {
              var links = Array.from(document.querySelectorAll('.ui-datepicker table button'));
              var texts = links.map(function(a) {
                return {
                  raw: a.textContent,
                  trimmed: (a.textContent||'').trim(),
                  cls: a.className,
                  parentCls: a.parentElement ? a.parentElement.className : null
                };
              });
              var spans = Array.from(document.querySelectorAll('.ui-datepicker table span')).map(function(s) {
                return { trimmed: (s.textContent||'').trim(), cls: s.className, parentCls: s.parentElement ? s.parentElement.className : null };
              });
              var cal = document.querySelector('.ui-datepicker');
              return {
                linkCount: links.length,
                links: texts,
                disabledSpans: spans,
                calHTML: cal ? cal.outerHTML.slice(0, 2000) : null
              };
            })()
          `).catch((e) => ({ err: e.message }));
          writeLog('WARN', 'PUBLISH', '예약 날짜 디버그', JSON.stringify(debugInfo));
        }
      } else {
        writeLog('WARN', 'PUBLISH', '예약 날짜 입력 못 찾음');
      }

      // 3) 시(時)/분(分) select — 네이티브 <select>이므로 열린 팝업 좌표를 클릭하는
      //    방식은 불가능(옵션이 OS 레벨 팝업으로 렌더되어 좌표를 가질 수 없음).
      //    대신 select.value를 직접 지정하고 change 이벤트를 발생시킨다.
      const pickTimeUnit = async (classHint, targetText, logLabel) => {
        const result = await publishWin.webContents.executeJavaScript(`
          (function() {
            var sel = document.querySelector('select[class*="${classHint}"]');
            if (!sel) return { ok:false, reason:'select_not_found' };
            var target = '${targetText}';
            var stripZero = function(s) { return String(s).replace(/^0+(?=\\d)/, ''); };
            var opt = Array.from(sel.options).find(function(o) {
              return o.value === target ||
                     (o.textContent||'').trim() === target ||
                     stripZero(o.value) === stripZero(target) ||
                     stripZero((o.textContent||'').trim()) === stripZero(target);
            });
            if (!opt) return { ok:false, reason:'option_not_found' };
            sel.value = opt.value;
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok:true, value: opt.value };
          })()
        `).catch((e) => ({ ok:false, reason:'js_err:' + e.message }));
        if (result && result.ok) {
          writeLog('INFO', 'PUBLISH', logLabel + ' 선택', JSON.stringify(result));
          await sleep(300);
        } else {
          writeLog('WARN', 'PUBLISH', logLabel + ' 옵션 못 찾음', JSON.stringify(result));
        }
      };

      const hourStr   = String(targetDate.getHours()).padStart(2, '0');
      const minuteStr = String(targetDate.getMinutes()).padStart(2, '0');
      await pickTimeUnit('hour_option', hourStr, '예약 시(hour)');
      await pickTimeUnit('minute_option', minuteStr, '예약 분(minute)');

      await sleep(300);
    }

    // ── 최종 발행 버튼 클릭 ──────────────────────────────────
    await sleep(700);
    // 2026-07-13: 재시도 추가(8회, 400ms) — 이 발행 흐름에서 가장 중요한
    // 지점. 실패하면 발행 자체가 조용히 누락되므로 재시도 횟수를 가장
    // 넉넉하게 준다.
    const finalPublishBtn = await retryUntilFound(
      () => publishWin.webContents.executeJavaScript(`
      (function() {
        var all = Array.from(document.querySelectorAll('button'));
        // 패널 내부 발행 버튼: 상단 툴바(y<200) 제외한 모든 발행 버튼
        var candidates = all.filter(function(b) {
          var r = b.getBoundingClientRect();
          var t = (b.textContent||'').trim();
          return r.height > 0 && r.top >= 200 && (t === '발행' || t.startsWith('발행') || t === '확인');
        });
        if (!candidates.length) {
          // 폴백: y >= 100 이상 모든 발행 버튼 중 마지막
          candidates = all.filter(function(b) {
            var r = b.getBoundingClientRect();
            var t = (b.textContent||'').trim();
            return r.height > 0 && r.top >= 100 && (t === '발행' || t.startsWith('발행'));
          });
        }
        if (!candidates.length) return null;
        // y 좌표가 가장 큰 버튼(패널 하단 발행 버튼)
        var btn = candidates.reduce(function(a, b) {
          return b.getBoundingClientRect().top > a.getBoundingClientRect().top ? b : a;
        });
        var r = btn.getBoundingClientRect();
        return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2), txt: btn.textContent.trim() };
      })()
    `).catch(() => null),
      (v) => !!v,
      8, 400
    );

    // 2026-07-24 신규: 테스트 모드는 여기서 멈춘다 — 폰트/카테고리/공개설정/
    // 태그까지 실제 발행과 완전히 동일하게 자동화하되, 마지막 "발행" 버튼만
    // 누르지 않는다. 임시저장 버튼을 별도로 찾아 클릭하는 자동화가 필요
    // 없다는 게 이 방식의 장점 — 그냥 안 누르면 아무것도 게시되지 않는다.
    // 창도 닫지 않고 그대로 열어둬 개발자가 직접 검사(DevTools)한 뒤
    // 수동으로 닫을 수 있게 한다.
    if (testMode) {
      writeLog('INFO', 'PUBLISH', '[테스트 모드] 발행 버튼 클릭 생략 — 검사를 위해 창을 열어둠', finalPublishBtn ? finalPublishBtn.txt : '(발행 버튼 위치 미확인)');
    } else if (finalPublishBtn) {
      publishWin.webContents.sendInputEvent({ type: 'mouseDown', x: finalPublishBtn.x, y: finalPublishBtn.y, button: 'left', clickCount: 1 });
      publishWin.webContents.sendInputEvent({ type: 'mouseUp',   x: finalPublishBtn.x, y: finalPublishBtn.y, button: 'left', clickCount: 1 });
      writeLog('INFO', 'PUBLISH', '최종 발행 클릭', finalPublishBtn.txt);
      await sleep(2000);
      // 2026-07-08: 아래 publishWin.once('closed', ...) 핸들러가 DB 상태를
      // publishing → published/reserved로 갱신하는데, 지금까지는 이 창을
      // 프로그램이 직접 닫는 코드가 없어서(특히 기본값인 headless=true일 때는
      // 창이 보이지도 않아 사용자가 수동으로 닫을 수도 없음) 실제로는 네이버에
      // 정상 게시되었어도 앱에는 "발행중" 상태가 영구히 남는 버그가 있었음.
      // 발행 버튼 클릭이 확인된 시점에 명시적으로 닫아 상태 갱신을 보장한다.
      publishWin.close();
    } else {
      writeLog('WARN', 'PUBLISH', '최종 발행 버튼 못 찾음');
    }
  }

  // 창이 닫히면 상태 업데이트 (2026-07-24: 테스트 모드는 실제 발행이 아니므로
  // DB에 손대지 않는다 —애초에 postId가 없거나 검수 대기 원본을 건드리면 안 됨)
  if (!testMode) publishWin.once('closed', () => {
    try {
      const { getDB: gdb } = require('./src/db');
      const row = gdb().prepare('SELECT status FROM posts WHERE id=?').get(postId);
      if (row && row.status === 'publishing') {
        if (reserveAt) {
          // 네이버 자체 예약으로 등록된 상태 — 아직 실제로 발행된 것은 아니므로
          // published_at은 건드리지 않고 'reserved' 상태로만 표시한다.
          gdb().prepare("UPDATE posts SET status='reserved' WHERE id=?").run(postId);
        } else {
          // 2026-10-06 수정: 발행 완료 순간 사진 데이터(images_json)를 함께 비움.
          // 사용자 요청 — 발행 기록(제목/시각/계정/URL 등)은 영구 보존하되,
          // 이미 네이버에 올라간 사진 원본 데이터까지 DB에 계속 쌓아둘
          // 필요는 없음(검수대기/예약발행 크래시의 근본 원인이기도 했음).
          gdb().prepare("UPDATE posts SET status='published', published_at=datetime('now','localtime'), images_json='[]' WHERE id=?").run(postId);
        }
      }
    } catch { /* ignore */ }
  });

  return { success: true };
}

// ── IPC: 즉시 발행 ────────────────────────────────────────────
ipcMain.handle('publish:now', async (event, { accountId, post }) => {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();

    // 2026-07-14: 등급별 제한 조회 — 하루 최대 발행(스탠다드 10회 고정/
    // 프리미엄 기본 무제한)과 썸네일 사용 가능 여부에 함께 사용.
    const tierLimits = await getTierLimits();

    // ── 일일 최대 발행 체크 (2026-07-03, 2026-07-14 등급별 상한 적용,
    // 2026-07-23 계정별 카운트 + 3단계 정책으로 재설계) ──
    // 기존에는 예약 발행 스케줄러(startScheduler)에만 이 체크가 있어서
    // 즉시 발행 버튼은 하루 발행 횟수 제한 없이 계속 발행되던 버그가 있었음.
    const limitCheck = await checkDailyPostLimit(accountId, tierLimits);
    if (limitCheck.blocked) {
      writeLog('WARN', 'PUBLISH', '일일 최대 발행 초과 — 즉시 발행 차단', `${limitCheck.todayCount}/${limitCheck.maxDailyPosts} (계정 ${accountId})`);
      return { success: false, error: limitCheck.warning };
    }
    if (limitCheck.warning) {
      writeLog('WARN', 'PUBLISH', '일일 최대 발행 초과 — 차단하지 않고 진행', `${limitCheck.warning} (계정 ${accountId})`);
    }

    // 계정 naver_id 조회
    const acc = db.prepare('SELECT naver_id FROM accounts WHERE id=?').get(accountId);

    const r = db.prepare(`
      INSERT INTO posts (account_id, naver_id, title, content_json, hashtags, images_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'publishing', datetime('now','localtime'))
    `).run(
      accountId,
      acc?.naver_id || '',
      post.title,
      // 2026-07-08: thumbText(썸네일 전용 문구)도 함께 저장
      // 2026-07-23: tone도 함께 저장 — 발행 이력 등에서 재발행할 때도 제휴 광고 게이팅 유지
      JSON.stringify({ intro: post.intro, body: post.body, conclusion: post.conclusion, links: post.links || [], thumbText: post.thumbText || '', tone: post.tone || '', bodyLink: post.bodyLink || null }),
      JSON.stringify(post.hashtags || []),
      JSON.stringify(post.images || [])
    );
    const postId = r.lastInsertRowid;

    await publishToNaver({
      accountId,
      postId,
      title: post.title,
      // 2026-07-08: 썸네일 전용 문구 — 있으면 제목 대신 썸네일에 사용
      thumbText: post.thumbText || null,
      // 2026-07-23: tone — 제휴 광고가 "리뷰형" 톤에서만 동작하도록 게이팅하는 데 사용
      content: { intro: post.intro, body: post.body, conclusion: post.conclusion, links: post.links || [], tone: post.tone || '', bodyLink: post.bodyLink || null },
      hashtags: post.hashtags || [],
      images: post.images || [],
      category: post.category || '',
      visibility: post.visibility || 'public',
      // 2026-07-14: 썸네일 자동 생성은 프리미엄 전용 — 렌더러가 무엇을
      // 보내든(post.autoThumbnail) 스탠다드면 항상 false로 강제한다.
      // UI에서 이미 토글을 비활성화해두지만, IPC를 직접 호출해 우회하는
      // 경우까지 막기 위한 최종 방어선.
      autoThumbnail: tierLimits.thumbnail && post.autoThumbnail !== false,
      headless: post.headless !== false,
      // 2026-07-07: 발행 전 미리보기에서 이미 만든 썸네일/확정 색상이 있으면
      // 그대로 재사용(중복 생성 방지 + 미리보기와 실제 결과 일치 보장)
      preGeneratedThumbPath: tierLimits.thumbnail ? (post.forcedThumbPath || null) : null,
      forcedStyleIndex: post.forcedStyleIndex != null ? post.forcedStyleIndex : null,
      forcedLayoutId: post.forcedLayoutId != null ? post.forcedLayoutId : null,
      // 2026-07-07: 미리보기 없이 바로 발행한 경우(previewEnabled=false)에도
      // 사용자가 이미지 카드에서 선택한 썸네일 배경이 반영되도록 전달
      thumbBgUrl: post.thumbBgUrl || null,
      // 2026-08-04 신규: 보너스 이미지(추가 5슬롯) 삽입 지점 — 프론트에서
      // 결정된 값을 그대로 전달, 없으면 publishToNaver가 자체적으로 무작위 결정
      bonusPoints: Array.isArray(post.bonusPoints) ? post.bonusPoints : undefined,
      // 2026-08-07 신규: 리뷰형 톤에서 사용자가 지정한 제품명 — 있으면
      // 제휴 광고 상품 검색 시 제목 대신 이 값을 우선 사용
      reviewProductName: post.reviewProductName || undefined,
    });

    return { success: true, postId, warning: limitCheck.warning || undefined };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 테스트 발행 (2026-07-24 신규, 개발자 전용) ────────────
// 실제 발행과 완전히 동일한 자동화(폰트/카테고리/공개설정/태그까지)를
// 수행하되 마지막 "발행" 버튼만 누르지 않고 멈춘다. DB에 posts 행을
// 만들거나 건드리지 않으며, 일일 발행 한도 체크도 하지 않는다 — 실제
// 발행이 아니므로 카운트에 포함될 이유가 없다. 검수 대기에 이미 쌓여있는
// 글을 반복 재사용해 SE3 렌더링 결과만 빠르게 확인하려는 용도.
// main.js가 배포판(app.isPackaged)에서는 isDev가 항상 false이므로, 이
// 핸들러는 배포판에서는 무조건 차단된다(프론트 UI 숨김과 별개의 최종 방어선).
ipcMain.handle('publish:test', async (event, { accountId, post }) => {
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  try {
    await publishToNaver({
      accountId,
      postId: null,
      title: post.title,
      thumbText: post.thumbText || null,
      content: { intro: post.intro, body: post.body, conclusion: post.conclusion, links: post.links || [], tone: post.tone || '', bodyLink: post.bodyLink || null },
      hashtags: post.hashtags || [],
      images: post.images || [],
      category: post.category || '',
      visibility: post.visibility || 'public',
      autoThumbnail: post.autoThumbnail === true,
      headless: false,
      preGeneratedThumbPath: post.forcedThumbPath || null,
      forcedStyleIndex: post.forcedStyleIndex != null ? post.forcedStyleIndex : null,
      forcedLayoutId: post.forcedLayoutId != null ? post.forcedLayoutId : null,
      thumbBgUrl: post.thumbBgUrl || null,
      bonusPoints: Array.isArray(post.bonusPoints) ? post.bonusPoints : undefined,
      // 2026-08-07 신규: 리뷰형 톤에서 사용자가 지정한 제품명 — 있으면
      // 제휴 광고 상품 검색 시 제목 대신 이 값을 우선 사용
      reviewProductName: post.reviewProductName || undefined,
      testMode: true,
    });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 예약 가능한 가장 빠른 시각 조회 (2026-07-03) ─────────
// 예약 모달을 열 때 프론트에서 미리 호출해, 최소 간격(intervalMin) 이전
// 시각은 날짜/시간 입력 자체에서 고를 수 없도록 min 속성에 사용한다.
// publish:schedule 안의 사전 검증과 동일한 기준(계정별 마지막 발행시각
// + intervalMin)을 사용 — 등록 시점에 가서야 오류를 보여주는 대신
// 선택 단계에서부터 막기 위함.
ipcMain.handle('publish:getEarliestSlot', async (event, { accountId }) => {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const intervalMin = getStore().get('settings.intervalMin', 30);
    const lastRow = db.prepare(
      "SELECT published_at FROM posts WHERE account_id=? AND published_at IS NOT NULL ORDER BY published_at DESC LIMIT 1"
    ).get(accountId);
    const now = new Date();
    let earliest = now;
    if (lastRow && lastRow.published_at) {
      const candidate = new Date(new Date(lastRow.published_at).getTime() + intervalMin * 60000);
      if (candidate > earliest) earliest = candidate;
    }
    // datetime-local input이 바로 쓸 수 있는 'YYYY-MM-DDTHH:MM' 포맷 (로컬 시간 기준)
    const pad = (n) => String(n).padStart(2, '0');
    const earliestAt = `${earliest.getFullYear()}-${pad(earliest.getMonth()+1)}-${pad(earliest.getDate())}T${pad(earliest.getHours())}:${pad(earliest.getMinutes())}`;
    return { success: true, earliestAt, intervalMin };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 예약 발행 등록 ───────────────────────────────────────
ipcMain.handle('publish:schedule', async (event, { accountId, post, scheduledAt }) => {
  try {
    // 2026-07-14: 예약 발행은 프리미엄 전용 기능 — 앱/PC가 꺼져 있어도
    // 네이버가 알아서 발행해주는 강력한 기능이라 등급 차별화 포인트로 확정.
    // UI에서 버튼을 비활성화해두지만, IPC 직접 호출 우회까지 막기 위해
    // 여기서도 최종적으로 막는다.
    const tierLimits = await getTierLimits();
    if (!tierLimits.reservation) {
      return { success: false, error: '예약 발행은 프리미엄 전용 기능입니다. 프리미엄으로 업그레이드하면 이용할 수 있습니다.' };
    }

    const { getDB } = require('./src/db');
    const db = getDB();
    const acc = db.prepare('SELECT naver_id FROM accounts WHERE id=?').get(accountId);

    // ── 예약 발행 간격 사전 검증 (Task #34) ─────────────────────
    const store = getStore();
    const intervalMin = store.get('settings.intervalMin', 30);
    const lastRow = db.prepare(
      "SELECT published_at FROM posts WHERE account_id=? AND published_at IS NOT NULL ORDER BY published_at DESC LIMIT 1"
    ).get(accountId);
    if (lastRow && lastRow.published_at) {
      const lastMs  = new Date(lastRow.published_at).getTime();
      const schedMs = new Date(scheduledAt).getTime();
      const diffMin = Math.round((schedMs - lastMs) / 60000);
      if (diffMin < intervalMin) {
        const earliest = new Date(lastMs + intervalMin * 60000);
        const hh = String(earliest.getHours()).padStart(2, '0');
        const mm = String(earliest.getMinutes()).padStart(2, '0');
        return { success: false, error: `발행 간격 미달 — 최소 ${hh}:${mm} 이후 가능 (간격 ${intervalMin}분)` };
      }
    }

    // ── (2026-07-03) 예약 등록 즉시 전체 자동화 실행 ────────────
    // 기존에는 여기서 status='scheduled'로 DB에만 저장해두고, 예약 시각에
    // 우리 앱의 스케줄러(startScheduler)가 그때 가서 에디터를 여는 방식이었음
    // — 앱/PC가 그 시각까지 켜져 있어야 하는 한계가 있었음.
    // 지금은 "예약 등록"을 누르는 즉시(=지금) 네이버 에디터를 열어 즉시발행과
    // 동일하게 전체 작업을 수행하고, 마지막 발행 단계만 네이버 자체 "예약"
    // 기능으로 등록한다(publishToNaver의 reserveAt 옵션). 이후로는 앱/PC가
    // 꺼져 있어도 네이버 서버가 예약 시각에 알아서 발행한다.
    const r = db.prepare(`
      INSERT INTO posts (account_id, naver_id, title, content_json, hashtags, images_json, status, scheduled_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'publishing', ?, datetime('now','localtime'))
    `).run(
      accountId,
      acc?.naver_id || '',
      post.title,
      // 2026-07-08: thumbText(썸네일 전용 문구)도 함께 저장
      // 2026-07-23: tone도 함께 저장 — 발행 이력 등에서 재발행할 때도 제휴 광고 게이팅 유지
      JSON.stringify({ intro: post.intro, body: post.body, conclusion: post.conclusion, links: post.links || [], thumbText: post.thumbText || '', tone: post.tone || '', bodyLink: post.bodyLink || null }),
      JSON.stringify(post.hashtags || []),
      JSON.stringify(post.images || []),
      scheduledAt
    );
    const postId = r.lastInsertRowid;

    await publishToNaver({
      accountId,
      postId,
      title: post.title,
      // 2026-07-08: 썸네일 전용 문구 — 있으면 제목 대신 썸네일에 사용
      thumbText: post.thumbText || null,
      // 2026-07-23: tone — 제휴 광고가 "리뷰형" 톤에서만 동작하도록 게이팅하는 데 사용
      content: { intro: post.intro, body: post.body, conclusion: post.conclusion, links: post.links || [], tone: post.tone || '', bodyLink: post.bodyLink || null },
      hashtags: post.hashtags || [],
      images: post.images || [],
      category: post.category || '',
      visibility: post.visibility || 'public',
      // 2026-07-14: 즉시발행과 동일하게 등급별 썸네일 제한 최종 적용
      // (이 시점의 tierLimits는 이미 reservation:true를 통과한 프리미엄
      // 사용자 것이므로 사실상 항상 tierLimits.thumbnail===true지만,
      // 혹시 모를 상태 불일치에 대비해 그대로 조건을 걸어둔다).
      autoThumbnail: tierLimits.thumbnail && post.autoThumbnail !== false,
      headless: post.headless !== false,
      reserveAt: scheduledAt,
      // 2026-07-07: 발행 전 미리보기에서 이미 만든 썸네일/확정 색상이 있으면
      // 그대로 재사용(중복 생성 방지 + 미리보기와 실제 결과 일치 보장)
      preGeneratedThumbPath: tierLimits.thumbnail ? (post.forcedThumbPath || null) : null,
      forcedStyleIndex: post.forcedStyleIndex != null ? post.forcedStyleIndex : null,
      forcedLayoutId: post.forcedLayoutId != null ? post.forcedLayoutId : null,
      // 2026-07-07: 미리보기 없이 바로 발행한 경우(previewEnabled=false)에도
      // 사용자가 이미지 카드에서 선택한 썸네일 배경이 반영되도록 전달
      thumbBgUrl: post.thumbBgUrl || null,
      bonusPoints: Array.isArray(post.bonusPoints) ? post.bonusPoints : undefined,
      // 2026-08-07 신규: 리뷰형 톤에서 사용자가 지정한 제품명 — 있으면
      // 제휴 광고 상품 검색 시 제목 대신 이 값을 우선 사용
      reviewProductName: post.reviewProductName || undefined,
    });

    return { success: true, postId };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 발행 목록 조회 ───────────────────────────────────────
// 2026-10-06 수정(크래시 긴급 수정 — post:getReviewQueue와 동일한 문제):
// 이 핸들러는 "발행 이력"(History.jsx, 필터 없이 호출 시 전체 글)과
// "발행 스케줄러"(PublishScheduler.jsx, 월 단위로 호출)에서 쓰이는데,
// 기존엔 p.*로 images_json(사진 base64 데이터)까지 전부 불러왔음. 두
// 화면 모두 목록에 사진을 전혀 표시하지 않는데도(코드 확인 완료 —
// images_json을 참조하는 곳이 없음) 매번 이 무거운 데이터까지 IPC로
// 직렬화해 넘기고 있었음. 임시저장/예약 글에 용량이 큰 사진이 쌓이면
// (실사용 중 "예약 발행" 84건 합계 561MB, "검수 대기" 2건 합계 1GB
// 발생) Electron이 그대로 죽는(EXC_BREAKPOINT 네이티브 크래시) 문제가
// post:getReviewQueue와 똑같이 재현됨. images_json만 제외하고 나머지
// 컬럼만 명시적으로 선택 — 이 두 화면도 이제 DB에 사진이 아무리 쌓여
// 있어도 죽지 않는다.
ipcMain.handle('publish:getAll', (event, filters = {}) => {
  try {
    const { getDB } = require('./src/db');
    let sql = `
      SELECT p.id, p.account_id, p.naver_id, p.title, p.content_json, p.hashtags,
             p.status, p.scheduled_at, p.published_at, p.post_url, p.error_msg,
             p.created_at, p.category, p.visibility, p.auto_thumbnail, p.source, p.memo,
             a.nickname AS account_nickname,
        (SELECT views FROM post_view_stats v WHERE v.post_id = p.id ORDER BY v.stat_date DESC LIMIT 1) AS latest_views,
        (SELECT stat_date FROM post_view_stats v WHERE v.post_id = p.id ORDER BY v.stat_date DESC LIMIT 1) AS latest_views_date
      FROM posts p
      LEFT JOIN accounts a ON p.account_id = a.id
    `;
    const params = [];
    const conds = [];
    if (filters.status) { conds.push('p.status = ?'); params.push(filters.status); }
    if (filters.year && filters.month) {
      conds.push("strftime('%Y-%m', COALESCE(p.scheduled_at, p.created_at)) = ?");
      params.push(`${filters.year}-${String(filters.month).padStart(2, '0')}`);
    }
    if (conds.length) sql += ' WHERE ' + conds.join(' AND ');
    sql += ' ORDER BY COALESCE(p.scheduled_at, p.created_at) DESC';
    return { success: true, posts: getDB().prepare(sql).all(...params) };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// 2026-08-16 신규: 네이버 자체 예약 발행(status='reserved')은 앱이 완료
// 시점을 통보받을 방법이 없어 DB status가 영원히 'reserved'로 남는다.
// 발행 스케줄러 화면(PublishScheduler.jsx nowLocalStr/isDuePastReserved,
// 2026-08-06)은 "예약 시각이 지났으면 발행완료로 간주"하는 재분류를
// 화면에서만 적용해 정확히 보여주고 있었는데, 대시보드 통계/트렌드
// 쿼리는 DB status만 그대로 봐서 이런 글들이 전부 누락되고 있었음
// (사용자 지적). 동일한 판정 로직을 여기도 적용 — 형식은 scheduled_at
// ('YYYY-MM-DDTHH:MM')과 정확히 맞춰야 문자열 비교가 유효하므로
// PublishScheduler.jsx의 nowLocalStr()과 동일한 조합으로 생성.
function nowLocalStrForStats() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// 발행완료로 간주할 조건: 실제 status='published' 이거나, 'reserved'인데
// 예약 시각이 이미 지난 경우. 기준 날짜는 published_at이 비어있는
// reserved 건을 위해 COALESCE(published_at, scheduled_at) 사용.
const PUBLISHED_OR_DUE_RESERVED =
  "(status='published' OR (status='reserved' AND scheduled_at IS NOT NULL AND scheduled_at <= ?))";
// 위와 동일 조건이지만 JOIN 쿼리(p.status/p.scheduled_at)용 별칭 버전.
const PUBLISHED_OR_DUE_RESERVED_P =
  "(p.status='published' OR (p.status='reserved' AND p.scheduled_at IS NOT NULL AND p.scheduled_at <= ?))";

// ── IPC: 대시보드 통계 ────────────────────────────────────────
ipcMain.handle('dashboard:getStats', () => {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const nowStr = nowLocalStrForStats();
    const todayPublished = db.prepare(
      `SELECT COUNT(*) as c FROM posts WHERE ${PUBLISHED_OR_DUE_RESERVED} AND date(COALESCE(published_at, scheduled_at))=date('now','localtime')`
    ).get(nowStr)?.c || 0;
    // 2026-07-13 수정: 기존엔 "최근 7일" 롤링 윈도우라 월요일이 지나도
    // 지난주 화~일 발행분이 계속 섞여 보이던 문제 — 월요일 0시부터 시작하는
    // 달력주(月~日) 기준으로 변경. 'weekday 0'는 다음 일요일로 이동하고
    // (오늘이 일요일이면 그대로), '-6 days'로 그 주의 월요일로 되돌림.
    const weekPublished = db.prepare(
      `SELECT COUNT(*) as c FROM posts WHERE ${PUBLISHED_OR_DUE_RESERVED} AND COALESCE(published_at, scheduled_at) >= date('now','localtime','weekday 0','-6 days')`
    ).get(nowStr)?.c || 0;
    const totalPublished = db.prepare(
      `SELECT COUNT(*) as c FROM posts WHERE ${PUBLISHED_OR_DUE_RESERVED}`
    ).get(nowStr)?.c || 0;
    const totalAccounts = db.prepare(
      "SELECT COUNT(*) as c FROM accounts"
    ).get()?.c || 0;
    const recent = db.prepare(`
      SELECT p.title, COALESCE(p.published_at, p.scheduled_at) AS published_at, p.post_url, a.nickname AS account_nickname
      FROM posts p LEFT JOIN accounts a ON p.account_id=a.id
      WHERE ${PUBLISHED_OR_DUE_RESERVED_P}
      ORDER BY COALESCE(p.published_at, p.scheduled_at) DESC LIMIT 5
    `).all(nowStr);
    const scheduled = db.prepare(
      "SELECT COUNT(*) as c FROM posts WHERE status='scheduled'"
    ).get()?.c || 0;

    return { success: true, stats: { todayPublished, weekPublished, totalPublished, totalAccounts, scheduled }, recent };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 7일 발행 트렌드 ─────────────────────────────────────
ipcMain.handle('dashboard:getTrend', () => {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const trend = [];
    const dayNames = ['일', '월', '화', '수', '목', '금', '토'];
    const nowStr = nowLocalStrForStats();

    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const mm = d.getMonth() + 1;
      const dd = d.getDate();
      // 2026-08-16 수정: toISOString()은 UTC 기준 날짜라 한국시간 새벽
      // 0~8시대에는 "오늘" 날짜 구간이 하루 전으로 잘못 잡히던 버그.
      // 로컬 달력 날짜(YYYY-MM-DD)로 직접 조립.
      const dateStr = `${d.getFullYear()}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
      const dayName = dayNames[d.getDay()];
      // 2026-08-16 1차 수정: published_at은 저장 시 이미 datetime('now','localtime')로
      // 로컬시각 문자열로 기록되는데, 여기서만 date(published_at,'localtime')로
      // 로컬 보정을 한 번 더 적용해 오후 3시(=24-9시) 이후 발행 건이 전부 다음
      // 날짜로 밀리던 버그. 바로 위 "오늘 발행" 집계(date(published_at)=date(...))와
      // 동일하게 불필요한 'localtime' 수식어 제거.
      // 2026-08-16 2차 수정: 네이버 자체 예약 발행(reserved, published_at 없음)
      // 건은 완전히 누락되고 있어서 위 PUBLISHED_OR_DUE_RESERVED 조건 +
      // COALESCE(published_at, scheduled_at) 기준 날짜로 함께 집계.
      const count = db.prepare(
        `SELECT COUNT(*) as c FROM posts WHERE ${PUBLISHED_OR_DUE_RESERVED} AND date(COALESCE(published_at, scheduled_at))=?`
      ).get(nowStr, dateStr)?.c || 0;
      trend.push({ date: dateStr, label: `${mm}/${dd}`, dayName, count });
    }
    return { success: true, trend };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 계정별 발행 통계 ─────────────────────────────────────
ipcMain.handle('dashboard:getAccountStats', () => {
  try {
    const { getDB } = require('./src/db');
    const rows = getDB().prepare(`
      SELECT a.nickname, a.naver_id,
             COUNT(p.id) as total,
             SUM(CASE WHEN p.status='published' THEN 1 ELSE 0 END) as published,
             SUM(CASE WHEN p.status='scheduled' THEN 1 ELSE 0 END) as scheduled,
             SUM(CASE WHEN p.status='failed'    THEN 1 ELSE 0 END) as failed
      FROM accounts a
      LEFT JOIN posts p ON a.id = p.account_id
      GROUP BY a.id
      ORDER BY published DESC
      LIMIT 10
    `).all();
    return { success: true, accounts: rows };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 환경설정 - 시스템 "전체 초기화" ──────────────────────
// 2026-07-17 변경: 기존엔 posts 테이블(발행 이력 + 예약글) 전체를
// 삭제했음. 그런데 발행 안전 설정의 "하루 최대 발행 횟수" 제한이 이
// posts 테이블의 오늘 발행 건수를 세어 판단하는 구조라, 사용자가 이
// 버튼을 반복해서 누르면 이력을 계속 지워가며 하루 발행 제한을 사실상
// 무제한으로 우회할 수 있는 문제가 있었음(사용자 지적). 발행 이력/예약은
// 절대 건드리지 않고, 로그 기록·오류 로그·자동화 루프 로그 3종만 한 번에
// 비우는 기능으로 용도를 변경.
ipcMain.handle('dev:reset', () => {
  try {
    fs.writeFileSync(getLogFile(), '', 'utf8');
    fs.writeFileSync(getLoopLogFile(), '', 'utf8');
    fs.writeFileSync(getErrorOnlyLogFile(), '', 'utf8');
    writeLog('INFO', 'DEV', '전체 초기화 완료 (로그 기록/오류 로그/자동화 루프 로그)');
    return { success: true };
  } catch (err) {
    writeLog('ERROR', 'DEV', '전체 초기화 실패', err.message);
    return { success: false, error: err.message };
  }
});

// ── IPC: 예약 취소 ────────────────────────────────────────────
ipcMain.handle('publish:delete', (event, id) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('DELETE FROM posts WHERE id = ?').run(id);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('publish:cancel', (event, id) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare("UPDATE posts SET status='cancelled' WHERE id=? AND status='scheduled'").run(id);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── 제목 유사도 (Jaccard, 한글/영문 단어 단위) ───────────────
function calcTitleSimilarity(a, b) {
  const tokenize = s => new Set((s || '').match(/[가-힣]+|[a-zA-Z]+/g) || []);
  const setA = tokenize(a), setB = tokenize(b);
  if (!setA.size && !setB.size) return 0;
  let inter = 0;
  setA.forEach(t => { if (setB.has(t)) inter++; });
  return inter / (setA.size + setB.size - inter);
}

// ── 스케줄러 로그 스팸 방지 변수 ─────────────────────────────
// 2026-07-23: 일일 한도 로그가 계정별로 남게 되면서 날짜 문자열 하나로는
// 부족해져 "날짜:계정id" 키를 담는 Set으로 변경(기존엔 문자열 1개).
let _maxReachedLogKeys = new Set();
let _intervalLogMin   = -1;

// ── 자동 스케줄러 (30초 주기 — 안전장치 포함) ───────────────
function startScheduler() {
  setInterval(async () => {
    try {
      const { getDB } = require('./src/db');
      const db    = getDB();
      const store = getStore();
      const now   = new Date();
      const nowStr = now.toISOString().slice(0, 16);
      const todayStr = now.toISOString().slice(0, 10);
      const nowMin = Math.floor(now.getTime() / 60000);

      const intervalMin         = store.get('settings.intervalMin', 30);
      const similarityThreshold = store.get('settings.similarityThreshold', 70) / 100;

      // ── 발행 간격 로깅(진단용 — 실제로 예약 발행 실행을 막지는 않음,
      // 예약 발행은 등록 시점에 이미 간격을 검증했기 때문) ──────────
      const lastRow = db.prepare(
        "SELECT published_at FROM posts WHERE status IN ('publishing','published') AND published_at IS NOT NULL ORDER BY published_at DESC LIMIT 1"
      ).get();
      const lastMs  = lastRow?.published_at ? new Date(lastRow.published_at).getTime() : 0;
      const diffMin = Math.floor((now.getTime() - lastMs) / 60000);
      const intervalOk = !lastMs || diffMin >= intervalMin;
      if (!intervalOk) {
        if (_intervalLogMin !== nowMin) {
          _intervalLogMin = nowMin;
          writeLog('INFO', 'SCHEDULER', `발행 간격 대기 (${diffMin}/${intervalMin}분)`);
        }
      }

      // ── 예약 발행 처리 ──────────────────────────────────────
      const due = db.prepare(
        "SELECT * FROM posts WHERE status='scheduled' AND scheduled_at <= ?"
      ).all(nowStr + ':59');

      for (const post of due) {
        try {
          // ── 일일 최대 발행 체크(계정별, 2026-07-23 재설계) ──────
          // 스탠다드는 초과 시 이 건은 건너뛰고(다음 30초 폴링에서 재시도,
          // 다음날 카운트가 리셋되면 자연히 통과됨), 프리미엄/개발자는
          // 경고 로그만 남기고 그대로 진행한다.
          const tierLimits = await getTierLimits();
          const limitCheck = await checkDailyPostLimit(post.account_id, tierLimits);
          if (limitCheck.blocked) {
            const logKey = `${todayStr}:${post.account_id}`;
            if (!_maxReachedLogKeys.has(logKey)) {
              _maxReachedLogKeys.add(logKey);
              writeLog('INFO', 'SCHEDULER', `일일 최대 발행 도달(계정 ${post.account_id}) — 예약 발행 보류`, limitCheck.warning);
            }
            continue;
          }
          if (limitCheck.warning) {
            writeLog('WARN', 'SCHEDULER', '일일 최대 발행 초과 — 차단하지 않고 진행', `${limitCheck.warning} (계정 ${post.account_id})`);
          }

          // 중복 제목 유사도 체크
          const recent = db.prepare(
            "SELECT title FROM posts WHERE status IN ('publishing','published') ORDER BY published_at DESC LIMIT 20"
          ).all();
          for (const r of recent) {
            const sim = calcTitleSimilarity(post.title, r.title);
            if (sim >= similarityThreshold) {
              db.prepare("UPDATE posts SET status='failed', error_msg=? WHERE id=?")
                .run(`제목 유사도 초과 (${Math.round(sim*100)}% ≥ ${Math.round(similarityThreshold*100)}%)`, post.id);
              sendNotification('⚠️ 발행 취소', `"${post.title.slice(0,20)}" — 유사 글 존재`);
              writeLog('WARN', 'SCHEDULER', '유사 제목 발행 취소', `sim=${Math.round(sim*100)}%`);
              continue;
            }
          }

          db.prepare("UPDATE posts SET status='publishing' WHERE id=?").run(post.id);
          const content  = JSON.parse(post.content_json || '{}');
          const hashtags = JSON.parse(post.hashtags || '[]');
          const images   = JSON.parse(post.images_json || '[]');

          // 2026-07-16 추가: 이 경로(예약 발행 실행 시점)는 headless를
          // 아예 전달하지 않아 항상 창이 숨겨진 채로 발행됐음. 글 작성 시
          // post.headless가 이미 지정돼 있으면 그 값을 그대로 쓰고(기존
          // 수동 발행과 동일한 우선순위), 없으면 전역 설정(글 생성 화면
          // 체크박스)을 따른다.
          const autoShowPublishWindow = getStore().get('settings.autoShowPublishWindow', false);
          const resolvedHeadless = (post.headless !== undefined && post.headless !== null)
            ? post.headless !== false
            : !autoShowPublishWindow;

          await publishToNaver({
            accountId:     post.account_id,
            postId:        post.id,
            title:         post.title,
            content,
            hashtags,
            images,
            category:      post.category || '',
            visibility:    post.visibility || 'public',
            autoThumbnail: true,
            headless:      resolvedHeadless,
          });

          db.prepare(
            "UPDATE posts SET status='publishing', published_at=datetime('now','localtime') WHERE id=?"
          ).run(post.id);
          sendNotification('📝 블로그 발행', `"${post.title.slice(0, 30)}" 발행 창이 열렸습니다`);
          break; // 1회에 1건씩 처리
        } catch (err) {
          db.prepare("UPDATE posts SET status='failed', error_msg=? WHERE id=?")
            .run(err.message, post.id);
          sendNotification('⚠️ 발행 실패', `"${post.title.slice(0, 20)}" 발행 중 오류 발생`);
        }
      }
    } catch { /* scheduler top-level error — ignore */ }
  }, 30000);
}

// ══════════════════════════════════════════════════════════════
// 자동화 루프 엔진 (2026-07-05 신규, 설계 협의 완료 후 구현)
// ──────────────────────────────────────────────────────────────
// - 완전자동: 글감 수집 → 글 생성 → 즉시 발행까지 전부 자동
// - 반자동  : 글감 수집 → 글 생성까지만 자동, 발행은 검수 대기 목록에서
//             사용자가 최종 확인 후 수동으로 발행 버튼을 눌러야 함
// - 시작은 항상 사용자가 대시보드에서 모드 선택 후 "시작" 버튼을 눌러야
//   하며, 앱을 재시작해도 자동으로 다시 시작되지 않는다(안전 습관 유지 —
//   2026-07-05 사용자 확정 사항, 되돌리지 말 것).
// - 다계정 순차 발행 시, 한 사이클 안에서 계정마다 서로 다른 키워드를
//   배정한다(동일 주제를 여러 블로그에 동시 배포하는 것은 저품질 위험
//   신호이기 때문 — 2026-07-05 설계 협의에서 확정).
// - 계정당 발행 사이 최소 30분 강제 딜레이(저품질 방지, 하드 플로어).
//   발행 안전 설정의 intervalMin이 30분보다 크면 그 값을 따른다.
// - 중지 후 재시작 시 "멈춘 지점부터 이어하기" (2026-07-05 사용자 확정).
// ══════════════════════════════════════════════════════════════

let loopState = {
  running: false,
  mode: null,               // 'auto' | 'semi'
  cycleIndex: 0,
  totalCycles: null,        // cycleMode='count'일 때만 값 존재
  endAt: null,              // cycleMode='duration'일 때만 값 존재
  accountQueue: [],         // 이번 실행 대상 계정 id 목록
  processedThisCycle: [],   // 이번 사이클에서 이미 처리한 계정 id
  currentAccountId: null,
  currentStep: null,        // 'collecting' | 'generating' | 'publishing' | 'waiting' | 'idle' | null
  nextRunAt: null,
  startedAt: null,
  lastResult: null,         // 최근 처리 결과 요약 (대시보드 표시용)
  shutdown: null,           // { active, secondsLeft, totalSec }
};
let loopTimer = null;
let shutdownTimer = null;

function publicLoopState() {
  const { accountQueue, processedThisCycle, ...rest } = loopState;
  return {
    ...rest,
    totalAccounts: accountQueue.length,
    processedCount: processedThisCycle.length,
  };
}

function stopAutomationLoop(reason = '사용자 요청') {
  if (loopTimer) { clearTimeout(loopTimer); loopTimer = null; }
  if (loopState.running) {
    writeLog('INFO', 'LOOP', `자동화 루프 중지 (${reason})`);
  }
  loopState.running = false;
  loopState.currentStep = null;
}

function scheduleNextLoopStep(delayMs) {
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = setTimeout(() => {
    processLoopStep().catch(err => {
      writeLog('ERROR', 'LOOP', '루프 처리 중 예외', err.message);
    });
  }, Math.max(0, delayMs));
}

async function startAutomationLoop(mode) {
  if (loopState.running) return { success: false, error: '이미 자동화 루프가 실행 중입니다.' };
  if (mode !== 'auto' && mode !== 'semi') return { success: false, error: '알 수 없는 모드입니다.' };

  // 2026-07-14: 자동화 루프는 프리미엄 전용 기능 — 시작 시점에 한 번만
  // 등급을 확인한다(캐시 TTL 5분 이내에는 즉시 반환). 루프가 실행되는
  // 동안에는 재확인하지 않는다 — processLoopStep은 짧은 간격으로 반복
  // 호출되는데, 매번 등급을 확인하면 온라인 시간조작 검사(최대 ~2초)가
  // 반복돼 불필요하게 무거워진다. 시작 시점 확인만으로 충분하다고 판단.
  const tierLimits = await getTierLimits();
  if (!tierLimits.automationLoop) {
    return { success: false, error: '자동화 루프는 프리미엄 전용 기능입니다. 프리미엄으로 업그레이드하면 이용할 수 있습니다.' };
  }

  const store = getStore();
  const settings = { ...DEFAULT_LOOP_SETTINGS, ...store.get('settings.automationLoop', {}) };
  const { getDB } = require('./src/db');
  const db = getDB();

  let accounts;
  if (settings.accountMode === 'single') {
    if (!settings.singleAccountId) return { success: false, error: '자동화 루프에 사용할 계정을 환경설정에서 먼저 선택하세요.' };
    accounts = db.prepare('SELECT id FROM accounts WHERE id = ? AND loop_enabled = 1').all(settings.singleAccountId);
  } else {
    accounts = db.prepare('SELECT id FROM accounts WHERE loop_enabled = 1 ORDER BY id').all();
  }
  if (!accounts.length) {
    return { success: false, error: '자동화 루프 대상 계정이 없습니다. 환경설정 > 자동화 루프에서 계정 구성을 확인하세요.' };
  }

  // 이전에 "중지"로 멈춘 지점이 있고, 대상 계정 구성이 동일하면 이어서 진행
  const sameQueue = loopState.accountQueue.length === accounts.length &&
    loopState.accountQueue.every((id, i) => id === accounts[i].id);
  const resume = sameQueue && loopState.processedThisCycle.length > 0 && loopState.processedThisCycle.length < accounts.length;

  loopState.running = true;
  loopState.mode = mode;
  loopState.accountQueue = accounts.map(a => a.id);
  if (!resume) {
    loopState.cycleIndex = 0;
    loopState.processedThisCycle = [];
  }
  loopState.totalCycles = settings.cycleMode === 'count' ? settings.cycleCount : null;
  loopState.endAt = settings.cycleMode === 'duration' ? Date.now() + settings.cycleDurationHours * 3600000 : null;
  loopState.startedAt = loopState.startedAt || Date.now();
  loopState.currentStep = 'idle';
  loopState.shutdown = null;

  writeLog('INFO', 'LOOP', `자동화 루프 시작 (${mode === 'auto' ? '완전자동' : '반자동'})`,
    `대상 계정 ${accounts.length}개${resume ? ' — 이전 중지 지점부터 이어감' : ''}`);
  scheduleNextLoopStep(0);
  return { success: true, state: publicLoopState() };
}

// ── 키워드 소진 처리 ──────────────────────────────────────────
async function handleKeywordExhaustion(settings) {
  if (settings.keywordExhaustion === 'refill') {
    writeLog('INFO', 'LOOP', '키워드 소진 — 등록된 활성 키워드로 트렌드 자동 보충 시도');
    try {
      const { getDB } = require('./src/db');
      const db = getDB();
      const activeKeywords = db.prepare('SELECT id FROM research_keywords WHERE active = 1').all();
      let totalAdded = 0;
      for (const kw of activeKeywords) {
        const res = await collectKeywordItems(kw.id);
        if (res.success) totalAdded += (res.count || 0);
      }
      if (totalAdded > 0) {
        writeLog('INFO', 'LOOP', `트렌드 자동 보충 완료 — ${totalAdded}건 추가`);
        scheduleNextLoopStep(1000);
        return;
      }
      writeLog('WARN', 'LOOP', '트렌드 자동 보충 결과 0건 — 루프 중단');
    } catch (err) {
      writeLog('ERROR', 'LOOP', '트렌드 자동 보충 실패', err.message);
    }
  }

  // notify + stop
  sendNotification('⚠️ 자동화 루프 중단', '등록된 글감(키워드)을 모두 사용했습니다.');
  writeLog('WARN', 'LOOP', '키워드 소진으로 자동화 루프 중단');
  const mode = loopState.mode;
  stopAutomationLoop('키워드 소진');

  if (mode === 'auto' && settings.pcShutdownOnExhaustion) {
    startShutdownCountdown();
  }
}

// ── PC 종료 카운트다운 (완전자동 + 키워드 소진 시, 사용자 확정: 60초) ──
function startShutdownCountdown() {
  loopState.shutdown = { active: true, secondsLeft: LOOP_SHUTDOWN_COUNTDOWN_SEC, totalSec: LOOP_SHUTDOWN_COUNTDOWN_SEC };
  writeLog('WARN', 'LOOP', `키워드 소진 — PC 종료 카운트다운 시작 (${LOOP_SHUTDOWN_COUNTDOWN_SEC}초)`);
  if (shutdownTimer) clearInterval(shutdownTimer);
  shutdownTimer = setInterval(() => {
    if (!loopState.shutdown || !loopState.shutdown.active) { clearInterval(shutdownTimer); shutdownTimer = null; return; }
    loopState.shutdown.secondsLeft -= 1;
    if (loopState.shutdown.secondsLeft <= 0) {
      clearInterval(shutdownTimer); shutdownTimer = null;
      writeLog('WARN', 'LOOP', 'PC 종료 실행');
      try {
        const { exec } = require('child_process');
        if (process.platform === 'win32') exec('shutdown /s /t 0');
        else if (process.platform === 'darwin') exec("osascript -e 'tell application \"System Events\" to shut down'");
        else exec('shutdown -h now');
      } catch (err) {
        writeLog('ERROR', 'LOOP', 'PC 종료 명령 실패', err.message);
      }
    }
  }, 1000);
}

function cancelShutdownCountdown() {
  if (shutdownTimer) { clearInterval(shutdownTimer); shutdownTimer = null; }
  if (loopState.shutdown) {
    loopState.shutdown.active = false;
    writeLog('INFO', 'LOOP', 'PC 종료 취소됨 (사용자)');
  }
}

// ── 계정별 카테고리 기반 글감 선택 (Method 2, 2026-07-05 신규) ──
// account.loop_category가 비어있으면(기본값) 기존과 동일하게 전체 글감 풀에서
// 선입선출로 선택. 값이 지정돼 있으면 그 카테고리에 속한 키워드의 글감만
// 선택 대상으로 좁힌다 — 계정 간 콘텐츠 중복/유사 위험을 낮추는 2번째 안전장치.
// (1번째 안전장치: 선택 즉시 used=1 처리하는 기존 잠금 로직, 그대로 유지)
function pickItemForAccount(db, account) {
  const category = (account.loop_category || '').trim();
  if (!category) {
    return db.prepare("SELECT * FROM research_items WHERE used = 0 ORDER BY collected_at ASC LIMIT 1").get();
  }
  return db.prepare(`
    SELECT ri.* FROM research_items ri
    JOIN research_keywords rk ON rk.id = ri.keyword_id
    WHERE ri.used = 0 AND TRIM(rk.category) = ?
    ORDER BY ri.collected_at ASC LIMIT 1
  `).get(category);
}

// 2026-07-06 신규: 계정의 배정/네이버 카테고리 "쌍" 목록을 반환한다.
// 1번째 쌍은 항상 accounts.loop_category/naver_category(기존 컬럼, 하위
// 호환), 2번째부터는 account_category_pairs 테이블의 추가 쌍(sort_order
// 순서). 파일럿(skysmoga 계정)만 실제로 추가 쌍을 가지므로, 다른 계정은
// 항상 길이 1인 배열(기존 동작과 완전히 동일)을 반환한다.
function getAccountCategoryPairs(db, account) {
  const base = { isBase: true, loop_category: account.loop_category || '', naver_category: account.naver_category || '' };
  let extra = [];
  try {
    extra = db.prepare(
      'SELECT id, loop_category, naver_category FROM account_category_pairs WHERE account_id = ? ORDER BY sort_order ASC, id ASC'
    ).all(account.id);
  } catch (_) { extra = []; }
  return [base, ...extra.map(p => ({ isBase: false, id: p.id, loop_category: p.loop_category || '', naver_category: p.naver_category || '' }))];
}

// 계정에 배정된 카테고리 안의 글감이 소진됐을 때, 그 카테고리에 속한 활성
// 키워드만 대상으로 트렌드 자동 보충 시도 (전역 handleKeywordExhaustion과 별개,
// 더 좁은 범위 — "더 큰 범위인 카테고리에서 키워드를 찾아" 요청사항의 핵심 로직)
async function refillCategoryKeywords(category) {
  const { getDB } = require('./src/db');
  const db = getDB();
  const kws = db.prepare("SELECT id FROM research_keywords WHERE active = 1 AND TRIM(category) = ?").all(category);
  let totalAdded = 0;
  for (const kw of kws) {
    const res = await collectKeywordItems(kw.id);
    if (res.success) totalAdded += (res.count || 0);
  }
  return totalAdded;
}

// ── 루프 한 스텝 처리 (계정 1개 분량) ─────────────────────────
async function processLoopStep() {
  if (!loopState.running) return;
  const store = getStore();
  const settings = { ...DEFAULT_LOOP_SETTINGS, ...store.get('settings.automationLoop', {}) };

  // 사이클/시간 제한 체크
  if (loopState.totalCycles != null && loopState.cycleIndex >= loopState.totalCycles) {
    writeLog('INFO', 'LOOP', `설정된 실행 횟수(${loopState.totalCycles}회) 도달 — 루프 종료`);
    stopAutomationLoop('실행 횟수 도달');
    return;
  }
  if (loopState.endAt != null && Date.now() >= loopState.endAt) {
    writeLog('INFO', 'LOOP', '설정된 실행 시간 도달 — 루프 종료');
    stopAutomationLoop('실행 시간 도달');
    return;
  }

  // 이번 사이클에서 아직 처리하지 않은 계정 찾기
  const remaining = loopState.accountQueue.filter(id => !loopState.processedThisCycle.includes(id));
  if (remaining.length === 0) {
    // 사이클 완료 → 다음 사이클로
    // 2026-07-23: 완전자동 모드는 등록된 계정을 전부 1회씩 발행하고 나면
    // (일일 한도 도달 여부와 무관하게) 다음 사이클 시작 전 반드시 30분을
    // 대기해야 한다는 사용자 요청 — 이전에는 일일 한도 체크에 끼워져
    // 있던 30분 대기가 사실상 이 역할까지 겸했는데, 프리미엄의 일일
    // 한도 체크를 "경고만, 차단 안 함"으로 바꾸면서 그 부수효과로 사이클
    // 간 대기가 사라져버릴 뻔했음(3초 만에 바로 다음 사이클 시작). 반자동
    // 모드는 실제 자동 발행이 없어 위험이 없으므로 기존처럼 짧게 재개.
    const cycleGapMs = loopState.mode === 'auto' ? 30 * 60000 : 3000;
    loopState.cycleIndex += 1;
    loopState.processedThisCycle = [];
    writeLog('INFO', 'LOOP', `사이클 ${loopState.cycleIndex} 완료 — 다음 사이클까지 ${loopState.mode === 'auto' ? '30분' : '3초'} 대기`);
    scheduleNextLoopStep(cycleGapMs);
    return;
  }

  const accountId = remaining[0];
  const { getDB } = require('./src/db');
  const db = getDB();
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);

  if (!account || account.status === 'expired' || !account.loop_enabled) {
    writeLog('WARN', 'LOOP', '만료/제외된 계정 건너뜀', account?.naver_id || String(accountId));
    if (!account || account.status === 'expired') {
      sendNotification('⚠️ 자동화 루프', `계정 로그인이 만료되어 건너뛰었습니다: ${account?.nickname || account?.naver_id || accountId}`);
    }
    loopState.processedThisCycle.push(accountId);
    // 만료 계정이 바로 다시 걸리는 것을 막기 위해 짧게라도 딜레이(0초 폭주 방지)
    scheduleNextLoopStep(5 * 60000);
    return;
  }

  // 일일 최대 발행 체크 (계정별, 2026-07-23 재설계 — 이전엔 전역 합산 카운트)
  // 2026-07-14: 자동화 루프는 시작 시점에 이미 프리미엄 확인을 마쳤으므로
  // (startAutomationLoop 참고) 여기서는 온라인 시간조작 검사가 포함된
  // getTierLimits()를 매 스텝 다시 호출하지 않고, computeMaxDailyPosts만
  // 재사용해 매번 최신 설정값(사용자가 방금 저장한 무제한/숫자 설정)을
  // 반영하면서도 비용은 store 읽기 수준으로 가볍게 유지한다. 자동화 루프는
  // 시작 자체가 프리미엄 전용이라 이 시점에는 항상 isPremium=true로 취급—
  // 개발자 모드는 checkDailyPostLimit 내부에서 isDev 플래그로 별도 처리.
  const lightTierLimits = { isPremium: true, maxDailyPosts: computeMaxDailyPosts(true, store) };
  const loopLimitCheck = await checkDailyPostLimit(accountId, lightTierLimits);
  if (loopState.mode === 'auto' && loopLimitCheck.blocked) {
    writeLog('INFO', 'LOOP', `일일 최대 발행 도달(계정 ${accountId}, ${loopLimitCheck.todayCount}/${loopLimitCheck.maxDailyPosts}) — 30분 후 재확인`);
    loopState.currentStep = 'waiting';
    scheduleNextLoopStep(30 * 60000);
    return;
  }

  loopState.currentAccountId = accountId;
  loopState.currentStep = 'collecting';

  // 2026-07-06: 계정에 등록된 배정/네이버 카테고리 "쌍" 목록(기본 1개 +
  // 파일럿 계정의 추가 쌍, 최대 5개)을 라운드로빈으로 순회하며 글감을
  // 찾는다. 쌍이 1개뿐인 계정(대부분)은 기존과 완전히 동일하게 동작.
  const categoryPairs = getAccountCategoryPairs(db, account);
  if (!loopState.pairCursor) loopState.pairCursor = {};
  let pairStartIdx = loopState.pairCursor[accountId] || 0;
  if (pairStartIdx >= categoryPairs.length) pairStartIdx = 0;

  let item = null;
  let usedPair = categoryPairs[pairStartIdx] || categoryPairs[0];
  for (let i = 0; i < categoryPairs.length; i++) {
    const pairIdx = (pairStartIdx + i) % categoryPairs.length;
    const pair = categoryPairs[pairIdx];
    let found = pickItemForAccount(db, pair);
    if (!found && pair.loop_category) {
      // 배정된 카테고리 안에서만 소진된 경우 — 전역 소진과 구분해서 처리
      writeLog('WARN', 'LOOP', `배정 카테고리("${pair.loop_category}") 글감 소진 — 카테고리 범위 보충 시도`, account.nickname || account.naver_id);
      if (settings.keywordExhaustion === 'refill') {
        const added = await refillCategoryKeywords(pair.loop_category);
        if (added > 0) {
          writeLog('INFO', 'LOOP', `카테고리("${pair.loop_category}") 트렌드 자동 보충 완료 — ${added}건 추가`);
          found = pickItemForAccount(db, pair);
        }
      }
    }
    if (found) {
      item = found;
      usedPair = pair;
      loopState.pairCursor[accountId] = (pairIdx + 1) % categoryPairs.length;
      break;
    }
  }
  if (!item) {
    // 등록된 쌍 전부를 순회해도 못 찾은 경우: 다른 카테고리/미지정 계정이 쓸
    // 글감이 전역적으로 남아있다면 이 계정만 이번 사이클 건너뛰고 루프 전체는
    // 계속 진행. 전역적으로도 완전히 없을 때만 기존 handleKeywordExhaustion
    // (중단/전역보충/PC종료)으로 처리 — 검증된 전역 소진 동작은 그대로 유지.
    const globalRemaining = db.prepare("SELECT COUNT(*) as cnt FROM research_items WHERE used = 0").get()?.cnt || 0;
    const anyCategoryAssigned = categoryPairs.some(p => p.loop_category);
    if (anyCategoryAssigned && globalRemaining > 0) {
      writeLog('WARN', 'LOOP', `계정 "${account.nickname || account.naver_id}" 배정 카테고리(들) 모두 글감 없음 — 이번 사이클 건너뜀`);
      sendNotification('⚠️ 자동화 루프', `배정된 카테고리에 글감이 없어 이번 회차는 건너뛰었습니다: ${account.nickname || account.naver_id}`);
      loopState.lastResult = { ok: false, accountId, error: '배정 카테고리 글감 소진', mode: loopState.mode };
      loopState.processedThisCycle.push(accountId);
      loopState.currentStep = 'idle';
      scheduleNextLoopStep(5 * 60000);
      return;
    }
    await handleKeywordExhaustion(settings);
    return;
  }
  // 같은 사이클 내 다른 계정에 동일 키워드가 배정되지 않도록 즉시 사용 처리
  // (여러 블로그에 같은 주제를 동시에 올리는 것은 저품질 위험 신호이므로 금지 —
  //  2026-07-05 설계 협의에서 확정된 규칙, 임의로 되돌리지 말 것)
  db.prepare('UPDATE research_items SET used = 1 WHERE id = ?').run(item.id);

  loopState.currentStep = 'generating';
  writeLog('INFO', 'LOOP', `글 생성 시작 — 계정:${account.nickname || account.naver_id}, 키워드:${item.keyword_text}`);

  const genParams = {
    topic: item.keyword_text,
    keywords: [item.keyword_text],
    tone: store.get('settings.tone', 'info'),
    writingStyle: store.get('settings.writingStyle', 'auto'),
    personalExp: store.get('settings.personalExp', 'auto'),
    sentenceStyle: store.get('settings.sentenceStyle', 'auto'),
    targetMin: 2000,
  };
  const genRes = await generatePostContent(genParams);

  if (!genRes.success) {
    writeLog('ERROR', 'LOOP', '글 생성 실패 — 이 계정은 이번 사이클에서 건너뜀', genRes.error);
    loopState.lastResult = { ok: false, accountId, error: genRes.error };
    loopState.processedThisCycle.push(accountId);
    loopState.currentStep = 'idle';
    scheduleNextLoopStep(5000);
    return;
  }

  const result = genRes.result;

  // 완전자동 발행 직전 제목 유사도 검증 (Method 3, 2026-07-05 신규)
  // 카테고리 분리(Method 2)로도 못 거른, 계정 간 콘텐츠 중복/유사 위험에 대한
  // 마지막 안전망 — 기존 30초 스케줄러 포커가 쓰는 calcTitleSimilarity 재사용.
  // 반자동은 사람이 발행 전 직접 검수하므로 이 자동 차단은 완전자동에만 적용.
  if (loopState.mode === 'auto') {
    const similarityThreshold = store.get('settings.similarityThreshold', 70) / 100;
    const recentTitles = db.prepare(
      "SELECT title FROM posts WHERE status IN ('publishing','published') ORDER BY published_at DESC LIMIT 20"
    ).all();
    const tooSimilar = recentTitles.some(r => calcTitleSimilarity(result.title, r.title) >= similarityThreshold);
    if (tooSimilar) {
      writeLog('WARN', 'LOOP', `완전자동 발행 취소 — 최근 발행 글과 제목 유사도 임계치 초과`, `"${(result.title || '').slice(0, 30)}"`);
      sendNotification('⚠️ 자동화 루프', `유사한 제목이 있어 이번 회차는 발행을 건너뛰었습니다: "${(result.title || '').slice(0, 20)}"`);
      loopState.lastResult = { ok: false, accountId, error: '유사 제목으로 발행 취소', mode: 'auto' };
      loopState.processedThisCycle.push(accountId);
      loopState.currentStep = 'idle';
      scheduleNextLoopStep(5000);
      return;
    }
  }

  // 2026-07-08: thumbText(썸네일 전용 문구)도 함께 저장해 반자동 검수
  // 대기 → "글 생성으로 이동" 왕복 시 유실되지 않도록 함.
  // 2026-07-23: tone도 함께 저장 — 완전자동 루프도 환경설정 기본 글 톤이
  // "리뷰형"이면 수동 발행과 동일하게 제휴 광고 게이팅이 적용되어야 함.
  const contentObj = { intro: result.intro, body: result.body, conclusion: result.conclusion, links: result.links || [], thumbText: result.thumbText || '', tone: genParams.tone };
  const autoThumbnail = store.get('settings.customThumbnail', true) !== false;
  // 2026-07-06: 네이버 블로그 발행 카테고리 — 이번 사이클에 실제로 사용된
  // 쌍(usedPair)의 naver_category를 사용(다중 쌍 파일럿). 쌍이 1개뿐인
  // 계정은 usedPair가 곧 accounts.naver_category와 동일해 기존과 동일하게
  // 동작한다. 비어있으면 기존과 동일하게 카테고리 미지정(그 블로그의 마지막
  // 선택값 유지).
  const naverCategory = (usedPair.naver_category || '').trim();

  // 2026-07-06: 자동화 루프에도 수동 "글 생성" 화면과 동일하게 언스플래시
  // 이미지를 자동으로 골라 넣는다 — 기존에는 images:[]로 하드코딩되어 있어
  // 완전자동/반자동 모두 본문에 사진이 전혀 삽입되지 않던 문제 수정.
  // 키 미설정/검색 실패 시에는 경고만 남기고 이미지 없이 발행 진행(발행
  // 자체는 막지 않음 — 수동 흐름과 동일한 완화 처리).
  const imgRes = await autoPickUnsplashImages([item.keyword_text]);
  const loopImages = imgRes.images;
  if (imgRes.error) {
    writeLog('WARN', 'LOOP', '언스플래시 이미지 자동 삽입 건너뜀', imgRes.error);
  }

  // 2026-07-07 신규: 완전자동 발행 직전 "누락 항목" 점검 — 썸네일/이미지/
  // 본문/관련 사이트 중 하나라도 빠져 있으면 그대로 자동 발행하지 않고
  // 검수 대기로 돌린다(사용자 확정 설계). 반자동은 원래도 항상 검수 대기로
  // 가므로 이 점검은 완전자동에만 적용.
  // - 썸네일 누락 판정: 그라데이션 폴백은 "정상"으로 취급하고, 생성 자체가
  //   완전히 실패(타임아웃/캡처 실패 등으로 null 반환)했을 때만 누락으로 봄.
  // - 이미지 누락: 언스플래시 사진을 한 장도 확보하지 못한 경우.
  // - 본문 누락: result.body가 비어있는 경우.
  // - 관련 사이트 누락: result.links가 비어있는 경우.
  // 2026-08-09 신규: 완전자동/반자동 "관련 사이트" 삽입 여부를 환경설정의
  // relatedLinksEnabled/relatedLinksRatio로 확률적으로 결정한다. AI가 생성한
  // result.links 자체는 그대로 두고(아래 누락 판정과 무관하게 항상 생성됨),
  // 실제로 게시글에 넣을지만 별도로 결정 — 비활성화 상태(기본값)면 매번
  // 빈 배열로 처리해 관련 사이트 없이 발행되며, 이 경우 "누락"으로 취급해
  // 검수 대기로 돌리지 않는다(의도적으로 뺀 것이므로).
  const insertRelatedLinks = !!settings.relatedLinksEnabled
    && (Math.random() * 100 < (Number.isFinite(settings.relatedLinksRatio) ? settings.relatedLinksRatio : 70));
  let preGenThumbPath = null;
  const missingParts = [];
  if (loopState.mode === 'auto') {
    if (autoThumbnail && (result.title || item.keyword_text)) {
      // 2026-07-07: 완전자동도 반자동과 동일하게, 이미 확보된 본문 이미지 중
      // 하나를 무작위로 썸네일 배경으로 사용(글과 무관한 사진 삽입 완화).
      const randomBgUrl = loopImages.length
        ? loopImages[Math.floor(Math.random() * loopImages.length)].url
        : null;
      // 2026-07-08: thumbText가 있으면 제목/키워드 대신 우선 사용.
      preGenThumbPath = await generateThumbnail((result.thumbText || '').trim() || result.title || item.keyword_text, result.hashtags || [], randomBgUrl);
    }
    if (autoThumbnail && !preGenThumbPath) missingParts.push('썸네일');
    if (!loopImages.length) missingParts.push('이미지');
    if (!result.body || !result.body.trim()) missingParts.push('본문');
    // 2026-08-09 수정: 이번 회차에 관련 사이트를 넣기로 한 경우(insertRelatedLinks)
    // 에만 누락 여부를 판정 — 비활성화/무작위로 뺀 경우는 애초에 필요 없으므로 제외.
    if (insertRelatedLinks && (!result.links || !result.links.length)) missingParts.push('관련 사이트');
  }
  const needsReview = loopState.mode === 'auto' && missingParts.length > 0;
  const finalStatus = (loopState.mode === 'semi' || needsReview) ? 'review' : 'publishing';
  const finalSource = loopState.mode === 'semi' ? 'loop_semi' : (needsReview ? 'loop_auto_review' : 'loop_auto');
  const memo = needsReview
    ? `완전자동에서 발행되었으나 ${missingParts.join(', ')}가 누락되어 검수 대기로 이동되었습니다.`
    : '';
  // 관련 사이트를 넣지 않기로 했으면 실제 저장/발행에 쓰일 contentObj에서 비움
  if (!insertRelatedLinks) contentObj.links = [];

  const insertInfo = db.prepare(
    `INSERT INTO posts (account_id, naver_id, title, content_json, hashtags, images_json, status, category, visibility, auto_thumbnail, source, memo, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))`
  ).run(
    accountId, account.naver_id || '', result.title || item.keyword_text,
    JSON.stringify(contentObj), JSON.stringify(result.hashtags || []), JSON.stringify(loopImages),
    finalStatus,
    naverCategory, 'public', autoThumbnail ? 1 : 0,
    finalSource, memo
  );
  const postId = insertInfo.lastInsertRowid;

  if (loopState.mode === 'semi') {
    writeLog('INFO', 'LOOP', `반자동 — 검수 대기 등록 완료: "${(result.title || '').slice(0, 30)}"`);
    sendNotification('📝 검수 대기 추가', `"${(result.title || '').slice(0, 24)}" — 검수 후 발행하세요`);
    loopState.lastResult = { ok: true, accountId, title: result.title, mode: 'semi' };
    loopState.processedThisCycle.push(accountId);
    loopState.currentStep = 'idle';
    // 반자동은 실제 발행이 일어나지 않으므로 30분 강제 딜레이 없이 바로 다음 계정 진행
    scheduleNextLoopStep(2000);
    return;
  }

  if (needsReview) {
    writeLog('WARN', 'LOOP', `완전자동 — ${missingParts.join(', ')} 누락으로 검수 대기로 이동`, `"${(result.title || '').slice(0, 30)}"`);
    sendNotification('📝 검수 대기로 이동', `${missingParts.join(', ')} 누락 — "${(result.title || '').slice(0, 24)}"`);
    loopState.lastResult = { ok: false, accountId, error: `${missingParts.join(', ')} 누락으로 검수 대기 이동`, mode: 'auto' };
    loopState.processedThisCycle.push(accountId);
    loopState.currentStep = 'idle';
    // 실제 발행이 일어나지 않았으므로(도배 위험 없음) 반자동과 동일하게 바로 다음 계정 진행
    scheduleNextLoopStep(2000);
    return;
  }

  // 완전자동: 즉시 발행
  loopState.currentStep = 'publishing';
  try {
    // 2026-07-16 추가: 지금까지는 headless를 아예 전달하지 않아 완전자동
    // 루프는 항상 창이 숨겨진 채로(headless=true 고정) 발행됐음 —
    // "글 생성" 화면의 브라우저 표시 체크박스가 전혀 적용되지 않던 문제.
    // settings.autoShowPublishWindow를 반영해 체크박스와 연동한다.
    const autoShowPublishWindow = getStore().get('settings.autoShowPublishWindow', false);
    // [진단 마커 2026-07-16] 실제로 읽힌 설정값을 그대로 로그로 남김 —
    // 체크박스 저장이 안 됐는지, 읽는 시점이 잘못됐는지 구분하기 위함.
    writeLog('INFO', 'LOOP', '[진단] autoShowPublishWindow 설정값', JSON.stringify({ autoShowPublishWindow, willBeHeadless: !autoShowPublishWindow }));
    await publishToNaver({
      accountId, postId, title: result.title || item.keyword_text,
      content: contentObj, hashtags: result.hashtags || [], images: loopImages,
      category: naverCategory, visibility: 'public', autoThumbnail,
      preGeneratedThumbPath: preGenThumbPath,
      headless: !autoShowPublishWindow,
    });
    db.prepare("UPDATE posts SET status='publishing', published_at=datetime('now','localtime') WHERE id=?").run(postId);
    writeLog('INFO', 'LOOP', `완전자동 발행 완료: "${(result.title || '').slice(0, 30)}"`);
    sendNotification('📝 자동 발행 완료', `"${(result.title || '').slice(0, 24)}"`);
    loopState.lastResult = { ok: true, accountId, title: result.title, mode: 'auto' };
  } catch (err) {
    db.prepare("UPDATE posts SET status='failed', error_msg=? WHERE id=?").run(err.message, postId);
    writeLog('ERROR', 'LOOP', '완전자동 발행 실패', err.message);
    sendNotification('⚠️ 자동 발행 실패', `"${(result.title || '').slice(0, 24)}"`);
    loopState.lastResult = { ok: false, accountId, error: err.message, mode: 'auto' };
  }

  loopState.processedThisCycle.push(accountId);

  // 2026-07-06 수정: 기존에는 계정을 1개 처리할 때마다 무조건 최소 30분을
  // 대기해서, 계정이 여러 개면 계정 간에도 30분씩 밀려 각 계정이 한 바퀴
  // 도는 데 (계정 수 × 30분)이 걸리고 있었음. 사용자 확정 의도: "등록된
  // 계정이 모두 한 번씩 발행(=한 사이클)을 마친 뒤에만 최소 30분을 대기하고,
  // 그 다음에 다음 사이클(각 계정의 2번째 발행)을 시작한다" — 즉 30분
  // 하한선은 사이클과 사이클 사이에만 적용되고, 같은 사이클 내 계정 간에는
  // (서로 다른 블로그라 저품질/도배 위험이 없으므로) 바로 다음 계정으로 진행.
  const cycleComplete = loopState.processedThisCycle.length >= loopState.accountQueue.length;
  if (cycleComplete) {
    loopState.currentStep = 'waiting';
    const intervalMin = store.get('settings.intervalMin', 30);
    const delayMin = Math.max(30, intervalMin); // 사이클 완료 후 다음 사이클 시작 전 최소 대기 — 저품질 방지 하드 플로어
    loopState.nextRunAt = Date.now() + delayMin * 60000;
    scheduleNextLoopStep(delayMin * 60000);
  } else {
    loopState.currentStep = 'idle';
    loopState.nextRunAt = Date.now() + 5000;
    scheduleNextLoopStep(5000);
  }
}

// ── IPC: 자동화 루프 제어 ──────────────────────────────────────
ipcMain.handle('automationLoop:start', async (event, { mode }) => startAutomationLoop(mode));

ipcMain.handle('automationLoop:stop', () => {
  stopAutomationLoop('사용자 요청');
  return { success: true, state: publicLoopState() };
});

ipcMain.handle('automationLoop:getStatus', () => {
  const state = publicLoopState();
  try {
    if (state.currentAccountId) {
      const { getDB } = require('./src/db');
      const acc = getDB().prepare('SELECT nickname, naver_id FROM accounts WHERE id = ?').get(state.currentAccountId);
      state.currentAccountName = acc ? (acc.nickname || acc.naver_id) : null;
    }
  } catch { /* 표시용 부가 정보이므로 실패해도 무시 */ }
  return { success: true, state };
});

ipcMain.handle('automationLoop:cancelShutdown', () => {
  cancelShutdownCountdown();
  return { success: true, state: publicLoopState() };
});

// ── IPC: 반자동 검수 대기 목록 ─────────────────────────────────
// 2026-10-06 수정(크래시 긴급 수정): 기존엔 p.*로 images_json(사진 base64
// 데이터)까지 전부 불러왔는데, ReviewQueue.jsx 목록 화면은 사진을 전혀
// 표시하지 않음에도 이 무거운 데이터를 매번 통째로 IPC로 직렬화해 넘기고
// 있었음. 임시저장 글에 용량이 큰 사진이 쌓이면(실사용 중 한 건이
// 500MB대까지 발생) Electron이 직렬화 과정에서 그대로 죽는(EXC_BREAKPOINT
// 네이티브 크래시) 문제가 확인됨. 목록에는 사진이 필요 없으므로
// images_json만 제외하고 나머지 컬럼만 명시적으로 선택 — DB에 아무리
// 큰 사진이 쌓여 있어도 목록 화면 자체는 더 이상 죽지 않도록 함. 사진이
// 실제로 필요한 "테스트로 열기"/"글 생성으로 이동" 시점에는 아래
// post:getReviewImages로 그 글 하나만 따로 불러온다.
ipcMain.handle('post:getReviewQueue', () => {
  try {
    const { getDB } = require('./src/db');
    const rows = getDB().prepare(`
      SELECT p.id, p.account_id, p.naver_id, p.title, p.content_json, p.hashtags,
             p.status, p.scheduled_at, p.published_at, p.post_url, p.error_msg,
             p.created_at, p.category, p.visibility, p.auto_thumbnail, p.source, p.memo,
             a.naver_id as account_naver_id, a.nickname as account_nickname
      FROM posts p LEFT JOIN accounts a ON a.id = p.account_id
      WHERE p.status = 'review'
      ORDER BY p.created_at DESC
    `).all();
    return { success: true, posts: rows };
  } catch (err) {
    return { success: false, error: err.message, posts: [] };
  }
});

// ── IPC: 검수 대기 글 한 건의 사진만 조회 (2026-10-06 신규) ──────────
// 위 post:getReviewQueue가 더 이상 images_json을 내려주지 않게 되면서,
// "테스트로 열기"/"글 생성으로 이동"처럼 실제로 사진이 필요한 시점에만
// 글 한 건의 images_json을 따로 불러오기 위한 핸들러. status='review'
// 조건을 그대로 둬서 검수 대기가 아닌 글의 사진을 엉뚱하게 노출하지 않음.
ipcMain.handle('post:getReviewImages', (event, { id }) => {
  try {
    const { getDB } = require('./src/db');
    const row = getDB().prepare("SELECT images_json FROM posts WHERE id = ? AND status = 'review'").get(id);
    if (!row) return { success: false, error: '대상 글을 찾을 수 없습니다.' };
    let images = [];
    try { images = JSON.parse(row.images_json || '[]'); } catch { /* 무시 */ }
    return { success: true, images };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 발행 전 미리보기에서 "임시저장" — 검수 대기로 저장 (2026-08-09 신규) ──
// AI로 이미 생성한 글(토큰 소모 완료)을, 기능 추가/버그 수정으로 인한 앱
// 재시작 전에 잃어버리지 않도록 저장해두는 용도. 반자동 루프가 검수 대기
// 글을 저장할 때와 동일한 INSERT 방식을 재사용해 status='review'로 저장
// 한다. 저장 후 프론트에서 "검수 대기" 화면으로 이동시키면, 나중에 AI를
// 다시 호출하지 않고 "글 생성으로 이동"/"테스트로 열기"로 그대로 불러올
// 수 있다.
ipcMain.handle('post:saveDraft', async (event, { accountId, post }) => {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const account = db.prepare('SELECT naver_id FROM accounts WHERE id = ?').get(accountId);
    const contentObj = {
      intro: post.intro, body: post.body, conclusion: post.conclusion,
      links: post.links || [], thumbText: post.thumbText || '',
      tone: post.tone || '',
      // 2026-08-09 신규: 리뷰형 지정 제품명도 함께 저장해 재사용 시 복원
      reviewProductName: post.reviewProductName || '',
      // 2026-08-09 신규: 사용자가 입력한 원본 주제/키워드도 함께 저장 —
      // 기존엔 저장이 안 돼서 재사용 시 "주제" 칸에 AI가 만든 제목이
      // 대신 채워지고 "키워드" 칸은 빈 채로 나오는 문제가 있었음.
      topic: post.topic || '',
      keywords: post.keywords || '',
      // 2026-08-09 신규: "관련 사이트를 게시글에 삽입" 체크 여부도 함께 저장해
      // 재사용 시 그대로 복원(links 자체는 항상 원본 그대로 저장됨).
      insertLinks: !!post.insertLinks,
      // 2026-10-01 신규: 본문 중간 링크 카드 — 이름/URL은 매번 직접 입력하는
      // 값이라 재사용 시에도 사용자가 입력한 값 그대로만 복원(자동 생성 없음).
      bodyLinkName: post.bodyLinkName || '',
      bodyLinkUrl: post.bodyLinkUrl || '',
      insertBodyLink: !!post.insertBodyLink,
    };
    const insertInfo = db.prepare(
      `INSERT INTO posts (account_id, naver_id, title, content_json, hashtags, images_json, status, category, visibility, auto_thumbnail, source, memo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'review', ?, ?, ?, ?, ?, datetime('now','localtime'))`
    ).run(
      accountId, account?.naver_id || '', post.title || '(제목 없음)',
      JSON.stringify(contentObj), JSON.stringify(post.hashtags || []), JSON.stringify(post.images || []),
      post.category || '', post.visibility || 'public', post.autoThumbnail ? 1 : 0,
      'manual_draft', '발행 전 미리보기에서 임시저장됨'
    );
    return { success: true, postId: insertInfo.lastInsertRowid };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('post:publishReview', async (event, { id }) => {
  const { getDB } = require('./src/db');
  const db = getDB();
  try {
    const post = db.prepare("SELECT * FROM posts WHERE id = ? AND status = 'review'").get(id);
    if (!post) return { success: false, error: '대상 글을 찾을 수 없습니다.' };

    db.prepare("UPDATE posts SET status='publishing' WHERE id=?").run(id);

    // 2026-07-07: 반자동은 수동 발행처럼 이미지 카드를 클릭해 썸네일 배경을
    // 고를 UI가 없으므로, 이미 확보된 본문 이미지 중 하나를 무작위로 골라
    // 썸네일 배경으로 사용한다(글과 무관한 사진이 배경에 들어가는 문제 완화).
    const reviewImages = JSON.parse(post.images_json || '[]');
    const randomBgUrl = reviewImages.length
      ? reviewImages[Math.floor(Math.random() * reviewImages.length)].url
      : null;
    // 2026-07-08: content_json에 함께 저장된 썸네일 전용 문구가 있으면
    // 제목 대신 썸네일에 사용
    const reviewContent = JSON.parse(post.content_json || '{}');

    await publishToNaver({
      accountId: post.account_id, postId: post.id, title: post.title,
      thumbText: reviewContent.thumbText || null,
      content: reviewContent,
      hashtags: JSON.parse(post.hashtags || '[]'),
      images: reviewImages,
      category: post.category || '', visibility: post.visibility || 'public',
      autoThumbnail: !!post.auto_thumbnail,
      thumbBgUrl: randomBgUrl,
    });
    db.prepare("UPDATE posts SET status='publishing', published_at=datetime('now','localtime') WHERE id=?").run(id);
    writeLog('INFO', 'LOOP', `반자동 검수 승인 발행 완료: "${(post.title || '').slice(0, 30)}"`);
    return { success: true };
  } catch (err) {
    db.prepare("UPDATE posts SET status='failed', error_msg=? WHERE id=?").run(err.message, id);
    writeLog('ERROR', 'LOOP', '반자동 검수 발행 실패', err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('post:deleteReview', (event, { id }) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare("DELETE FROM posts WHERE id = ? AND status = 'review'").run(id);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: 검수 대기 글을 "발행 완료"로 수동 표시 (2026-08-25 신규, 개발자 전용) ──
// 테스트 발행(publish:test)은 postId 없이 동작하고 DB를 전혀 건드리지 않으므로,
// 사용자가 테스트 발행 결과에 만족해 SE3 편집기에서 "발행"을 직접(수동으로)
// 눌러 실제로 게시했더라도 앱은 그 사실을 알 방법이 없어 검수 대기 화면에
// 원본 글이 계속 REVIEW 상태로 남는 문제가 있었음. 이 핸들러는 그 간극을
// 메우기 위해 사용자가 직접 "발행 완료" 버튼을 눌렀을 때만 상태를 갱신한다
// (자동 감지가 아닌 수동 확인 — 실제 발행 여부는 사용자 본인만 알 수 있음).
// status를 'published'로 바꾸면 post:getReviewQueue가 WHERE status='review'로
// 필터링하므로 검수 대기 목록에서는 자동으로 사라지고, 대시보드/발행 이력에는
// published_at 기준으로 정상 집계된다 — 행을 DELETE하지 않는 이유는 집계 유지.
ipcMain.handle('post:markPublished', (event, { id }) => {
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const post = db.prepare("SELECT id FROM posts WHERE id = ? AND status = 'review'").get(id);
    if (!post) return { success: false, error: '대상 글을 찾을 수 없습니다.' };
    // 2026-10-06 수정: 위와 동일 — 발행 완료 처리 시 사진 데이터 비움.
    db.prepare("UPDATE posts SET status='published', published_at=datetime('now','localtime'), images_json='[]' WHERE id=?").run(id);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── 계정 세션 라이브 체크 (2026-07-22 신규) ───────────────────────
// 배경: 계정 관리 화면에 활성/만료/오류 상태 배지는 이미 있었지만, 이를
// 갱신하는 account:checkStatus 핸들러가 preload.js/렌더러 어디에서도 호출
// 되지 않아 실제로는 한 번도 동작한 적이 없었음(사용자 실사용 중 발견).
// 게다가 그 핸들러는 로컬에 저장된 NID_AUT 쿠키의 "달력상 만료 날짜"만
// 계산하는 방식이라, 쿠키 날짜는 안 지났는데 네이버 서버가 보안상 세션을
// 거부하는 이번 실제 사례(카테고리 로드가 로그인 페이지로 리다이렉트)는
// 애초에 잡아낼 수 없는 구조였음. 그래서 "로컬 계산"이 아니라 매번 실제로
// 네이버에 라이브로 물어보는 방식으로 교체 — blog:getCategories가 이미
// 쓰고 있는 "로그인 페이지로 리다이렉트되는지" 판별 로직을 재사용하되,
// SE2 에디터가 다 뜨기를 기다리지 않고 페이지 로드 직후 URL만 확인해
// 훨씬 가볍고 빠르게 만듦(카테고리 추출이 목적이 아니라 세션 생존 여부만
// 확인하면 되므로).
async function checkAccountSessionLive(accountId) {
  const { getDB } = require('./src/db');
  const db = getDB();
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account?.cookies_encrypted || !account.naver_id) return null;

  const cookies = JSON.parse(decrypt(account.cookies_encrypted) || '[]');
  const naverId = account.naver_id;
  const partition = `sesschk-${accountId}-${Date.now()}`;
  const ses = electronSession.fromPartition(partition);
  for (const cookie of cookies) {
    try {
      const urlBase = cookie.domain?.startsWith('.')
        ? `https://www${cookie.domain}`
        : `https://${cookie.domain || 'naver.com'}`;
      await ses.cookies.set({
        url: urlBase, name: cookie.name, value: cookie.value,
        domain: cookie.domain, path: cookie.path || '/',
        secure: !!cookie.secure, httpOnly: !!cookie.httpOnly,
        expirationDate: cookie.expirationDate,
      });
    } catch {}
  }

  const chkWin = new BrowserWindow({
    width: 1200, height: 800, show: false,
    webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true },
  });
  chkWin.setMenuBarVisibility(false);

  const isLoginPage = (title, url) => /nid\.naver\.com|NAVER 로그인/.test(`${title} ${url}`);

  return new Promise((resolve) => {
    let settled = false;
    const done = (status) => {
      if (settled) return;
      settled = true;
      if (!chkWin.isDestroyed()) chkWin.destroy();
      resolve(status);
    };

    // 카테고리 로드(45초)와 달리 SE2 에디터 로딩을 기다릴 필요가 없어
    // 전체 타임아웃을 20초로 짧게 둠 — 그래도 판단이 안 서면(네트워크
    // 지연 등) 상태를 함부로 바꾸지 않고 null(판단 보류) 반환.
    const globalTimeout = setTimeout(() => {
      writeLog('WARN', 'SESSION_CHECK', `세션 확인 타임아웃 — 상태 유지`, `accountId=${accountId}`);
      done(null);
    }, 20000);

    chkWin.webContents.once('did-finish-load', async () => {
      // 네이버 쪽 클라이언트 자바스크립트 리다이렉트가 로드 직후 바로
      // 일어나지 않을 수 있어 짧게 한 번 더 대기 후 최종 URL을 확인.
      await new Promise(r => setTimeout(r, 1500));
      if (settled) return;
      try {
        const title = chkWin.webContents.getTitle();
        const url = chkWin.webContents.getURL();
        clearTimeout(globalTimeout);
        if (isLoginPage(title, url)) {
          writeLog('WARN', 'SESSION_CHECK', `세션 만료 감지 — 로그인 페이지로 리다이렉트`, `accountId=${accountId}, naverId=${naverId}`);
          done('expired');
        } else {
          writeLog('INFO', 'SESSION_CHECK', `세션 정상`, `accountId=${accountId}, naverId=${naverId}`);
          done('active');
        }
      } catch (e) {
        clearTimeout(globalTimeout);
        done(null);
      }
    });

    chkWin.webContents.on('did-fail-load', () => {
      clearTimeout(globalTimeout);
      done(null);
    });

    chkWin.loadURL(`https://blog.naver.com/PostWriteForm.naver?blogId=${naverId}`).catch(() => {
      clearTimeout(globalTimeout);
      done(null);
    });
  });
}

// 앱 시작 시 등록된 계정을 하나씩(동시 실행 아님) 순차적으로 확인 — 여러
// 계정을 동시에 열면 네이버 쪽에 부담을 주거나 서로 다른 세션 파티션이
// 리소스를 한꺼번에 잡아먹을 수 있어 순서대로 처리(사용자 요청,
// 2026-07-22). 계정당 간격을 살짝 두어 연속 요청처럼 보이지 않게 함.
async function runStartupSessionCheck() {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    // status='error'(아이디 불일치 등 세션과 무관한 별개 문제로 이미 표시된
    // 계정)는 이 세션 확인 대상에서 제외 — 세션이 살아있다고 나와도 그
    // 문제가 해결된 게 아니므로 함부로 'active'로 덮어쓰면 안 됨.
    const accounts = db.prepare("SELECT id FROM accounts WHERE status IS NOT 'error'").all();
    writeLog('INFO', 'SESSION_CHECK', `앱 시작 세션 확인 시작 — 계정 ${accounts.length}개`);
    for (const { id } of accounts) {
      const status = await checkAccountSessionLive(id);
      if (status === 'expired' || status === 'active') {
        db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run(status, id);
      }
      await new Promise(r => setTimeout(r, 1500));
    }
    writeLog('INFO', 'SESSION_CHECK', `앱 시작 세션 확인 완료`);
    // 2026-08-14 신규(사용자 요청): 계정 세션 확인이 끝난 직후 트렌드를
    // 백그라운드에서 미리 불러와 캐시 — 사용자가 트렌드 페이지에 들어갈 때
    // 대기 없이 바로 보이도록 함. await 없이 fire-and-forget(세션 확인
    // 완료 처리를 지연시키지 않음).
    prefetchCreatorAdvisorTrends();
    // 2026-08-25 신규(사용자 요청): 게시물별 조회수도 트렌드와 동일하게
    // 백그라운드에서 미리 수집 — 발행 이력 화면 진입 시 새로고침 없이
    // 바로 보이도록 함. fire-and-forget.
    prefetchPostViewStats();
  } catch (e) {
    writeLog('WARN', 'SESSION_CHECK', '앱 시작 세션 확인 실패', e.message);
  }
}

// ── IPC: blog:getCategories ───────────────────────────────────
// 방식: BrowserWindow로 SE2 에디터 → 발행 버튼 클릭 → 카테고리 드롭다운 container-li 추출
ipcMain.handle('blog:getCategories', async (_, accountId) => {
  try {
    // ── 캐시 히트 → 즉시 반환 ──────────────────────────────
    if (categoryCache.has(accountId)) {
      return { success: true, categories: categoryCache.get(accountId) };
    }

    const { getDB } = require('./src/db');
    const account = getDB().prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
    if (!account?.cookies_encrypted) return { success: false, error: '계정 정보 없음' };

    const cookies = JSON.parse(decrypt(account.cookies_encrypted) || '[]');
    const naverId = account.naver_id;
    if (!naverId) return { success: false, error: 'naver_id 없음' };

    writeLog('INFO', 'CATEGORY', '카테고리 로드 시작', `accountId=${accountId}`);
    writeLog('INFO', 'CATEGORY', `naverId=${naverId}, 쿠키수=${cookies.length}`);

    // ── 격리 세션 + 쿠키 주입 ──────────────────────────────
    // 2026-07-19 수정: persist:cat-{accountId}처럼 계정마다 고정된 이름의
    // "디스크에 저장되는" 세션을 재사용하고 있었음 — CATTOPIC(실제 카테고리
    // 불러오기) 기능에서 겪었던 것과 완전히 동일한 구조. 이 경우 로그인
    // 페이지로 리다이렉트되는 문제가 실사용 확인됨(발행 버튼을 찾다가
    // 로그인 화면의 문구들만 검색됨). 발행 기능(publishToNaver)처럼 매번
    // 완전히 새로운, 저장되지 않는 임시 세션을 쓰도록 변경.
    const partition = `cat-${accountId}-${Date.now()}`;
    const ses = electronSession.fromPartition(partition);
    for (const cookie of cookies) {
      try {
        const urlBase = cookie.domain?.startsWith('.')
          ? `https://www${cookie.domain}`
          : `https://${cookie.domain || 'naver.com'}`;
        await ses.cookies.set({
          url: urlBase, name: cookie.name, value: cookie.value,
          domain: cookie.domain, path: cookie.path || '/',
          secure: !!cookie.secure, httpOnly: !!cookie.httpOnly,
          expirationDate: cookie.expirationDate,
        });
      } catch {}
    }

    // ── BrowserWindow 생성 (백그라운드) ────────────────────
    const catWin = new BrowserWindow({
      width: 1300, height: 860, show: false,
      webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true },
    });
    catWin.setMenuBarVisibility(false);
    catWin.webContents.on('will-prevent-unload', (e) => e.preventDefault());

    const writeUrl = `https://blog.naver.com/PostWriteForm.naver?blogId=${naverId}`;

    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        if (!catWin.isDestroyed()) catWin.destroy();
        resolve(result);
      };

      // 전체 타임아웃 (2026-07-06: 30초 → 45초로 상향.
      // 안쪽 에디터 대기 루프(waitForEditor)가 자체적으로 최대 60회 × 600ms
      // = 36초까지 기다린 뒤에야 "에디터 대기 타임아웃 — 그래도 진행"으로
      // 스스로 복구를 시도하는데, 바깥쪽 전체 타임아웃이 30초로 그보다
      // 짧게 설정돼 있어 안쪽 루프가 복구를 시도해보기도 전에 항상 먼저
      // 실패 처리되는 경합(race) 버그가 있었음. 새로 추가한 계정처럼
      // 세션 파티션이 처음 쓰이거나 에디터 로딩이 27~30초를 넘기는
      // 경우 이 버그에 걸려 실제로는 조금만 더 기다리면 성공할 수 있는
      // 상황도 무조건 타임아웃 처리됐음. 안쪽 루프 최대 소요시간(36초)
      // + 이후 단계(발행 버튼 클릭 최대 3초, 카테고리 추출 약 1~4초)를
      // 감안해 여유 있게 45초로 상향.
      const globalTimeout = setTimeout(() => {
        writeLog('WARN', 'CATEGORY', '카테고리 로드 타임아웃');
        done({ success: false, error: '타임아웃' });
      }, 45000);

      const sleep = (ms) => new Promise(r => setTimeout(r, ms));

      // SE2 에디터 준비 대기 — se-wrap 감지 + input_buffer iframe 추가 확인
      const waitForEditor = async () => {
        writeLog('INFO', 'CATEGORY', 'SE2 에디터 초기화 대기');
        let seWrapFound = false;
        for (let i = 0; i < 60; i++) {
          await sleep(600);
          if (settled) return;
          try {
            const state = await catWin.webContents.executeJavaScript(`
              (function() {
                var wrap = !!(document.querySelector('.se-wrap') || document.querySelector('[class*="se-wrap"]'));
                var iframe = !!(document.querySelector('iframe[id^="input_buffer"]'));
                return wrap + '|' + iframe;
              })()
            `);
            const [wrap, iframe] = state.split('|');
            if (wrap === 'true' && iframe === 'true') { seWrapFound = true; break; }
            if (wrap === 'true') seWrapFound = true; // wrap만 있어도 일단 기록
          } catch {}
        }
        if (!seWrapFound) {
          writeLog('WARN', 'CATEGORY', '에디터 대기 타임아웃 — 그래도 진행');
        }
        writeLog('INFO', 'CATEGORY', 'SE2 에디터 준비 완료');
        await sleep(2000); // 에디터 완전 초기화 보장 대기

        // ── 발행 버튼: executeJavaScript 텍스트 기반 클릭
        let clickResult = 'NOT_TRIED';
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            clickResult = await catWin.webContents.executeJavaScript(`
              (function() {
                var btns = Array.from(document.querySelectorAll('button, [role="button"], a'));
                var btn = btns.find(function(b) { return (b.textContent || '').trim() === '발행'; });
                if (!btn) btn = btns.find(function(b) {
                  var t = (b.textContent || '').trim();
                  return t === '발행' || (t.includes('발행') && !t.includes('예약') && t.length < 5);
                });
                if (btn) { btn.click(); return '클릭완료:발행'; }
                // debug: 현재 보이는 버튼 텍스트 목록
                return 'NOT_FOUND:' + btns.slice(0,10).map(function(b){ return (b.textContent||'').trim().slice(0,10); }).join(',');
              })()
            `);
            if (clickResult.startsWith('클릭완료')) break;
          } catch(e) { clickResult = 'ERR:' + e.message; }
          await sleep(1000);
        }
        writeLog('INFO', 'CATEGORY', '발행 버튼 클릭', clickResult);
        if (clickResult.startsWith('NOT_FOUND')) {
          // 2026-07-19 추가: 발행 버튼을 못 찾을 때, 실제 페이지가 무엇인지
          // (로그인 화면으로 리다이렉트된 것인지 등) 바로 확인할 수 있도록
          // 제목/주소를 함께 남김 (CATTOPIC에서 효과를 봤던 진단 방식)
          let pageInfo = null;
          try {
            pageInfo = await catWin.webContents.executeJavaScript(
              `({ title: document.title, url: document.URL })`
            );
            writeLog('WARN', 'CATEGORY', '발행 버튼 못 찾음 - 페이지 정보', JSON.stringify(pageInfo));
          } catch {}
          // 2026-07-19 추가: 여기서 이미 실패가 사실상 확정된 상태인데도
          // 계속 다음 단계(카테고리 추출)를 시도하다가, 전체 타임아웃(45초)
          // 으로 창이 먼저 파괴돼 "Object has been destroyed" 오류가 뒤늦게
          // 나던 문제가 실사용 확인됨. 여기서 바로 실패 처리하고 종료.
          const isLoginPage = pageInfo && /nid\.naver\.com|NAVER 로그인/.test(pageInfo.title + pageInfo.url);
          done({
            success: false,
            error: isLoginPage
              ? '로그인 세션이 유효하지 않습니다 (재로그인 후 다시 시도해주세요)'
              : '발행 버튼을 찾을 수 없습니다',
          });
          return;
        }
        await sleep(3000); // 발행 패널 열릴 때까지 충분히 대기

        // ── 카테고리 드롭다운 버튼 클릭 → catBtn 조상 컨테이너에서 li 추출
        try {
          const cats = await catWin.webContents.executeJavaScript(`
            (function() {
              try {
                var SYSTEM = /^(전체보기|저장|발행|예약 발행|예약|취소|닫기|전체공개|비공개|이웃공개|서로이웃|댓글허용|공감허용|검색허용|링크 허용|외부 공유|CCL|발행 설정|새 글쓰기|내 블로그|관리|통계|기본 서체|사진|MYBOX|동영상|스티커|인용구|구분선|링크|파일|일정)$/;

                // 카테고리 드롭다운 버튼 탐색
                var catBtn = null;
                var btns = Array.from(document.querySelectorAll('button, [role="button"]'));

                // 전략 1: 버튼/조상 클래스에 'category' 포함
                for (var i = 0; i < btns.length; i++) {
                  var b = btns[i];
                  var el = b;
                  for (var j = 0; j < 5; j++) {
                    if ((el.className || '').toLowerCase().includes('category')) { catBtn = b; break; }
                    el = el.parentElement;
                    if (!el) break;
                  }
                  if (catBtn) break;
                }

                // 전략 2: 발행 패널 내 시스템 버튼 제외 후 남은 버튼 = 카테고리 버튼
                if (!catBtn) {
                  var panel = document.querySelector('[class*="publish"], [class*="setting"], [class*="panel"]');
                  var panelBtns = panel ? Array.from(panel.querySelectorAll('button')) : btns;
                  catBtn = panelBtns.find(function(b) {
                    var t = (b.textContent || '').trim();
                    return t.length >= 1 && t.length <= 20 && !SYSTEM.test(t) && !/^\\d+$/.test(t);
                  });
                }

                var catBtnText = catBtn ? (catBtn.textContent || '').trim() : 'NOT_FOUND';

                // 드롭다운 클릭
                if (catBtn) catBtn.click();

                return new Promise(function(resolve) {
                  setTimeout(function() {
                    try {
                      // catBtn 조상 컨테이너 탐색 (category 클래스 포함)
                      var container = null;
                      if (catBtn) {
                        var el = catBtn;
                        for (var k = 0; k < 10; k++) {
                          el = el.parentElement;
                          if (!el) break;
                          if ((el.className || '').toLowerCase().includes('category')) { container = el; break; }
                        }
                      }

                      var items;
                      if (container) {
                        items = Array.from(container.querySelectorAll('li'));
                      } else if (catBtn && catBtn.parentElement) {
                        items = Array.from(catBtn.parentElement.querySelectorAll('li'));
                      } else {
                        items = [];
                      }

                      var result = items
                        .map(function(li) { return (li.textContent || '').trim().replace(/\\s+/g, ' '); })
                        .filter(function(t) {
                          return t.length >= 1 && t.length <= 30 && !SYSTEM.test(t) && !/^\\d+$/.test(t);
                        });

                      resolve({ cats: result, catBtnText: catBtnText, containerFound: !!container });
                    } catch(e2) { resolve({ cats: [], catBtnText: catBtnText, err: e2.message }); }
                  }, 1000);
                });
              } catch(e) { return { cats: [], err: e.message }; }
            })()
          `);

          const catList = cats.cats || [];
          writeLog('INFO', 'CATEGORY', '추출 결과 (container-li)',
            JSON.stringify(catList) + ' | catBtn=' + cats.catBtnText + ' | container=' + cats.containerFound);

          if (catList.length > 0) {
            categoryCache.set(accountId, catList);
            writeLog('INFO', 'CATEGORY', '카테고리 로드 성공 (캐시 저장)', `${catList.length}개`);
            clearTimeout(globalTimeout);
            done({ success: true, categories: catList });
          } else {
            writeLog('WARN', 'CATEGORY', '카테고리 미추출 — 빈 결과', JSON.stringify(cats));
            clearTimeout(globalTimeout);
            done({ success: false, error: '카테고리를 찾지 못했습니다' });
          }
        } catch (e) {
          writeLog('ERROR', 'CATEGORY', '카테고리 JS 실행 오류', e.message);
          clearTimeout(globalTimeout);
          done({ success: false, error: e.message });
        }
      };

      catWin.loadURL(writeUrl).then(() => waitForEditor()).catch((e) => {
        writeLog('ERROR', 'CATEGORY', '에디터 로드 실패', e.message);
        clearTimeout(globalTimeout);
        done({ success: false, error: e.message });
      });
    });

  } catch (e) {
    writeLog('ERROR', 'CATEGORY', '카테고리 로드 실패', e.message);
    return { success: false, error: e.message };
  }
});

// ── IPC: blog:getCategoryTopics (2026-07-06, 실제 추출 기능 완성) ──
// 목적: 블로그 관리자 페이지(admin.blog.naver.com)의 카테고리 관리
// 화면에서 실제 카테고리명 ↔ 주제분류(네이버 표준 카테고리) 매칭을
// 읽어와 { 표준주제분류: 실제카테고리명 } 매핑을 반환한다.
//
// 조사 과정에서 확인된 사실(향후 DOM 변경 시 참고):
// - 카테고리 트리는 iframe#papermain 안에 있고, 각 항목은
//   <li class="tree-node ..."><div class="drag-label" tabindex="0">
//   <label><span class="_categoryName">이름</span><em>(글수)</em></label>...
// - 이 트리는 커스텀 JS 위젯이라 onclick 속성이 없고 단순 .click()에도
//   반응하지 않음 — mousedown→mouseup→click을 좌표값과 함께 순서대로
//   dispatch해야 실제 편집 폼이 채워짐(실기기 UI 클릭과 동일 효과).
// - 클릭 후 같은 iframe 안의 #category_name(input) = 실제 카테고리명,
//   #theme_select_button(a) = 현재 선택된 주제분류 텍스트("주제분류
//   선택하지 않음"이면 미설정)로 값을 읽을 수 있음.
// - 카테고리명에 사용자가 직접 넣은 특수 접두 문자(예: "ㅎHㄹi ")가
//   포함될 수 있으므로 절대 임의로 잘라내지 말 것 — 그대로 사용.
ipcMain.handle('blog:getCategoryTopics', async (_, accountId) => {
  try {
    const { getDB } = require('./src/db');
    const account = getDB().prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
    if (!account?.cookies_encrypted) return { success: false, error: '계정 정보 없음' };

    const cookies = JSON.parse(decrypt(account.cookies_encrypted) || '[]');
    const naverId = account.naver_id;
    if (!naverId) return { success: false, error: 'naver_id 없음' };

    writeLog('INFO', 'CATTOPIC', '실제 카테고리 매칭 시작', `accountId=${accountId}, naverId=${naverId}`);

    // 2026-07-18 수정: 기존엔 persist:cattopic-{accountId}처럼 계정마다
    // 고정된 이름의 "디스크에 저장되는" 세션을 재사용했음. 이 경우 예전
    // 테스트 때 쌓인 오래된 쿠키가 디스크에 계속 남아있다가, 지금 새로
    // 주입하는 정상 쿠키와 뒤섞여 네이버가 로그인 안 된 것으로 판단해
    // 로그인 화면으로 돌려보내는 문제가 실사용 확인됨(5개 계정 중 4개
    // 발생, skysmoga만 우연히 찌꺼기가 없어 정상 동작). 발행 기능
    // (publishToNaver)처럼 매번 완전히 새로운, 저장되지 않는 임시 세션을
    // 쓰도록 변경 — 매번 깨끗한 상태로 시작해 이런 오염 자체가 불가능함.
    const partition = `cattopic-${accountId}-${Date.now()}`;
    const ses = electronSession.fromPartition(partition);
    for (const cookie of cookies) {
      try {
        const urlBase = cookie.domain?.startsWith('.')
          ? `https://www${cookie.domain}`
          : `https://${cookie.domain || 'naver.com'}`;
        await ses.cookies.set({
          url: urlBase, name: cookie.name, value: cookie.value,
          domain: cookie.domain, path: cookie.path || '/',
          secure: !!cookie.secure, httpOnly: !!cookie.httpOnly,
          expirationDate: cookie.expirationDate,
        });
      } catch {}
    }

    const topicWin = new BrowserWindow({
      width: 1300, height: 900, show: false,
      webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true },
    });
    topicWin.setMenuBarVisibility(false);

    const url = `https://admin.blog.naver.com/AdminMain.naver?blogId=${naverId}&Redirect=Categoryinfo`;

    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        if (!topicWin.isDestroyed()) topicWin.destroy();
        resolve(result);
      };
      const globalTimeout = setTimeout(() => {
        writeLog('WARN', 'CATTOPIC', '매칭 타임아웃');
        done({ success: false, error: '타임아웃' });
      }, 60000);
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));

      topicWin.loadURL(url).then(async () => {
        await sleep(3000); // 관리자 페이지/iframe 로딩 대기

        try {
          const resultJson = await topicWin.webContents.executeJavaScript(`
            (async function() {
              function sleep(ms) { return new Promise(function(r){ setTimeout(r, ms); }); }
              function readTopic(doc) {
                var nameInput = doc.getElementById('category_name');
                var themeBtn = doc.getElementById('theme_select_button');
                return {
                  categoryNameValue: nameInput ? (nameInput.value || '').trim() : '',
                  themeButtonText: themeBtn ? (themeBtn.textContent || '').trim() : ''
                };
              }
              function extractCategoryElements(doc) {
                var lis = Array.from(doc.querySelectorAll('li'));
                var result = [];
                lis.forEach(function(li){
                  var t = (li.textContent||'').trim();
                  var m = t.match(/^(.+?)\\((\\d+)\\)접기\\s*or\\s*펼치기$/);
                  if (m) {
                    var name = m[1].trim();
                    if (['쓰레기통','게시판'].indexOf(name) === -1) result.push({ name: name, li: li });
                  }
                });
                return result;
              }
              function simulateFullClick(el) {
                var rect = el.getBoundingClientRect();
                var x = rect.left + rect.width / 2;
                var y = rect.top + rect.height / 2;
                var win = el.ownerDocument.defaultView;
                var opts = { bubbles: true, cancelable: true, view: win, clientX: x, clientY: y, button: 0 };
                el.dispatchEvent(new MouseEvent('mousedown', opts));
                el.dispatchEvent(new MouseEvent('mouseup', opts));
                el.dispatchEvent(new MouseEvent('click', opts));
                if (typeof el.focus === 'function') { try { el.focus(); } catch(e) {} }
              }
              function pickClickTarget(li) {
                var kids = Array.from(li.querySelectorAll('a,span,em,strong'));
                var target = null;
                for (var i=0;i<kids.length;i++) {
                  var t = (kids[i].textContent||'').trim();
                  if (t && t.indexOf('접기') === -1 && t.indexOf('펼치기') === -1) { target = kids[i]; break; }
                }
                if (!target) target = li;
                var interactive = target.closest ? target.closest('[tabindex]') : null;
                return interactive || target;
              }

              // 2026-07-18 수정: 기존엔 바깥에서 3초 딱 한 번만 기다린 뒤
              // iframe 접근을 단 한 번만 확인했음. 이 창은 계정마다 매번
              // 새로운 빈 세션(persist:cattopic-{accountId}, 캐시 없음)을
              // 쓰기 때문에 무거운 관리자 페이지가 3초 안에 다 못 뜨는
              // 경우가 실사용 테스트(5개 계정 중 4개 실패)로 확인됨.
              // iframe과 그 안의 카테고리 목록이 실제로 준비될 때까지
              // 최대 8초(800ms x 10회) 반복 확인하도록 변경.
              // 2026-07-18 추가: 재시도해도 여전히 실패하는 계정이 있어,
              // 단순 로딩 지연이 아니라 애초에 다른 화면(권한 없음/로그인
              // 필요 등)으로 갔을 가능성을 확인하기 위해 실패 시 페이지
              // 제목·주소·화면 텍스트·iframe 존재 여부까지 진단 정보로 남김.
              var iframe = null, doc = null;
              for (var waitAttempt = 0; waitAttempt < 10; waitAttempt++) {
                iframe = Array.from(document.querySelectorAll('iframe')).find(function(f){ return (f.id||f.name) === 'papermain'; });
                if (iframe && iframe.contentDocument && iframe.contentDocument.querySelectorAll('li').length > 0) {
                  doc = iframe.contentDocument;
                  break;
                }
                await sleep(800);
              }
              if (!doc) {
                var allIframeInfo = Array.from(document.querySelectorAll('iframe')).map(function(f) {
                  return { id: f.id, name: f.name, src: f.src, accessible: !!f.contentDocument };
                });
                return JSON.stringify({
                  error: 'papermain iframe 접근 불가',
                  pageTitle: document.title || '',
                  pageUrl: document.URL || '',
                  bodyText: (document.body ? document.body.innerText : '').trim().slice(0, 300),
                  iframes: allIframeInfo
                });
              }

              var catEls = extractCategoryElements(doc);
              if (catEls.length === 0) return JSON.stringify({ error: '카테고리 목록을 찾지 못함' });

              var mapping = {}; // { 표준주제분류: 실제카테고리명 }
              var details = [];
              for (var i = 0; i < catEls.length; i++) {
                var entry = catEls[i];
                var clickTarget = pickClickTarget(entry.li);
                simulateFullClick(clickTarget);
                await sleep(1000);
                var topic = readTopic(doc);
                var realName = topic.categoryNameValue || entry.name;
                details.push({ realName: realName, themeButtonText: topic.themeButtonText });
                if (topic.themeButtonText && topic.themeButtonText !== '주제분류 선택하지 않음') {
                  mapping[topic.themeButtonText] = realName;
                }
              }

              return JSON.stringify({ mapping: mapping, details: details });
            })()
          `);

          const parsed = JSON.parse(resultJson);
          clearTimeout(globalTimeout);
          if (parsed.error) {
            writeLog('WARN', 'CATTOPIC', '매칭 실패', parsed.error);
            // 2026-07-18 추가: 진단 정보(페이지 제목/주소/화면 텍스트/iframe
            // 목록)가 있으면 함께 남겨, 단순 로딩 지연인지 애초에 다른
            // 화면으로 갔는지 다음 실패 시 바로 구분할 수 있게 함.
            if (parsed.pageTitle !== undefined) {
              writeLog('WARN', 'CATTOPIC', '실패 시점 페이지 정보', JSON.stringify({
                title: parsed.pageTitle, url: parsed.pageUrl, iframes: parsed.iframes
              }));
              if (parsed.bodyText) writeLog('WARN', 'CATTOPIC', '실패 시점 화면 텍스트', parsed.bodyText);
            }
            done({ success: false, error: parsed.error });
            return;
          }
          writeLog('INFO', 'CATTOPIC', '실제 카테고리 매칭 완료', JSON.stringify(parsed));
          done({ success: true, mapping: parsed.mapping, details: parsed.details });
        } catch (e) {
          writeLog('ERROR', 'CATTOPIC', '매칭 실행 오류', e.message);
          clearTimeout(globalTimeout);
          done({ success: false, error: e.message });
        }
      }).catch((e) => {
        writeLog('ERROR', 'CATTOPIC', '페이지 로드 실패', e.message);
        clearTimeout(globalTimeout);
        done({ success: false, error: e.message });
      });
    });

  } catch (e) {
    writeLog('ERROR', 'CATTOPIC', '실패', e.message);
    return { success: false, error: e.message };
  }
});

// ── IPC: keyword:analyze (네이버 검색광고 API) ───────────────
ipcMain.handle('keyword:analyze', async (event, keywords) => {
  try {
    // 2026-07-14: 키워드 검색량·수익성 조회는 프리미엄 전용 기능.
    const tierLimits = await getTierLimits();
    if (!tierLimits.keywordResearch) {
      return { success: false, error: '키워드 검색량·수익성 조회는 프리미엄 전용 기능입니다. 프리미엄으로 업그레이드하면 이용할 수 있습니다.' };
    }

    const store = getStore();
    const customerId = (store.get('settings.searchAdCustomerId', '') || '').trim();
    const apiKey     = (store.get('settings.searchAdApiKey', '') || '').trim();
    const secretKey  = (store.get('settings.searchAdSecretKey', '') || '').trim();
    if (!customerId || !apiKey || !secretKey) return { success: false, error: '네이버 검색광고 API 키 미설정' };

    const crypto = require('crypto');
    const kws = (Array.isArray(keywords) ? keywords : [keywords]).slice(0, 5).filter(Boolean);
    const results = [];

    for (const kw of kws) {
      await new Promise((resolve) => {
        const timestamp = Date.now().toString();
        const path = '/keywordstool';
        const message = `${timestamp}.GET.${path}`;
        const signature = crypto.createHmac('sha256', secretKey).update(message).digest('base64');
        const url = `https://api.searchad.naver.com${path}?hintKeywords=${encodeURIComponent(kw)}&showDetail=1`;
        const req = net.request({ method: 'GET', url });
        req.setHeader('X-Timestamp', timestamp);
        req.setHeader('X-API-KEY', apiKey);
        req.setHeader('X-Customer', customerId);
        req.setHeader('X-Signature', signature);
        let body = '';
        req.on('response', (res) => {
          res.on('data', (chunk) => { body += chunk.toString(); });
          res.on('end', () => {
            try {
              const json = JSON.parse(body);
              const items = json.keywordList || [];
              for (const item of items) {
                const pc  = item.monthlyPcQcCnt  || 0;
                const mob = item.monthlyMobileQcCnt || 0;
                results.push({
                  keyword:       item.relKeyword,
                  pcMonthly:     pc,
                  mobileMonthly: mob,
                  total:         pc + mob,
                  // 2026-08-19 수정: 네이버 검색광고 API가 실제로 돌려주는
                  // 경쟁정도 값은 영어('low' 등)가 아니라 한글 문자열
                  // ("낮음"/"중간"/"높음")이라, 폴백값도 동일한 한글로
                  // 맞춤(프론트 compLabel()의 한글 매칭과 짝을 이룸).
                  compIdx:       item.compIdx || '낮음',
                  plAvgDepth:    item.plAvgDepth || 0,
                });
              }
            } catch {}
            resolve();
          });
        });
        req.on('error', () => resolve());
        req.end();
      });
    }
    return { success: true, data: results };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── 네이버 연관 검색어(자동완성) 추천 (2026-08-20 신규) ────────
// 배경: 사용자가 네이버 검색창 자동완성 스크린샷을 보여주며 "키워드
// 분석" 전 단계의 키워드 발굴 도구로 가져올 수 있는지 문의 → 승인 후
// 구현. ac.search.naver.com은 네이버가 공식 문서로 제공하는 개발자
// API가 아니라 검색창 자체가 내부적으로 쓰는 비공식 엔드포인트라
// (기존 [[google-trends-scraping]]과 같은 성격의 리스크), 정확한 응답
// 스키마를 단정할 수 없음 — items를 재귀적으로 순회해 문자열만 뽑아내는
// 방식으로 방어적으로 파싱해서, 응답 구조가 예상과 조금 달라도 최대한
// 깨지지 않게 함. 검색량·경쟁도 같은 수치가 전혀 없는 순수 텍스트 후보
// 목록이라는 점에서 keyword:analyze 결과와 성격이 다름(프론트에서도
// 칩 형태로만 표시해 분석 결과 표와 구분).
function extractAutocompleteStrings(node, out) {
  if (!node) return;
  if (typeof node === 'string') { out.push(node); return; }
  if (Array.isArray(node)) {
    // ["문자열", ...부가정보] 형태의 리프 노드는 첫 요소만 취하고 더
    // 재귀하지 않음 — 부가정보(가중치 등 숫자)까지 섞여 들어가는 것 방지.
    if (node.length && typeof node[0] === 'string') { out.push(node[0]); return; }
    for (const child of node) extractAutocompleteStrings(child, out);
  }
}

ipcMain.handle('keyword:autocomplete', async (event, keyword) => {
  try {
    const kw = (keyword || '').trim();
    if (!kw) return { success: true, suggestions: [] };
    const url = `https://ac.search.naver.com/nx/ac?q=${encodeURIComponent(kw)}&con=0&frm=nx&ans=2&r_format=json&r_enc=UTF-8&r_unicode=0&t_koreng=1&run=2&rev=4&q_enc=UTF-8&st=100`;
    const body = await new Promise((resolve, reject) => {
      const req = net.request({ method: 'GET', url });
      req.setHeader('User-Agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36');
      let data = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { data += chunk.toString(); });
        res.on('end', () => resolve(data));
      });
      req.on('error', (e) => reject(e));
      req.end();
    });
    const json = JSON.parse(body);
    const raw = [];
    extractAutocompleteStrings(json.items, raw);
    const suggestions = [...new Set(raw)].filter(s => s && s !== kw).slice(0, 10);
    return { success: true, suggestions };
  } catch (err) {
    return { success: false, error: '연관 검색어를 불러오지 못했습니다.' };
  }
});

// ── 키워드 인텐트 분류: 롱테일/정보형/거래형/탐색형 (2026-08-19 신규) ──
// 배경: 사용자가 "키워드 분석" 결과 옆에 롱테일/정보형/거래형/탐색형
// 버킷을 보여달라 요청, 혼합 방식으로 합의: 규칙 기반 패턴 매칭을 먼저
// 적용해 무료로 빠르게 분류하고, 패턴에 걸리지 않는 키워드만 모아 AI에
// 단 1회(배치) 호출해 분류한다 — 키워드마다 개별 AI 호출을 피해 비용
// 절감(에버그린 판별과는 다른 절약 철학: 여긴 키워드 수가 많아질 수 있어
// 배치 자체가 필수적).

// 롱테일 판별 — 엄밀한 정의 대신 실용적 휴리스틱: 공백 기준 2어절
// 이상이거나, 공백 없이도 충분히 길면(6자 이상) 세부 의도가 담긴
// 롱테일로 간주. 임계값은 잠정치 — 실사용 후 조정 여지.
function isLongtailKeyword(keyword) {
  const kw = (keyword || '').trim();
  if (!kw) return false;
  const words = kw.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return true;
  return kw.length >= 6;
}

// 정보형/거래형/탐거형 규칙 기반 1차 분류 — 키워드에 패턴이 포함되어
// 있으면 해당 의도로 즉시 분류(순서대로 검사, 첫 매칭 채택). 매칭되는
// 패턴이 하나도 없으면 null → 호출부에서 AI 배치 분류로 폴백.
const INTENT_RULES = {
  transactional: ['가격', '구매', '최저가', '최저', '할인', '특가', '쿠폰', '무료배송', '주문', '예약', '신청', '판매', '직구', '대여', '렌탈', '견적', '순위'],
  informational: ['방법', '이유', '원인', '효과', '뜻', '의미', '차이', '하는법', '증상', '종류', '정리', '총정리', '가이드', '팁', 'tip', '대처법', '해결', '후기', '리뷰'],
  navigational: ['공식', '홈페이지', '로그인', '고객센터', '다운로드', '사이트', '앱'],
};
function classifyIntentByRule(keyword) {
  const kw = (keyword || '');
  for (const [intent, patterns] of Object.entries(INTENT_RULES)) {
    if (patterns.some(p => kw.includes(p))) return intent;
  }
  return null;
}

// AI 배치 분류 — 규칙에 안 걸린 키워드 전체를 한 번의 프롬프트로 묶어
// 호출(키워드마다 개별 호출 X, 비용 절감). JSON 전용 응답 요구(plain-text
// 프롬프트는 callAI에서 조용히 실패한 전례, [[unsplash-korean-to-english-fallback]]).
async function classifyIntentWithAI(keywords) {
  if (!keywords || !keywords.length) return {};
  const prompt = `다음 키워드 목록 각각의 검색 의도를 아래 세 가지 중 하나로 분류해줘.
- informational: 정보 탐색 의도(방법/원인/비교/지식 습득 등)
- transactional: 구매·신청·예약 등 행동·거래 의도
- navigational: 특정 사이트·서비스·브랜드로 바로 이동하려는 의도

키워드 목록: ${JSON.stringify(keywords)}

반드시 아래 JSON 배열 형식으로만 답변해. 다른 설명은 절대 붙이지 마:
[{"keyword":"키워드1","intent":"informational 또는 transactional 또는 navigational 중 하나"}]`;
  try {
    const raw = await callAI(prompt, 800);
    const match = String(raw).match(/\[[\s\S]*\]/);
    const parsed = JSON.parse(match ? match[0] : raw);
    const map = {};
    for (const item of (Array.isArray(parsed) ? parsed : [])) {
      if (item && item.keyword && ['informational', 'transactional', 'navigational'].includes(item.intent)) {
        map[item.keyword] = item.intent;
      }
    }
    return map;
  } catch (err) {
    return {};
  }
}

// ── IPC: keyword:classifyIntent ───────────────────────────────
// "키워드 분석" 결과의 연관 키워드 전체를 대상으로 롱테일/정보형/거래형/
// 탐색형으로 분류. 기존 키워드 검색량 조회와 같은 프리미엄 게이트 재사용
// (같은 "분석" 버튼 클릭에서 함께 트리거되는 확장 기능이므로).
ipcMain.handle('keyword:classifyIntent', async (event, keywordsInput) => {
  // 2026-08-19 수정: 사용자 요청으로 개발자 전용 기능으로 재지정 —
  // 오늘 신규 개발한 기능이라 검증 전까지는 배포판에 포함하지 않고
  // 직접 써보며 판단(불필요하면 삭제 가능성도 있음). 프론트 UI 가드
  // (isDevBuild)와 함께 2차 방어선(기존 dev 전용 IPC와 동일 패턴,
  // [[dev-tier-override-toggle-2026-07-14]] 참고).
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  try {
    const tierLimits = await getTierLimits();
    if (!tierLimits.keywordResearch) {
      return { success: false, error: '키워드 검색량·수익성 조회는 프리미엄 전용 기능입니다.' };
    }
    const keywords = [...new Set(
      (Array.isArray(keywordsInput) ? keywordsInput : [keywordsInput])
        .map(k => (k || '').trim()).filter(Boolean)
    )].slice(0, 30); // AI 프롬프트 크기 방지용 상한

    if (!keywords.length) {
      return { success: true, longtail: [], informational: [], transactional: [], navigational: [] };
    }

    const longtail = keywords.filter(isLongtailKeyword);

    const buckets = { informational: [], transactional: [], navigational: [] };
    const unmatched = [];
    for (const kw of keywords) {
      const rule = classifyIntentByRule(kw);
      if (rule) buckets[rule].push(kw);
      else unmatched.push(kw);
    }

    if (unmatched.length) {
      const aiMap = await classifyIntentWithAI(unmatched);
      for (const kw of unmatched) {
        const intent = aiMap[kw];
        if (intent && buckets[intent]) buckets[intent].push(kw);
      }
    }

    return {
      success: true,
      longtail,
      informational: buckets.informational,
      transactional: buckets.transactional,
      navigational: buckets.navigational,
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── 에버그린 키워드 판별 (2026-08-19 신규, 개발자 전용) ────────
// 배경: [[evergreen-keyword-feature-2026-08-19]] — 시즌 무관 연중 꾸준
// 검색어를 데이터랩 API의 과거 12개월 월별 상대 관심도(0~100)로 즉시
// 판별. 데이터가 부족하거나(6개월 미만) API 자체가 실패하면(키 미설정,
// 신규 플랫폼이라 응답 스펙이 문서와 다를 가능성 포함) AI 판단으로
// 폴백한다. 전체 기능이 process.env.NODE_ENV==='development' UI 가드
// 아래에서만 호출되지만, main.js 쪽도 isDev 2차 가드를 둔다(기존 dev
// 전용 IPC와 동일 패턴, [[dev-tier-override-toggle-2026-07-14]] 참고).

// 데이터랩 검색어트렌드 API 호출 — keywordGroups는 최대 5개, 각 그룹당
// 키워드 1개씩만 넣어 그룹명=키워드로 1:1 매칭되게 구성한다(응답 배열
// 순서가 요청 순서와 같다고 가정 — NAVER API HUB가 최근(2026-06-25)
// 출시된 신규 플랫폼이라 정확한 응답 필드명이 문서와 다를 위험이 있어,
// title/groupName 등 특정 필드명에 의존하지 않고 인덱스로 매칭한다).
function fetchDatalabTrend(keywordGroups, clientId, clientSecret) {
  return new Promise((resolve, reject) => {
    const end = new Date();
    const start = new Date();
    start.setMonth(start.getMonth() - 12);
    const fmt = (d) => d.toISOString().slice(0, 10);
    const payload = JSON.stringify({
      startDate: fmt(start),
      endDate: fmt(end),
      timeUnit: 'month',
      keywordGroups,
    });
    const req = net.request({
      method: 'POST',
      url: 'https://naverapihub.apigw.ntruss.com/search-trend/v1/search',
    });
    req.setHeader('X-NCP-APIGW-API-KEY-ID', clientId);
    req.setHeader('X-NCP-APIGW-API-KEY', clientSecret);
    req.setHeader('Content-Type', 'application/json');
    let body = '';
    req.on('response', (res) => {
      res.on('data', (chunk) => { body += chunk.toString(); });
      res.on('end', () => {
        if (res.statusCode === 200) {
          try { resolve(JSON.parse(body)); }
          catch (e) { reject(new Error('데이터랩 응답 파싱 실패: ' + e.message)); }
        } else {
          let msg = `HTTP ${res.statusCode}`;
          try { const j = JSON.parse(body); msg = j?.errorMessage || j?.message || msg; } catch (_) {}
          reject(new Error(msg));
        }
      });
    });
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

// 월별 ratio 배열의 변동계수(CV = 표준편차/평균)로 에버그린 여부 판정.
// 데이터가 너무 적으면(6개월 미만) 통계적으로 신뢰하기 어려워 'unknown'
// 반환 → 호출부에서 AI 판단으로 폴백. 임계값 0.35는 첫 구현 잠정값 —
// 실사용하며 오탐이 많으면 조정 예정(사용자와 협의 필요).
function classifyEvergreenSeries(dataArr) {
  const vals = (Array.isArray(dataArr) ? dataArr : [])
    .map(d => d?.ratio)
    .filter(v => typeof v === 'number' && !Number.isNaN(v));
  if (vals.length < 6) return { classification: 'unknown', cv: null, monthsCount: vals.length };
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  if (mean <= 0) return { classification: 'unknown', cv: null, monthsCount: vals.length };
  const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
  const cv = Math.sqrt(variance) / mean;
  return { classification: cv < 0.35 ? 'evergreen' : 'seasonal', cv, monthsCount: vals.length };
}

// AI 폴백 판별 — JSON 전용 응답을 요구(plain-text 프롬프트는 callAI에서
// 조용히 실패한 전례가 있음, [[unsplash-korean-to-english-fallback]]).
async function classifyEvergreenWithAI(keyword) {
  const prompt = `다음 키워드가 "에버그린 키워드"(계절이나 특정 이슈와 무관하게 1년 내내 꾸준히 검색되는 키워드)인지, "시즌 키워드"(특정 시기·계절·이슈에 검색이 몰리는 키워드)인지 판단해줘.

키워드: "${keyword}"

반드시 아래 JSON 형식으로만 답변해. 다른 설명은 절대 붙이지 마:
{"classification": "evergreen 또는 seasonal 중 하나", "reason": "판단 이유 한 문장"}`;
  try {
    const raw = await callAI(prompt, 300);
    const match = String(raw).match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : raw);
    const cls = parsed.classification === 'evergreen' ? 'evergreen' : 'seasonal';
    return { classification: cls, reason: parsed.reason || '' };
  } catch (err) {
    return { classification: 'unknown', reason: 'AI 판별 실패: ' + err.message };
  }
}

function upsertEvergreenResult(db, keyword, { classification, method, cv = null, monthsCount = 0, reason = '' }) {
  db.prepare(`
    INSERT INTO keyword_evergreen_result (keyword, classification, method, cv, months_count, reason, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'))
    ON CONFLICT(keyword) DO UPDATE SET
      classification = excluded.classification,
      method         = excluded.method,
      cv             = excluded.cv,
      months_count   = excluded.months_count,
      reason         = excluded.reason,
      updated_at     = excluded.updated_at
  `).run(keyword, classification, method, cv, monthsCount, reason);
}

// ── IPC: evergreen:analyze — 키워드(최대 5개) 판별 실행 ────────
ipcMain.handle('evergreen:analyze', async (event, keywordsInput) => {
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  const keywords = (Array.isArray(keywordsInput) ? keywordsInput : [keywordsInput])
    .map(k => (k || '').trim()).filter(Boolean).slice(0, 5);
  if (!keywords.length) return { success: false, error: '키워드 없음' };

  try {
    const store = getStore();
    const clientId     = (store.get('settings.datalabClientId', '') || '').trim();
    const clientSecret = (store.get('settings.datalabClientSecret', '') || '').trim();
    const { getDB } = require('./src/db');
    const db = getDB();

    let datalabResults = null;
    let datalabError = null;
    if (clientId && clientSecret) {
      try {
        const keywordGroups = keywords.map(k => ({ groupName: k, keywords: [k] }));
        const json = await fetchDatalabTrend(keywordGroups, clientId, clientSecret);
        datalabResults = Array.isArray(json?.results) ? json.results : [];
      } catch (err) {
        datalabError = err.message;
      }
    } else {
      datalabError = '데이터랩 API 키 미설정';
    }

    const results = [];
    for (let i = 0; i < keywords.length; i++) {
      const kw = keywords[i];
      const entry = datalabResults ? datalabResults[i] : null;

      if (entry && Array.isArray(entry.data) && entry.data.length) {
        const upsertHistory = db.prepare(`
          INSERT INTO keyword_evergreen_history (keyword, month, ratio) VALUES (?, ?, ?)
          ON CONFLICT(keyword, month) DO UPDATE SET ratio = excluded.ratio, fetched_at = datetime('now','localtime')
        `);
        const tx = db.transaction((rows) => {
          for (const r of rows) {
            const month = (r.period || '').slice(0, 7);
            if (month) upsertHistory.run(kw, month, r.ratio || 0);
          }
        });
        tx(entry.data);

        const { classification, cv, monthsCount } = classifyEvergreenSeries(entry.data);
        if (classification === 'unknown') {
          const ai = await classifyEvergreenWithAI(kw);
          upsertEvergreenResult(db, kw, { classification: ai.classification, method: 'ai', monthsCount, reason: ai.reason });
          results.push({ keyword: kw, classification: ai.classification, method: 'ai', reason: ai.reason, monthsCount });
        } else {
          upsertEvergreenResult(db, kw, { classification, method: 'datalab', cv, monthsCount });
          results.push({ keyword: kw, classification, method: 'datalab', cv, monthsCount });
        }
      } else {
        // 데이터랩 조회 실패/데이터 없음 → AI 판단으로 폴백
        const ai = await classifyEvergreenWithAI(kw);
        upsertEvergreenResult(db, kw, { classification: ai.classification, method: 'ai', monthsCount: 0, reason: ai.reason });
        results.push({ keyword: kw, classification: ai.classification, method: 'ai', reason: ai.reason, datalabError });
      }
    }

    return { success: true, results };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: evergreen:getCached — 저장된 판정 결과만 조회(API 호출 없음) ──
ipcMain.handle('evergreen:getCached', (event, keywordsInput) => {
  if (!isDev) return { success: false, error: '개발 모드 전용 기능입니다.' };
  const keywords = (Array.isArray(keywordsInput) ? keywordsInput : [keywordsInput])
    .map(k => (k || '').trim()).filter(Boolean);
  if (!keywords.length) return { success: true, results: {} };
  try {
    const { getDB } = require('./src/db');
    const placeholders = keywords.map(() => '?').join(',');
    const rows = getDB().prepare(
      `SELECT * FROM keyword_evergreen_result WHERE keyword IN (${placeholders})`
    ).all(...keywords);
    const results = {};
    for (const r of rows) results[r.keyword] = r;
    return { success: true, results };
  } catch (err) {
    return { success: false, error: err.message, results: {} };
  }
});

// ── IPC: research:getKeywords ─────────────────────────────────
ipcMain.handle('research:getKeywords', () => {
  try {
    const { getDB } = require('./src/db');
    const data = getDB().prepare('SELECT * FROM research_keywords ORDER BY created_at DESC').all();
    return { success: true, data };
  } catch (err) { return { success: false, data: [], error: err.message }; }
});

// ── IPC: research:getCategories (2026-07-05 신규) ─────────────
// 등록된 키워드에서 쓰인 카테고리 목록만 중복 없이 반환 — 자동화 루프에서
// 계정별 카테고리 배정 시 드롭다운으로 보여주기 위함(오타로 인한 불일치 방지).
ipcMain.handle('research:getCategories', () => {
  try {
    const { getDB } = require('./src/db');
    const rows = getDB().prepare(
      "SELECT DISTINCT category FROM research_keywords WHERE TRIM(category) != '' ORDER BY category"
    ).all();
    return { success: true, categories: rows.map(r => r.category) };
  } catch (err) { return { success: false, categories: [], error: err.message }; }
});

// ── IPC: research:addKeyword ──────────────────────────────────
ipcMain.handle('research:addKeyword', (event, { keyword, category = '', intervalHours = 24, dateFrom = null, dateTo = null }) => {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const exists = db.prepare('SELECT id FROM research_keywords WHERE keyword = ?').get(keyword);
    if (exists) return { success: false, error: '이미 등록된 키워드입니다.' };
    const r = db.prepare(
      'INSERT INTO research_keywords (keyword, category, interval_hours, date_from, date_to) VALUES (?, ?, ?, ?, ?)'
    ).run(keyword, category, intervalHours, dateFrom, dateTo);
    return { success: true, id: r.lastInsertRowid };
  } catch (err) { return { success: false, error: err.message }; }
});

// ── IPC: research:deleteKeyword ───────────────────────────────
ipcMain.handle('research:deleteKeyword', (event, id) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('DELETE FROM research_keywords WHERE id = ?').run(id);
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

// ── IPC: research:deleteAllKeywords ──────────────────────────
ipcMain.handle('research:deleteAllKeywords', () => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('DELETE FROM research_keywords').run();
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

// ── IPC: research:toggleActive ────────────────────────────────
ipcMain.handle('research:toggleActive', (event, id, val) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('UPDATE research_keywords SET active = ? WHERE id = ?').run(val ? 1 : 0, id);
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

// ── IPC: research:collect ─────────────────────────────────────
// ── 등록 키워드 1건 수집 (2026-07-05: 자동화 루프의 "트렌드 자동 보충"에서도
//    재사용할 수 있도록 ipcMain.handle 본체를 일반 함수로 분리) ──────────
async function collectKeywordItems(id) {
  try {
    const { getDB } = require('./src/db');
    const db = getDB();
    const kw = db.prepare('SELECT * FROM research_keywords WHERE id = ?').get(id);
    if (!kw) return { success: false, error: '키워드 없음' };

    const store = getStore();
    const clientId     = (store.get('settings.naverApiId', '') || '').trim();
    const clientSecret = (store.get('settings.naverApiSecret', '') || '').trim();

    if (!clientId || !clientSecret) return { success: false, error: '네이버 Open API 키 미설정 (환경설정 확인)' };

    // 날짜 필터 파라미터 구성
    let url = `https://openapi.naver.com/v1/search/blog.json?query=${encodeURIComponent(kw.keyword)}&display=10&sort=date`;
    if (kw.date_from) url += `&start=1`; // 날짜 필터는 파라미터 미지원 → 수집 후 필터링

    const items = await new Promise((resolve, reject) => {
      const req = net.request({ method: 'GET', url });
      req.setHeader('X-Naver-Client-Id', clientId);
      req.setHeader('X-Naver-Client-Secret', clientSecret);
      let body = '';
      req.on('response', (res) => {
        res.on('data', (chunk) => { body += chunk.toString(); });
        res.on('end', () => {
          try {
            const json = JSON.parse(body);
            resolve(json.items || []);
          } catch { reject(new Error('응답 파싱 실패')); }
        });
      });
      req.on('error', reject);
      req.end();
    });

    let added = 0;
    for (const item of items) {
      const title   = (item.title || '').replace(/<[^>]*>/g, '').trim();
      const summary = (item.description || '').replace(/<[^>]*>/g, '').trim();
      const url     = item.link || '';
      const exists  = db.prepare('SELECT id FROM research_items WHERE url = ?').get(url);
      if (!exists && title) {
        db.prepare(
          'INSERT INTO research_items (keyword_id, keyword_text, title, summary, url, source) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(id, kw.keyword, title, summary, url, 'naver');
        added++;
      }
    }

    // (2026-07-05 수정) datetime("now","localtime")처럼 큰따옴표를 쓰면 SQLite가
    // "now"를 문자열이 아니라 컬럼명으로 해석하려다 "no such column: now" 예외를
    // 던짐 — 이미 위에서 글감 INSERT는 끝난 뒤라 이 UPDATE만 실패하는데, 그 예외가
    // 아래 catch로 빠지면서 함수 전체가 success:false를 반환해버림. 그 결과
    // last_collected_at은 영영 갱신 안 되고("미수집" 고정), 즉시수집/전체수집에서도
    // 실제로는 저장된 글감이 있는데 실패로 처리돼 신규 개수가 0으로 집계됐음.
    // 작은따옴표로 바꿔 정상적인 SQLite 문자열 리터럴로 수정.
    db.prepare("UPDATE research_keywords SET last_collected_at = datetime('now','localtime') WHERE id = ?").run(id);
    return { success: true, count: added };
  } catch (err) { return { success: false, error: err.message }; }
}

ipcMain.handle('research:collect', async (event, id) => collectKeywordItems(id));

// ── IPC: research:getItems ────────────────────────────────────
ipcMain.handle('research:getItems', (event, kwId) => {
  try {
    const { getDB } = require('./src/db');
    const stmt = kwId
      ? getDB().prepare('SELECT * FROM research_items WHERE keyword_id = ? ORDER BY collected_at DESC')
      : getDB().prepare('SELECT * FROM research_items ORDER BY collected_at DESC');
    const data = kwId ? stmt.all(kwId) : stmt.all();
    return { success: true, data };
  } catch (err) { return { success: false, data: [], error: err.message }; }
});

// ── IPC: research:deleteItem ──────────────────────────────────
ipcMain.handle('research:deleteItem', (event, id) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('DELETE FROM research_items WHERE id = ?').run(id);
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

// ── IPC: research:toggleUsed ──────────────────────────────────
ipcMain.handle('research:toggleUsed', (event, id, val) => {
  try {
    const { getDB } = require('./src/db');
    getDB().prepare('UPDATE research_items SET used = ? WHERE id = ?').run(val ? 1 : 0, id);
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

// ── 실시간 트렌드 키워드(Google Trends) 캐시 (2026-08-19 신규) ──────
// 배경: "인기 트렌드"(크리에이터 어드바이저)는 캐시가 있었는데 이쪽은
// 아예 없어서, 다른 화면 갔다가 "글감 수집"으로 돌아올 때마다(Research.jsx
// 재마운트) 매번 처음부터 다시 스크래핑하고 있었음(사용자 지적). 다만
// 이름 그대로 "실시간" 트렌드라 인기 트렌드처럼 하루 종일 캐시하면
// 오래된 순위를 계속 보여줄 위험이 있어, 사용자와 협의해 유효시간 1시간
// 짜리 캐시로 결정(사용자 확인: 체감상 순위가 그렇게 자주 안 바뀌더라,
// 오히려 1시간 단위로 재조회되면 변동을 체감할 수 있을 것 같다는 의견).
// "🔄 새로고침" 버튼(research:getTrends)은 이 캐시와 무관하게 항상
// 실시간으로 재조회 — [[trends-cache-disk-persist-2026-08-19]]와 동일한
// 설계 원칙, TTL(하루→1시간)만 다름.
let googleTrendsCache = null; // { success, data, fetchedAt }
const GOOGLE_TRENDS_TTL_MS = 60 * 60 * 1000; // 1시간

function loadPersistedGoogleTrendsCache() {
  try {
    const cached = getStore().get('googleTrendsCache', null);
    if (cached && (Date.now() - cached.fetchedAt) < GOOGLE_TRENDS_TTL_MS) return cached;
  } catch {}
  return null;
}

function persistGoogleTrendsCache(data) {
  const withMeta = { success: true, data, fetchedAt: Date.now() };
  googleTrendsCache = withMeta;
  try { getStore().set('googleTrendsCache', withMeta); } catch {}
}

// 캐시만 조회(유효시간 1시간 이내일 때만) — 없거나 만료됐으면 success:false로
// 응답, 프런트에서 실시간 조회(research:getTrends)로 자연스럽게 폴백.
ipcMain.handle('research:getTrendsCached', () => {
  if (googleTrendsCache && (Date.now() - googleTrendsCache.fetchedAt) < GOOGLE_TRENDS_TTL_MS) {
    return { ...googleTrendsCache, cached: true };
  }
  const persisted = loadPersistedGoogleTrendsCache();
  if (persisted) {
    googleTrendsCache = persisted; // 이번 세션 메모리에도 올려 다음 조회부터 더 빠르게
    return { ...persisted, cached: true };
  }
  return { success: false, cached: false, error: '아직 유효한 캐시가 없습니다.' };
});

// ── IPC: research:getTrends (Google Trends 실시간 스크래핑) ──
ipcMain.handle('research:getTrends', async () => {
  // 2026-07-04: 검색량 기준 재정렬(sortByTraffic) 제거 — 사용자가 웹에서 구글
  // 트렌드 실시간 인기를 직접 봤을 때의 순위와 일치시키려는 의도로 이 스크래핑
  // 방식을 만들었으므로, 스크래핑/RSS가 반환한 순서를 그대로 유지한다.
  // (검색량이 항상 비어있던 이전 버그 때문에 이 정렬이 사실상 무의미해 우연히
  //  구글 순서가 유지되고 있었으나, 검색량 추출을 고치면서 실제로 재정렬이
  //  발동해 순위가 어긋나는 것을 방지하기 위해 명시적으로 제거함)

  // BrowserWindow로 실제 페이지 렌더링 후 스크래핑
  const scrapeViaWindow = () => new Promise((resolve) => {
    let win = null;
    const cleanup = (result) => {
      try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
      win = null;
      resolve(result);
    };
    const timer = setTimeout(() => cleanup([]), 25000);

    try {
      win = new BrowserWindow({
        show: false,
        width: 1280,
        height: 900,
        webPreferences: {
          javascript: true,
          nodeIntegration: false,
          contextIsolation: true,
          webSecurity: true,
        },
      });

      win.loadURL('https://trends.google.com/trending?geo=KR&sort=2&hours=24&hl=ko', {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      });

      win.webContents.on('did-finish-load', () => {
        // SPA 렌더링 대기 (4초)
        setTimeout(async () => {
          try {
            const data = await win.webContents.executeJavaScript(`
              (function() {
                const results = [];
                // 전략 1: 실제 트렌드 행 — 키워드(.mZ3RIc)와 검색량(.lqv0Cb)을 직접 선택
                // (2026-07-04: 구글이 표 셀 구조를 합쳐서 기존 정규식 기반 검색량 추출이
                //  깨진 것을 실제 페이지 DOM 조사로 확인 후 정확한 클래스 선택자로 교체.
                //  DOM 순서를 그대로 유지해 구글 실시간 인기 페이지와 순위가 일치하도록 함
                //  — 이 결과는 이후 별도로 재정렬하지 않음)
                const rows = document.querySelectorAll('table tbody tr');
                for (const row of rows) {
                  if (row.querySelectorAll('td').length < 2) continue;
                  const kw = row.querySelector('.mZ3RIc')?.textContent?.trim() || '';
                  const traffic = row.querySelector('.lqv0Cb')?.textContent?.trim() || '';
                  if (kw && kw.length > 1 && kw.length < 60) {
                    results.push({ keyword: kw, traffic: traffic.replace(/\\s+/g, ''), news: '' });
                  }
                }
                if (results.length >= 5) return results.slice(0, 25);

                // 전략 2: 데이터 속성 기반 (위 선택자가 다시 바뀔 경우를 대비한 백업)
                const items = document.querySelectorAll('[data-row-id], [jsname="oKdM2c"] tr');
                for (const item of items) {
                  const kw = item.querySelector('.mZ3RIc, [jsname="FKz6V"], [class*="title"]')?.textContent?.trim();
                  const traffic = item.querySelector('.lqv0Cb, [class*="traffic"], [class*="volume"], [jsname="Etxnzd"]')?.textContent?.trim();
                  if (kw && kw.length > 1) results.push({ keyword: kw, traffic: (traffic || '').replace(/\\s+/g, ''), news: '' });
                }
                return results.slice(0, 25);
              })()
            `);
            clearTimeout(timer);
            cleanup(Array.isArray(data) ? data.filter(d => d.keyword) : []);
          } catch { clearTimeout(timer); cleanup([]); }
        }, 4000);
      });

      win.webContents.on('did-fail-load', () => { clearTimeout(timer); cleanup([]); });
    } catch { clearTimeout(timer); cleanup([]); }
  });

  // 1차: BrowserWindow 스크래핑
  try {
    const items = await scrapeViaWindow();
    if (items.length >= 5) {
      persistGoogleTrendsCache(items); // 2026-08-19 신규: 1시간 캐시에 반영
      return { success: true, data: items };
    }
  } catch {}

  // 2차 fallback: RSS
  try {
    const rssBody = await new Promise((resolve, reject) => {
      const req = net.request({ method: 'GET', url: 'https://trends.google.com/trending/rss?geo=KR' });
      req.setHeader('User-Agent', 'Mozilla/5.0');
      let body = '';
      req.on('response', (res) => { res.on('data', c => { body += c; }); res.on('end', () => resolve(body)); });
      req.on('error', reject);
      req.end();
    });
    const items = [];
    const blocks = rssBody.match(/<item>([\s\S]*?)<\/item>/g) || [];
    for (const block of blocks.slice(0, 20)) {
      const kw      = (block.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/) || block.match(/<title>(.*?)<\/title>/) || [])[1] || '';
      const traffic = (block.match(/<ht:approx_traffic>(.*?)<\/ht:approx_traffic>/) || [])[1] || '';
      const news    = (block.match(/<ht:news_item_title><!\[CDATA\[(.*?)\]\]>/) || block.match(/<ht:news_item_title>(.*?)<\/ht:news_item_title>/) || [])[1] || '';
      if (kw) items.push({ keyword: kw.trim(), traffic: traffic.trim(), news: news.trim() });
    }
    if (items.length) {
      persistGoogleTrendsCache(items); // 2026-08-19 신규: 1시간 캐시에 반영
      return { success: true, data: items };
    }
  } catch {}

  return { success: false, error: '트렌드 데이터를 가져올 수 없습니다.' };
});



