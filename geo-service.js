/* Daily Kharcha — geo-service.js
 * Single wrapper around the browser Geolocation API used by Clock In/Out.
 * Requests a position only when a punch happens (no watchPosition/background
 * tracking). Exposes state (idle/requesting/granted/denied/timeout/unavailable/
 * unsupported/error/low_accuracy) and last known position for reuse by UI/map.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.DKGeoService = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';
  const state = { status: 'idle', message: '', position: null };
  const listeners = new Set();
  let lastPosition = null;

  function emit(patch) {
    Object.assign(state, patch);
    if (patch.position !== undefined) lastPosition = patch.position;
    listeners.forEach((fn) => { try { fn(Object.assign({}, state)); } catch (e) {} });
  }
  function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  function getState() { return Object.assign({}, state); }
  function getLastPosition() { return lastPosition; }

  function isSecureContext(env) {
    const e = env || root.location || {};
    const proto = e.protocol || '';
    const host = e.hostname || '';
    return proto === 'https:' || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  }

  function errorMessage(code, extra) {
    switch (code) {
      case 'PERMISSION_DENIED':
        return 'Location permission denied. Allow location access in your browser settings and retry.';
      case 'POSITION_UNAVAILABLE':
        return 'GPS unavailable. Check that location services are turned on and retry.';
      case 'TIMEOUT':
        return 'Location request timed out. Move to an open area and retry.';
      case 'UNSUPPORTED':
        return 'This browser does not support location. Clock In/Out is unavailable here.';
      case 'INSECURE_CONTEXT':
        return 'Location requires HTTPS (or localhost). Open the app over a secure connection.';
      case 'LOW_ACCURACY':
        return 'GPS accuracy is too low' + (extra && extra.accuracy != null ? ' (±' + Math.round(extra.accuracy) + ' m)' : '') + '. Move to an open area and retry.';
      default:
        return (extra && extra.message) || 'Could not get your location. Please retry.';
    }
  }

  /**
   * Request the current position once.
   * Options: { maxAccuracyM, timeoutMs, maximumAgeMs, geo, env, navigatorRef }
   * Resolves { lat, lng, accuracy, timestamp }; rejects Error with .code.
   */
  function getCurrentPosition(options) {
    const opts = options || {};
    const nav = opts.navigatorRef || root.navigator;
    if (!isSecureContext(opts.env)) {
      const err = new Error(errorMessage('INSECURE_CONTEXT'));
      err.code = 'INSECURE_CONTEXT'; emit({ status: 'error', message: err.message, position: null });
      return Promise.reject(err);
    }
    if (!nav || !nav.geolocation || typeof nav.geolocation.getCurrentPosition !== 'function') {
      const err = new Error(errorMessage('UNSUPPORTED'));
      err.code = 'UNSUPPORTED'; emit({ status: 'unsupported', message: err.message, position: null });
      return Promise.reject(err);
    }
    emit({ status: 'requesting', message: 'Getting your location…' });
    return new Promise((resolve, reject) => {
      nav.geolocation.getCurrentPosition(
        (pos) => {
          const c = pos.coords || {};
          const reading = { lat: Number(c.latitude), lng: Number(c.longitude), accuracy: Number(c.accuracy), timestamp: pos.timestamp || Date.now() };
          if (!isFinite(reading.lat) || !isFinite(reading.lng)) {
            const err = new Error(errorMessage('POSITION_UNAVAILABLE'));
            err.code = 'POSITION_UNAVAILABLE'; emit({ status: 'error', message: err.message, position: null });
            return reject(err);
          }
          if (opts.maxAccuracyM != null && isFinite(reading.accuracy) && reading.accuracy > opts.maxAccuracyM) {
            const err = new Error(errorMessage('LOW_ACCURACY', { accuracy: reading.accuracy }));
            err.code = 'LOW_ACCURACY'; err.accuracy = reading.accuracy;
            emit({ status: 'low_accuracy', message: err.message, position: reading });
            return reject(err);
          }
          emit({ status: 'granted', message: 'Location found (±' + Math.round(reading.accuracy) + ' m)', position: reading });
          resolve(reading);
        },
        (e) => {
          const num = e && e.code;
          const code = num === 1 ? 'PERMISSION_DENIED' : num === 2 ? 'POSITION_UNAVAILABLE' : num === 3 ? 'TIMEOUT' : 'ERROR';
          const status = code === 'PERMISSION_DENIED' ? 'denied' : code === 'TIMEOUT' ? 'timeout' : code === 'POSITION_UNAVAILABLE' ? 'unavailable' : 'error';
          const err = new Error(errorMessage(code, { message: e && e.message }));
          err.code = code; err.original = e;
          emit({ status, message: err.message, position: null });
          reject(err);
        },
        { enableHighAccuracy: true, timeout: opts.timeoutMs || 12000, maximumAge: opts.maximumAgeMs != null ? opts.maximumAgeMs : 0 }
      );
    });
  }


  /**
   * Best-accuracy reading for Clock In/Out: uses watchPosition with
   * enableHighAccuracy + maximumAge 0 for up to 20 s, keeps the most accurate
   * reading and stops early once accuracy <= stopAccuracyM (office limit).
   * Never rejects solely for accuracy; the server applies per-office limits.
   */
  function getBestPosition(options) {
    const opts = options || {};
    const nav = opts.navigatorRef || root.navigator;
    if (!isSecureContext(opts.env)) {
      const err = new Error(errorMessage('INSECURE_CONTEXT'));
      err.code = 'INSECURE_CONTEXT'; emit({ status: 'error', message: err.message }); return Promise.reject(err);
    }
    if (!nav || !nav.geolocation) {
      const err = new Error(errorMessage('UNSUPPORTED'));
      err.code = 'UNSUPPORTED'; emit({ status: 'unsupported', message: err.message }); return Promise.reject(err);
    }
    if (typeof nav.geolocation.watchPosition !== 'function') {
      return getCurrentPosition(Object.assign({}, opts, { maxAccuracyM: opts.hardMaxAccuracyM != null ? opts.hardMaxAccuracyM : undefined }));
    }
    const stopAt = Number(opts.stopAccuracyM || opts.maxAccuracyM || 150);
    const maxWaitMs = Number(opts.maxWaitMs || 20000);
    emit({ status: 'requesting', message: 'Getting your location…' });
    return new Promise((resolve, reject) => {
      let best = null, done = false, watchId = null, timer = null, lastErr = null;
      function cleanup() {
        if (timer) clearTimeout(timer);
        if (watchId != null) { try { nav.geolocation.clearWatch(watchId); } catch (e) {} }
      }
      function finish(err) {
        if (done) return; done = true; cleanup();
        if (err) {
          emit({ status: err.status || 'error', message: err.message, position: best || undefined });
          reject(err);
        } else {
          emit({ status: 'granted', message: 'Location found (±' + Math.round(best.accuracy) + ' m)', position: best });
          resolve(best);
        }
      }
      function onPos(pos) {
        if (done) return;
        const c = (pos && pos.coords) || {};
        const reading = { lat: Number(c.latitude), lng: Number(c.longitude), accuracy: Number(c.accuracy), timestamp: (pos && pos.timestamp) || Date.now() };
        if (!isFinite(reading.lat) || !isFinite(reading.lng)) return;
        if (!best || (isFinite(reading.accuracy) && reading.accuracy < best.accuracy)) {
          best = reading;
          emit({ status: 'requesting', message: 'Getting your location… (best ±' + Math.round(reading.accuracy) + ' m)', position: reading });
        }
        // Good enough: stop watching early once within the office accuracy limit.
        if (isFinite(reading.accuracy) && reading.accuracy <= stopAt) finish(null);
      }
      function onErr(e) {
        const num = e && e.code;
        const code = num === 1 ? 'PERMISSION_DENIED' : num === 2 ? 'POSITION_UNAVAILABLE' : num === 3 ? 'TIMEOUT' : 'ERROR';
        const status = code === 'PERMISSION_DENIED' ? 'denied' : code === 'TIMEOUT' ? 'timeout' : code === 'POSITION_UNAVAILABLE' ? 'unavailable' : 'error';
        const err = new Error(errorMessage(code, { message: e && e.message }));
        err.code = code; err.status = status; err.original = e;
        lastErr = err;
        if (code === 'PERMISSION_DENIED') { finish(err); return; }
        if (best) { finish(null); return; } // keep waiting until timer if no reading yet
      }
      timer = setTimeout(() => {
        if (best) { finish(null); return; }
        const err = lastErr || (function () { const x = new Error(errorMessage('TIMEOUT')); x.code = 'TIMEOUT'; x.status = 'timeout'; return x; })();
        finish(err);
      }, maxWaitMs);
      try {
        watchId = nav.geolocation.watchPosition(onPos, onErr, { enableHighAccuracy: true, maximumAge: 0, timeout: opts.timeoutMs || 15000 });
      } catch (e) {
        const err = new Error(errorMessage('UNSUPPORTED', { message: e && e.message }));
        err.code = 'UNSUPPORTED'; err.status = 'unsupported'; finish(err);
      }
    });
  }

  /** Locate for a punch: best reading via watchPosition (up to 20 s). */
  async function locateForPunch(maxAccuracyM, options) {
    const opts = Object.assign({}, options, { stopAccuracyM: maxAccuracyM != null ? maxAccuracyM : 150 });
    const p = await getBestPosition(opts);
    return { p_lat: p.lat, p_lng: p.lng, p_accuracy_m: p.accuracy };
  }

  function reset() { emit({ status: 'idle', message: '', position: null }); }

  return { getCurrentPosition, getBestPosition, locateForPunch, subscribe, getState, getLastPosition, reset, errorMessage, isSecureContext, _state: state };
});
