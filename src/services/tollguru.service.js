import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import axios from "axios";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Fallback regional toll plazas (Northeast & major corridors)
const REGIONAL_TOLL_PLAZAS = [
  { tollplaza_id: "reg-1", tollplaza_name: "Nazirakhat Toll Plaza", state_name: "ASSAM", latitude: 26.100258, longitude: 91.879125, car_single: 145, car_return: 220 },
  { tollplaza_id: "reg-2", tollplaza_name: "Pahammawlein", state_name: "MEGHALAYA", latitude: 25.992753, longitude: 91.860387, car_single: 100, car_return: 150 },
  { tollplaza_id: "reg-3", tollplaza_name: "Raha(Saragaon)", state_name: "ASSAM", latitude: 26.245678, longitude: 92.541521, car_single: 125, car_return: 185 },
  { tollplaza_id: "reg-4", tollplaza_name: "Madanpur (Assam) Toll", state_name: "ASSAM", latitude: 26.309387, longitude: 91.716408, car_single: 140, car_return: 210 },
  { tollplaza_id: "reg-5", tollplaza_name: "Galia", state_name: "ASSAM", latitude: 26.442369, longitude: 91.048876, car_single: 50, car_return: 75 },
  { tollplaza_id: "reg-6", tollplaza_name: "Dahalapar , Chirang", state_name: "ASSAM", latitude: 26.476288, longitude: 90.71244, car_single: 100, car_return: 150 },
  { tollplaza_id: "reg-7", tollplaza_name: "Patgaon( Kokrajhar )", state_name: "ASSAM", latitude: 26.565182, longitude: 90.238792, car_single: 110, car_return: 165 },
  { tollplaza_id: "reg-8", tollplaza_name: "Telipara", state_name: "ASSAM", latitude: 26.344407, longitude: 89.943243, car_single: 50, car_return: 75 },
  { tollplaza_id: "reg-9", tollplaza_name: "Sulung  Toll Plaza", state_name: "ASSAM", latitude: 26.568025, longitude: 92.869426, car_single: 125, car_return: 190 },
  { tollplaza_id: "reg-10", tollplaza_name: "Rangamati Toll Plaza", state_name: "ASSAM", latitude: 26.631082, longitude: 93.726099, car_single: 80, car_return: 120 },
  { tollplaza_id: "reg-11", tollplaza_name: "Mikirati Hawgaon", state_name: "ASSAM", latitude: 26.131148, longitude: 92.838991, car_single: 100, car_return: 150 },
  { tollplaza_id: "reg-12", tollplaza_name: "Manderdisa", state_name: "ASSAM", latitude: 25.7197, longitude: 93.1279, car_single: 115, car_return: 175 },
  { tollplaza_id: "reg-13", tollplaza_name: "Balachera", state_name: "ASSAM", latitude: 24.946554, longitude: 92.756124, car_single: 45, car_return: 70 },
  { tollplaza_id: "reg-14", tollplaza_name: "Deingposah", state_name: "MEGHALAYA", latitude: 25.648846, longitude: 92.047612, car_single: 65, car_return: 100 },
  { tollplaza_id: "reg-15", tollplaza_name: "Lomshinong", state_name: "MEGHALAYA", latitude: 25.169119, longitude: 92.393079, car_single: 60, car_return: 90 },
  { tollplaza_id: "reg-16", tollplaza_name: "Pasyih", state_name: "MEGHALAYA", latitude: 25.4817, longitude: 92.2882, car_single: 35, car_return: 55 },
];

// ── In-Memory Toll Plaza Database (from ForceGT/india-toll-plazas) ───────────
let tollPlazasCache = null;

