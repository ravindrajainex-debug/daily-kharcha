/* Daily Kharcha — geo-utils.js
 * Reusable geospatial helpers backed by Turf.js (vendored @turf/turf 7.1.0).
 * Coordinates are passed as (lat, lng) in WGS84 degrees; GeoJSON uses [lng, lat].
 * Spatial calculations here are for the UI/preview; the server re-validates
 * clock-in/out distances with its own Haversine SQL function.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.DKGeoUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';
  function T() { return root.turf || {}; }
  function toLngLat(p) {
    if (Array.isArray(p)) return [Number(p[0]), Number(p[1])];
    if (p.lng != null) return [Number(p.lng), Number(p.lat)];
    if (p.longitude != null) return [Number(p.longitude), Number(p.latitude)];
    return [Number(p.lng), Number(p.lat)];
  }
  function toLatLng(p) {
    if (Array.isArray(p)) return { lat: Number(p[1]), lng: Number(p[0]) };
    return {
      lat: Number(p.lat != null ? p.lat : p.latitude),
      lng: Number(p.lng != null ? p.lng : p.longitude)
    };
  }
  function featurePoint(p) {
    const t = T(), ll = toLngLat(p);
    return t.point ? t.point(ll) : { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: ll } };
  }
  function featureCollectionOfPoints(points) {
    return { type: 'FeatureCollection', features: (points || []).map(featurePoint) };
  }
  // Fallback spherical distance (same 6371 km earth radius as Turf) if turf is unavailable.
  function haversineMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  /** Distance between two points in metres using turf.distance(..., {units:'meters'}). */
  function distanceMeters(from, to) {
    const a = toLatLng(from), b = toLatLng(to), t = T();
    if (typeof t.distance === 'function') return Number(t.distance(featurePoint(a), featurePoint(b), { units: 'meters' }));
    return haversineMeters(a.lat, a.lng, b.lat, b.lng);
  }

  /** Initial bearing in degrees from `from` to `to` using turf.bearing. */
  function bearingDegrees(from, to) {
    const a = toLatLng(from), b = toLatLng(to), t = T();
    if (typeof t.bearing === 'function') return Number(t.bearing(featurePoint(a), featurePoint(b)));
    const y = Math.sin(((b.lng - a.lng) * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180);
    const x = Math.cos((a.lat * Math.PI) / 180) * Math.sin((b.lat * Math.PI) / 180)
      - Math.sin((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.cos(((b.lng - a.lng) * Math.PI) / 180);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  /**
   * Point-in-polygon geofence test using turf.booleanPointInPolygon.
   * `polygon` may be a GeoJSON Polygon/MultiPolygon feature, geometry, or an
   * array ring of [lng, lat]; a lat/lng object is converted to a Turf point.
   */
  function pointInPolygon(point, polygon) {
    const t = T(), pt = point.geometry ? point : featurePoint(point);
    let poly = polygon;
    if (Array.isArray(polygon)) {
      poly = { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [polygon] } };
    } else if (polygon && polygon.coordinates && !polygon.geometry) {
      poly = { type: 'Feature', properties: {}, geometry: polygon };
    }
    return !!t.booleanPointInPolygon(pt, poly);
  }

  /**
   * Nearest feature from a list of points using turf.nearestPoint.
   * Each point can be {lat,lng,name,...} or [lng,lat] or a GeoJSON Feature.
   * Returns { point (original or wrapped), properties, lat, lng, distanceMeters }.
   */
  function nearestPoint(target, points) {
    if (!points || !points.length) return null;
    const t = T();
    const fc = {
      type: 'FeatureCollection',
      features: points.map((p, i) => {
        if (p && p.type === 'Feature') {
          const f = JSON.parse(JSON.stringify(p));
          f.properties = Object.assign({ _index: i }, f.properties || {});
          return f;
        }
        const f = featurePoint(p);
        f.properties = Object.assign({ _index: i }, (p && p.properties) || {});
        return f;
      })
    };
    const tgt = featurePoint(toLatLng(target));
    let best = t.nearestPoint ? t.nearestPoint(tgt, fc) : null;
    if (!best) {
      // Fallback: scan with distanceMeters
      let bi = 0, bd = Infinity;
      fc.features.forEach((f, idx) => { const d = distanceMeters(toLatLng(target), f.geometry.coordinates); if (d < bd) { bd = d; bi = idx; } });
      return { point: points[bi], properties: fc.features[bi].properties, lat: fc.features[bi].geometry.coordinates[1], lng: fc.features[bi].geometry.coordinates[0], distanceMeters: bd };
    }
    const idx = best.properties && best.properties._index != null ? best.properties._index : 0;
    const coords = best.geometry.coordinates;
    return {
      point: points[idx],
      properties: best.properties || {},
      lat: coords[1],
      lng: coords[0],
      distanceMeters: distanceMeters(toLatLng(target), { lat: coords[1], lng: coords[0] })
    };
  }

  /** Bounding box of points using turf.bbox -> [minLng, minLat, maxLng, maxLat]. */
  function bbox(points) {
    const t = T(), fc = featureCollectionOfPoints(points);
    if (typeof t.bbox === 'function') return t.bbox(fc);
    const lls = (points || []).map(toLngLat);
    if (!lls.length) return null;
    const lngs = lls.map(c => c[0]), lats = lls.map(c => c[1]);
    return [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)];
  }

  /** Geofence circle polygon (for turf.booleanPointInPolygon previews/maps). */
  function circlePolygon(center, radiusMeters, steps) {
    const t = T(), ll = toLngLat(center);
    if (typeof t.circle === 'function') return t.circle(ll, radiusMeters / 1000, { steps: steps || 48, units: 'kilometers' });
    const n = steps || 48, ring = [];
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * 2 * Math.PI;
      ring.push([ll[0] + (radiusMeters / (111320 * Math.cos(ll[1] * Math.PI / 180))) * Math.cos(a),
                 ll[1] + (radiusMeters / 110540) * Math.sin(a)]);
    }
    return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } };
  }

  return { distanceMeters, bearingDegrees, pointInPolygon, nearestPoint, bbox, circlePolygon, toLatLng, toLngLat };
});
