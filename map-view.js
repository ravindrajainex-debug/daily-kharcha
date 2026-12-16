/* Daily Kharcha — map-view.js
 * Reusable Leaflet + OpenStreetMap map component (free, no API key).
 * Shows the user's position with an accuracy circle, office/geofence circles,
 * arbitrary point markers and optional GeoJSON polygons. Handles resize and
 * cleanup (destroy) for repeated renders.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.DKMapView = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';
  const OSM_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
  const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

  /**
   * Create a map inside `container` (element or id).
   * opts: { center:{lat,lng}, zoom, userPosition:{lat,lng,accuracy}, accuracyMeters,
   *         offices:[{id,name,latitude,longitude,radius_m}], points:[...], polygons:[...],
   *         onMapClick(latlng) }
   * Returns { map, setUserPosition, clearUser, setOffices, setPoints, setPolygons,
   *          fitAll, invalidate, destroy }.
   */
  function create(container, opts) {
    const L = root.L;
    if (!L) throw new Error('Leaflet is not loaded');
    const el = typeof container === 'string' ? (typeof document !== 'undefined' ? document.getElementById(container) : null) : container;
    if (!el) throw new Error('Map container not found');
    const o = opts || {};
    const map = L.map(el, { zoomControl: true, attributionControl: true, scrollWheelZoom: false }).setView(
      [o.center ? o.center.lat : 20.5937, o.center ? o.center.lng : 78.9629],
      o.zoom || 15
    );
    L.tileLayer(OSM_URL, { maxZoom: 19, attribution: OSM_ATTR }).addTo(map);
    const layers = { user: L.layerGroup().addTo(map), offices: L.layerGroup().addTo(map), points: L.layerGroup().addTo(map), polygons: L.layerGroup().addTo(map) };
    let userMarker = null, accuracyCircle = null, resizeObs = null;

    function setUserPosition(pos) {
      layers.user.clearLayers(); userMarker = null; accuracyCircle = null;
      if (!pos || pos.lat == null || pos.lng == null) return;
      const ll = [Number(pos.lat), Number(pos.lng)];
      userMarker = L.circleMarker(ll, { radius: 7, color: '#ffffff', weight: 2, fillColor: '#8b5cf6', fillOpacity: 1 }).addTo(layers.user);
      const acc = pos.accuracyMeters != null ? pos.accuracyMeters : pos.accuracy;
      if (acc != null && isFinite(acc)) {
        // Accuracy circle visualises the GPS uncertainty around the reading.
        accuracyCircle = L.circle(ll, { radius: Number(acc), color: '#8b5cf6', weight: 1, fillColor: '#8b5cf6', fillOpacity: 0.08 }).addTo(layers.user);
      }
      if (o.followUser !== false) map.setView(ll, Math.max(map.getZoom(), 16));
    }
    function clearUser() { layers.user.clearLayers(); userMarker = null; accuracyCircle = null; }
    function setOffices(list) {
      layers.offices.clearLayers();
      (list || []).forEach((ofc) => {
        const lat = Number(ofc.latitude != null ? ofc.latitude : ofc.lat);
        const lng = Number(ofc.longitude != null ? ofc.longitude : ofc.lng);
        if (!isFinite(lat) || !isFinite(lng)) return;
        const r = Number(ofc.radius_m || 200);
        // Office geofence circle sized in metres using Leaflet's L.circle.
        L.circle([lat, lng], { radius: r, color: '#22c55e', weight: 1.5, fillColor: '#22c55e', fillOpacity: 0.07 }).addTo(layers.offices);
        L.circleMarker([lat, lng], { radius: 5, color: '#16a34a', weight: 2, fillColor: '#22c55e', fillOpacity: 1 })
          .bindTooltip(ofc.name || 'Office').addTo(layers.offices);
      });
    }
    function setPoints(list) {
      layers.points.clearLayers();
      (list || []).forEach((p) => {
        const lat = Number(p.latitude != null ? p.latitude : p.lat), lng = Number(p.longitude != null ? p.longitude : p.lng);
        if (!isFinite(lat) || !isFinite(lng)) return;
        L.marker([lat, lng]).bindPopup(p.label || p.name || '').addTo(layers.points);
      });
    }
    function setPolygons(list) {
      layers.polygons.clearLayers();
      (list || []).forEach((poly) => {
        const geom = poly.geometry || poly;
        if (!geom || !geom.coordinates) return;
        L.geoJSON({ type: 'Feature', properties: poly.properties || {}, geometry: geom }, { style: { color: '#a78bfa', weight: 2, fillOpacity: 0.08 } }).addTo(layers.polygons);
      });
    }
    function fitAll() {
      const pts = [];
      if (userMarker) pts.push(userMarker.getLatLng());
      (o.offices || []).forEach((ofc) => { const la = Number(ofc.latitude), ln = Number(ofc.longitude); if (isFinite(la) && isFinite(ln)) pts.push([la, ln]); });
      if (pts.length > 1) map.fitBounds(L.latLngBounds(pts).pad(0.25));
    }
    function invalidate() { setTimeout(() => { try { map.invalidateSize(); } catch (e) {} }, 60); }
    function destroy() {
      try { resizeObs && resizeObs.disconnect(); } catch (e) {}
      try { window.removeEventListener('resize', invalidate); } catch (e) {}
      try { map.off(); map.remove(); } catch (e) {}
      layers.user.clearLayers(); layers.offices.clearLayers(); layers.points.clearLayers(); layers.polygons.clearLayers();
    }
    if (typeof ResizeObserver !== 'undefined') { resizeObs = new ResizeObserver(invalidate); resizeObs.observe(el); }
    if (typeof window !== 'undefined') window.addEventListener('resize', invalidate);
    if (typeof o.onMapClick === 'function') map.on('click', (e) => o.onMapClick({ lat: e.latlng.lat, lng: e.latlng.lng }));
    if (o.userPosition) setUserPosition(o.userPosition);
    if (o.offices) setOffices(o.offices);
    if (o.points) setPoints(o.points);
    if (o.polygons) setPolygons(o.polygons);
    invalidate();
    return { map, setUserPosition, clearUser, setOffices, setPoints, setPolygons, fitAll, invalidate, destroy };
  }

  return { create };
});