function loadTollPlazas() {
  if (tollPlazasCache && tollPlazasCache.length > 0) return tollPlazasCache;
  const possiblePaths = [
    path.resolve(__dirname, "../data/india-toll-plazas.json"),
    path.join(process.cwd(), "src", "data", "india-toll-plazas.json"),
    path.join(process.cwd(), "data", "india-toll-plazas.json"),
  ];

  for (const candidatePath of possiblePaths) {
    try {
      if (fs.existsSync(candidatePath)) {
        const raw = fs.readFileSync(candidatePath, "utf8");
        tollPlazasCache = JSON.parse(raw);
        console.log(`[TollService] Loaded ${tollPlazasCache.length} Indian toll plazas from ${candidatePath}`);
        return tollPlazasCache;
      }
    } catch (err) {
      console.error(`[TollService] Error reading toll database at ${candidatePath}:`, err.message);
    }
  }

  console.warn("[TollService] Using fallback regional toll plaza database.");
  tollPlazasCache = REGIONAL_TOLL_PLAZAS;
  return tollPlazasCache;
}


// ── Common Cities / Hubs Coordinate Dictionary (Instant 0ms lookup) ──────────
const KNOWN_COORDINATES = {
  // Assam Capital & Guwahati Hubs
  guwahati: { lat: 26.1806, lon: 91.7539 },
  "guwahati airport": { lat: 26.1061, lon: 91.5859 },
  borjhar: { lat: 26.1061, lon: 91.5859 },
  "guwahati railway station": { lat: 26.1833, lon: 91.7516 },
  dispur: { lat: 26.1409, lon: 91.791 },
  khanapara: { lat: 26.1265, lon: 91.8215 },
  jalukbari: { lat: 26.1517, lon: 91.6663 },
  "paltan bazaar": { lat: 26.181, lon: 91.75 },
  panbazar: { lat: 26.185, lon: 91.745 },
  maligaon: { lat: 26.1585, lon: 91.6933 },
  beltola: { lat: 26.1245, lon: 91.789 },
  hajo: { lat: 26.2486, lon: 91.5278 },
  "baihata chariali": { lat: 26.34, lon: 91.71 },
  rangia: { lat: 26.4715, lon: 91.619 },

  // Lower & Central Assam
  nalbari: { lat: 26.4447, lon: 91.4395 },
  pathsala: { lat: 26.502, lon: 91.178 },
  barpeta: { lat: 26.3216, lon: 91.0064 },
  "barpeta road": { lat: 26.505, lon: 90.968 },
  bongaigaon: { lat: 26.495, lon: 90.548 },
  kokrajhar: { lat: 26.4014, lon: 90.2721 },
  goalpara: { lat: 26.1804, lon: 90.6253 },
  dhubri: { lat: 26.0207, lon: 89.9742 },
  mangaldai: { lat: 26.4385, lon: 92.0345 },
  morigaon: { lat: 26.2575, lon: 92.3432 },
  jagiroad: { lat: 26.118, lon: 92.215 },
  nagaon: { lat: 26.3452, lon: 92.684 },
  raha: { lat: 26.231, lon: 92.525 },
  kaliabor: { lat: 26.561, lon: 92.984 },

  // Middle & Upper Assam
  tezpur: { lat: 26.6338, lon: 92.8006 },
  dhekiajuli: { lat: 26.702, lon: 92.486 },
  kaziranga: { lat: 26.5775, lon: 93.1711 },
  "kaziranga national park": { lat: 26.5775, lon: 93.1711 },
  kohora: { lat: 26.5859, lon: 93.428 },
  bagori: { lat: 26.5809, lon: 93.2908 },
  bokakhat: { lat: 26.5925, lon: 93.6015 },
  golaghat: { lat: 26.5186, lon: 93.9723 },
  jorhat: { lat: 26.7509, lon: 94.2037 },
  majuli: { lat: 26.96, lon: 94.22 },
  sivasagar: { lat: 26.9826, lon: 94.6425 },
  dibrugarh: { lat: 27.4728, lon: 94.912 },
  tinsukia: { lat: 27.4922, lon: 95.3468 },
  digboi: { lat: 27.38, lon: 95.63 },
  "north lakhimpur": { lat: 27.2345, lon: 94.103 },
  dhemaji: { lat: 27.4815, lon: 94.582 },

  // Barak Valley & Hills (Assam)
  silchar: { lat: 24.8333, lon: 92.7789 },
  karimganj: { lat: 24.865, lon: 92.359 },
  hailakandi: { lat: 24.683, lon: 92.564 },
  haflong: { lat: 25.1706, lon: 93.0183 },
  diphu: { lat: 25.8455, lon: 93.432 },

  // Meghalaya
  shillong: { lat: 25.576, lon: 91.8828 },
  "shillong airport": { lat: 25.7036, lon: 91.9763 },
  barapani: { lat: 25.66, lon: 91.92 },
  cherrapunji: { lat: 25.2986, lon: 91.7324 },
  sohra: { lat: 25.2986, lon: 91.7324 },
  dawki: { lat: 25.1912, lon: 92.0196 },
  mawlynnong: { lat: 25.2014, lon: 91.8804 },
  mawsynram: { lat: 25.297, lon: 91.582 },
  jowai: { lat: 25.446, lon: 92.203 },
  nongpoh: { lat: 25.903, lon: 91.881 },
  tura: { lat: 25.5144, lon: 90.22 },

  // Arunachal Pradesh
  tawang: { lat: 27.5861, lon: 91.8594 },
  dirang: { lat: 27.3592, lon: 92.2359 },
  bomdila: { lat: 27.2644, lon: 92.4159 },
  bhalukpong: { lat: 27.012, lon: 92.646 },
  itanagar: { lat: 27.0844, lon: 93.6053 },
  naharlagun: { lat: 27.106, lon: 93.698 },
  ziro: { lat: 27.594, lon: 93.837 },
  pasighat: { lat: 28.0667, lon: 95.3333 },

  // Nagaland, Manipur, Mizoram, Tripura
  kohima: { lat: 25.6747, lon: 94.1106 },
  dimapur: { lat: 25.906, lon: 93.727 },
  imphal: { lat: 24.817, lon: 93.9368 },
  aizawl: { lat: 23.7271, lon: 92.7176 },
  agartala: { lat: 23.8315, lon: 91.2868 },

  // Sikkim & North Bengal
  gangtok: { lat: 27.3389, lon: 88.6065 },
  siliguri: { lat: 26.7271, lon: 88.3953 },
  darjeeling: { lat: 27.041, lon: 88.2663 },
  kalimpong: { lat: 27.0594, lon: 88.4695 },
  "cooch behar": { lat: 26.3239, lon: 89.451 },
  alipurduar: { lat: 26.4919, lon: 89.5271 },

  // Other Major Metros
  kolkata: { lat: 22.5726, lon: 88.3639 },
  delhi: { lat: 28.6139, lon: 77.209 },
};

