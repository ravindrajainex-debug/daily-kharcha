// Unit tests for geo-service.js error handling and low-accuracy rejection.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const geo = require('../geo-service.js');
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.log('FAIL ' + m); } else console.log('OK   ' + m); };
const env = { protocol: 'https:', hostname: 'app.dailykharcha.in' };
const fakeNav = (impl) => ({ geolocation: { getCurrentPosition: impl } });

let pos = await geo.getCurrentPosition({ env, navigatorRef: fakeNav((okFn) => okFn({ coords: { latitude: 12.97, longitude: 77.59, accuracy: 20 }, timestamp: 1 })) });
ok(pos.lat === 12.97 && pos.accuracy === 20 && geo.getState().status === 'granted', 'granted position returned + state granted');
ok(geo.getLastPosition().lat === 12.97, 'last known position stored');

try {
  await geo.getCurrentPosition({ env, navigatorRef: fakeNav((_, err) => err({ code: 1 })) });
  ok(false, 'permission denied should reject');
} catch (e) { ok(e.code === 'PERMISSION_DENIED' && /permission/i.test(e.message) && geo.getState().status === 'denied', 'permission denied state + message'); }

try {
  await geo.getCurrentPosition({ env, navigatorRef: fakeNav((_, err) => err({ code: 2 })) });
} catch (e) { ok(e.code === 'POSITION_UNAVAILABLE' && /GPS unavailable/.test(e.message), 'GPS unavailable state + message'); }

try {
  await geo.getCurrentPosition({ env, navigatorRef: fakeNav((_, err) => err({ code: 3 })) });
} catch (e) { ok(e.code === 'TIMEOUT' && /timed out/.test(e.message), 'timeout state + message'); }

try {
  await geo.getCurrentPosition({ env, navigatorRef: { geolocation: undefined } });
} catch (e) { ok(e.code === 'UNSUPPORTED' && geo.getState().status === 'unsupported', 'unsupported browser state + message'); }

try {
  await geo.getCurrentPosition({ env: { protocol: 'http:', hostname: 'example.com' }, navigatorRef: fakeNav(() => {}) });
} catch (e) { ok(e.code === 'INSECURE_CONTEXT' && /HTTPS/.test(e.message), 'HTTP non-localhost rejected with HTTPS note'); }

try {
  await geo.getCurrentPosition({ env, maxAccuracyM: 100, navigatorRef: fakeNav((okFn) => okFn({ coords: { latitude: 12.97, longitude: 77.59, accuracy: 160 } })) });
} catch (e) { ok(e.code === 'LOW_ACCURACY' && /accuracy is too low/i.test(e.message) && geo.getState().status === 'low_accuracy', 'low accuracy (> limit) rejected with retry message'); }

const payload = await geo.locateForPunch(100, { env, navigatorRef: fakeNav((okFn) => okFn({ coords: { latitude: 1, longitude: 2, accuracy: 10 } })) });
ok(payload.p_lat === 1 && payload.p_lng === 2 && payload.p_accuracy_m === 10, 'locateForPunch shapes RPC payload');

console.log(fails === 0 ? 'ALL CHECKS PASSED' : fails + ' CHECK(S) FAILED');
process.exit(fails === 0 ? 0 : 1);