/**
 * Geocodes an Indian place name into { lat, lon } using dictionary or OpenStreetMap Nominatim.
 */
async function geocodeLocation(placeName) {
  if (!placeName || typeof placeName !== "string") return null;
  const cleaned = placeName.trim().toLowerCase();

  // 1. Direct dictionary match
  if (KNOWN_COORDINATES[cleaned]) {
    return KNOWN_COORDINATES[cleaned];
  }

  // 2. Substring match against known keys (sorted by length descending so "barpeta road" matches before "barpeta")
  const sortedKeys = Object.keys(KNOWN_COORDINATES).sort((a, b) => b.length - a.length);
  for (const key of sortedKeys) {
    if (cleaned.includes(key)) {
      return KNOWN_COORDINATES[key];
    }
  }

  // 3. Fallback to OpenStreetMap Nominatim Geocoding API (free)
  try {
    const query = cleaned.includes("india") ? cleaned : `${cleaned}, India`;
    const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&limit=1&countrycodes=in`;
    const res = await axios.get(url, {
      headers: {
        "User-Agent": "MySawariApp/1.0 (support@mysawari.com)",
      },
      timeout: 7000,
    });

    if (Array.isArray(res.data) && res.data.length > 0) {
      return {
        lat: parseFloat(res.data[0].lat),
        lon: parseFloat(res.data[0].lon),
      };
    }
  } catch (err) {
    console.warn(`[TollService] Nominatim geocode failed for "${placeName}":`, err.message);
  }

  // 4. Secondary fallback: Photon (OSM-based)
  try {
    const query = cleaned.includes("india") ? cleaned : `${cleaned}, India`;
    const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=1`;
    const pRes = await axios.get(photonUrl, { timeout: 6000 });
    const feat = pRes.data?.features?.[0];
    if (feat?.geometry?.coordinates) {
      return {
        lat: feat.geometry.coordinates[1],
        lon: feat.geometry.coordinates[0],
      };
    }
  } catch (err) {
    console.warn(`[TollService] Photon geocode failed for "${placeName}":`, err.message);
  }

  return null;
}

// ── Math & Spatial Helpers ──────────────────────────────────────────────────
function haversineDistanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function distanceToSegmentMeters(plat, plon, alat, alon, blat, blon) {
  const x = plon;
  const y = plat;
  const x1 = alon;
  const y1 = alat;
  const x2 = blon;
  const y2 = blat;

  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) {
    return haversineDistanceMeters(plat, plon, alat, alon);
  }

  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
  const projLon = x1 + t * dx;
  const projLat = y1 + t * dy;
  return haversineDistanceMeters(plat, plon, projLat, projLon);
}

/**
 * Calculates one-way and round-trip tolls using OpenStreetMap Routing (OSRM)
 * matched against the Indian Toll Plazas database (from ForceGT/india-toll-plazas).
 */
function isBikeVehicleType(vehicleType) {
  if (!vehicleType) return false;
  const v = String(vehicleType).toLowerCase().trim();
  return (
    v === "bike" ||
    v === "motorcycle" ||
    v === "scooter" ||
    v === "scooty" ||
    v === "two_wheeler" ||
    v === "2wheeler" ||
    v.includes("activa") ||
    v.includes("pulsar") ||
    v.includes("bullet") ||
    v.includes("royal enfield") ||
    v.includes("jupiter") ||
    v.includes("access 125") ||
    v.includes("splendor") ||
    v.includes("duke") ||
    v.includes("ktm") ||
    v.includes("dio")
  );
}

/**
 * Calculates toll between Origin and Destination across all routes.
 * 
 * Rules:
 * 1. Takes the HIGHEST toll route among all routes returned by OpenStreetMap.
 * 2. Multiplies by 2 for the round-trip return journey.
 * 3. Extracts exact car toll prices from the Indian toll database (cars, SUVs, etc.).
 * 4. Bikes / two-wheelers are 100% exempt from highway tolls (₹0 FASTag).
 */
export async function calculateTripToll({
  destination,
  origin,
  destinationCoords,
  originCoords: inputOriginCoords,
  vehicleType,
}) {
  if (!destination || typeof destination !== "string" || !destination.trim()) {
    throw new Error("Valid destination is required for toll calculation");
  }

  const originName = origin && origin.trim() ? origin.trim() : "Guwahati, Assam";
  const destName = destination.trim();

  // If vehicle is a bike / two-wheeler: NHAI highway toll is ₹0 (exempt)
  if (isBikeVehicleType(vehicleType)) {
    return {
      success: true,
      configured: true,
      origin: originName,
      destination: destName,
      vehicleType: "bike",
      isBike: true,
      oneWayToll: 0,
      roundTripToll: 0,
      hasTolls: false,
      message: "Two-wheelers/bikes are exempt from highway toll (₹0 FASTag)",
      routesEvaluated: 0,
    };
  }

  // 1. Resolve Origin & Destination coordinates
  const originCoords = inputOriginCoords || (await geocodeLocation(originName));
  const destCoords = destinationCoords || (await geocodeLocation(destName));

  if (!originCoords || !destCoords) {
    console.warn("[TollService] Could not resolve coordinates for:", { originName, destName });
    return {
      success: true,
      configured: true,
      origin: originName,
      destination: destName,
      oneWayToll: 0,
      roundTripToll: 0,
      hasTolls: false,
      message: `Could not pinpoint road path for "${destName}". Enter FASTag amount manually if needed.`,
      routesEvaluated: 0,
    };
  }

  // 2. Highway Corridor Waypoints for generating candidate routes across Assam & India
  const HIGHWAY_WAYPOINTS = [
    // West Corridor (NH-27 towards Lower Assam & Bengal)
    { name: "NH-27 West (Baihata)", lat: 26.34, lon: 91.71, direction: "west" },
    { name: "NH-27 West (Pathsala/Galia)", lat: 26.52, lon: 91.18, direction: "west" },
    { name: "NH-27 West (Bijni/Chirang)", lat: 26.50, lon: 90.72, direction: "west" },
    // East Corridor (NH-27 / NH-715 towards Upper Assam)
    { name: "NH-27 East (Sonapur)", lat: 26.11, lon: 91.98, direction: "east" },
    { name: "NH-27 East (Raha/Nagaon)", lat: 26.24, lon: 92.54, direction: "east" },
    { name: "NH-715 (Kaliabor)", lat: 26.56, lon: 92.98, direction: "east" },
    // South Corridor (NH-6 towards Meghalaya)
    { name: "NH-6 (Nongpoh)", lat: 25.90, lon: 91.88, direction: "south" },
    // Dima Hasao Corridor (NH-27 towards Silchar & Barak Valley)
    { name: "NH-27 Dima Hasao (Manderdisa)", lat: 25.72, lon: 93.13, direction: "barak" },
  ];

  // 3. Fetch Candidate Driving Routes (Direct + Alternative Highway Corridors)
  const candidateRoutes = [];
  let directDistanceMeters = null;

  // Direct route(s) from OSRM
  const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${originCoords.lon},${originCoords.lat};${destCoords.lon},${destCoords.lat}?overview=full&geometries=geojson&alternatives=true`;
  try {
    const osrmRes = await axios.get(osrmUrl, { timeout: 10000 });
    const directRoutes = osrmRes.data?.routes || [];
    for (const r of directRoutes) {
      if (directDistanceMeters === null) directDistanceMeters = r.distance;
      candidateRoutes.push({ route: r, label: "Direct Highway" });
    }
  } catch (err) {
    console.error("[TollService] OSRM direct route fetch error:", err.message);
  }

  if (candidateRoutes.length === 0) {
    return {
      success: true,
      configured: true,
      origin: originName,
      destination: destName,
      oneWayToll: 0,
      roundTripToll: 0,
      hasTolls: false,
      message: "No road routes found between locations.",
      routesEvaluated: 0,
    };
  }

  // Sensible distance ceiling to reject unrealistic detours
  if (!directDistanceMeters) directDistanceMeters = 50000;
  const maxAllowedDistance = Math.max(directDistanceMeters * 1.5, directDistanceMeters + 35000);

  // Generate sensible highway corridor candidate routes
  for (const wp of HIGHWAY_WAYPOINTS) {
    const isWpSensible = (
      (destCoords.lon < originCoords.lon && wp.direction === "west") ||
      (destCoords.lon > originCoords.lon && destCoords.lat >= originCoords.lat - 0.5 && wp.direction === "east") ||
      (destCoords.lat < originCoords.lat && Math.abs(destCoords.lon - originCoords.lon) < 0.6 && wp.direction === "south") ||
      (destCoords.lat < originCoords.lat && destCoords.lon > originCoords.lon + 0.4 && (wp.direction === "barak" || wp.direction === "south"))
    );

    if (isWpSensible) {
      const wpUrl = `https://router.project-osrm.org/route/v1/driving/${originCoords.lon},${originCoords.lat};${wp.lon},${wp.lat};${destCoords.lon},${destCoords.lat}?overview=full&geometries=geojson`;
      try {
        const wpRes = await axios.get(wpUrl, { timeout: 10000 });
        const wpRoute = wpRes.data?.routes?.[0];
        if (wpRoute && wpRoute.distance <= maxAllowedDistance) {
          candidateRoutes.push({ route: wpRoute, label: `Via ${wp.name}` });
        }
      } catch (_wpErr) {
        // Continue with other candidates
      }
    }
  }

  // 4. Match Toll Plazas Along Each Candidate Route & Pick the HIGHEST Toll Route
  const allPlazas = loadTollPlazas();
  const MATCH_THRESHOLD_METERS = 1200; // 1.2 km threshold to cover wide toll plaza complexes, split gantries, and bypass GPS points

  let bestRouteResult = null;
  let highestOneWayToll = -1;

  for (let rIndex = 0; rIndex < candidateRoutes.length; rIndex++) {
    const candidate = candidateRoutes[rIndex];
    const route = candidate.route;
    const coords = route.geometry?.coordinates || [];
    if (coords.length < 2) continue;

    // Bounding box filter for efficiency
    let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
    for (const [lon, lat] of coords) {
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    }

    const buffer = 0.05;
    minLat -= buffer; maxLat += buffer;
    minLon -= buffer; maxLon += buffer;

    const candidates = allPlazas.filter((p) => {
      const pLat = parseFloat(p.latitude);
      const pLon = parseFloat(p.longitude);
      return (
        !isNaN(pLat) &&
        !isNaN(pLon) &&
        pLat >= minLat &&
        pLat <= maxLat &&
        pLon >= minLon &&
        pLon <= maxLon &&
        p.active !== false
      );
    });

    const matchedPlazas = [];
    const seenNames = new Set();

    for (const plaza of candidates) {
      const pLat = parseFloat(plaza.latitude);
      const pLon = parseFloat(plaza.longitude);
      let minDist = Infinity;

      for (let i = 0; i < coords.length - 1; i++) {
        const [aLon, aLat] = coords[i];
        const [bLon, bLat] = coords[i + 1];
        const dist = distanceToSegmentMeters(pLat, pLon, aLat, aLon, bLat, bLon);
        if (dist < minDist) minDist = dist;
        if (minDist <= MATCH_THRESHOLD_METERS) break;
      }

      if (minDist <= MATCH_THRESHOLD_METERS) {
        const normName = (plaza.tollplaza_name || "").trim().toLowerCase();
        if (!seenNames.has(normName)) {
          seenNames.add(normName);
          matchedPlazas.push({
            id: plaza.tollplaza_id,
            name: plaza.tollplaza_name,
            state: plaza.state_name,
            car_single: parseFloat(plaza.car_single) || 0,
            car_return: parseFloat(plaza.car_return) || 0,
          });
        }
      }
    }

    const routeOneWayToll = matchedPlazas.reduce((sum, p) => sum + p.car_single, 0);

    // Rule: Pick the route with the HIGHEST toll (if equal, pick the shorter/faster route)
    if (
      routeOneWayToll > highestOneWayToll ||
      (routeOneWayToll === highestOneWayToll && (!bestRouteResult || (route.distance || 0) < bestRouteResult.rawDistance))
    ) {
      highestOneWayToll = routeOneWayToll;
      bestRouteResult = {
        label: candidate.label,
        rawDistance: route.distance || 0,
        routeIndex: rIndex,
        oneWayToll: Math.round(routeOneWayToll),
        matchedPlazas,
        distanceKm: ((route.distance || 0) / 1000).toFixed(1),
        durationMinutes: Math.round((route.duration || 0) / 60),
      };
    }
  }

  if (!bestRouteResult) {
    bestRouteResult = {
      label: "Direct Route",
      oneWayToll: 0,
      matchedPlazas: [],
      distanceKm: ((candidateRoutes[0]?.route?.distance || 0) / 1000).toFixed(1),
      durationMinutes: Math.round((candidateRoutes[0]?.route?.duration || 0) / 60),
    };
  }

  // Rule: Round trip toll is DOUBLED
  const roundTripToll = bestRouteResult.oneWayToll * 2;
  const plazaNames = bestRouteResult.matchedPlazas.map((p) => p.name);
  const routeDescription =
    plazaNames.length > 0
      ? `Via ${plazaNames.join(" & ")} (Highest Toll Route)`
      : `Highway (${bestRouteResult.distanceKm} km)`;

  return {
    success: true,
    configured: true,
    origin: originName,
    destination: destName,
    oneWayToll: bestRouteResult.oneWayToll,
    roundTripToll,
    routeName: routeDescription,
    hasTolls: bestRouteResult.oneWayToll > 0,
    tollPlazas: bestRouteResult.matchedPlazas,
    distanceKm: bestRouteResult.distanceKm,
    durationMinutes: bestRouteResult.durationMinutes,
    routesEvaluated: candidateRoutes.length,
  };
}

export default {
  calculateTripToll,
};
