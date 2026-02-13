const { onCall, HttpsError } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const { latLngToCell, gridDisk, cellToBoundary } = require("h3-js");

admin.initializeApp();
const db = admin.firestore();

// ======================
// CONFIG (A - Mecânica Res 10)
// ======================
const H3_RES_DEFAULT = 10; // Resolução menor (~66m) para gamificação urbana
const HALF_LIFE_SECONDS = 3 * 24 * 60 * 60; // 3 dias
const SEGMENT_CAP_METERS = 25; // Reduzido um pouco pois os hexs são menores
const MIN_DURATION_SEC = 2 * 60; // Reduzido para testes (2 min)
const MIN_DISTANCE_M = 300; // Reduzido para testes (300m)
const MAX_SPEED_MPS = 8.0; // ~28.8 km/h
const FLIP_RATIO = 1.15; // Exige 15% a mais para roubar
const FLIP_DELTA_M = 60.0; // Exige 80m a mais para roubar
const TOP_N = 3;
const NEARBY_DEFAULT_K = 4; // Aumentado para ver mais hexágonos ao redor (pois são menores)

// C - Sistema de XP
const XP_BASE_CAPTURE = 10;
const XP_STEAL_BONUS = 50;
const XP_DEFENSE_PER_CELL = 5;

// D - Grid Guardian (Defesa Automática)
const GUARDIAN_STREAK_THRESHOLD = 3; // Se tiver streak > 3, ganha bônus de defesa
const GUARDIAN_DEFENSE_MULTIPLIER = 1.5;

// ======================
// HELPERS
// ======================
function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function clamp(x, min, max) {
  return Math.max(min, Math.min(max, x));
}

function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function decay(score, deltaT) {
  if (!Number.isFinite(score) || score <= 0) return 0;
  if (!Number.isFinite(deltaT) || deltaT <= 0) return score;
  const factor = Math.pow(2, -deltaT / HALF_LIFE_SECONDS);
  return score * factor;
}

function topNScores(scoresObj) {
  const entries = Object.entries(scoresObj)
    .map(([k, v]) => [k, Number(v)])
    .filter(([, v]) => Number.isFinite(v) && v > 0.01)
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_N);
  const out = {};
  for (const [k, v] of entries) out[k] = v;
  return out;
}

function boundaryAsListOfMaps(cellId) {
  const coords = cellToBoundary(cellId, false); // false = [lat, lng]
  return coords.map(([lat, lng]) => ({ lat, lng }));
}

function actorIdFrom(userId, crewId) {
  return crewId ? `crew:${crewId}` : `user:${userId}`;
}

// ======================
// CALLABLE FUNCTIONS
// ======================

exports.finishRun = onCall(async (request) => {
  try {
    const body = request.data || {};
    const userId = String(body.userId || "");
    const crewId = body.crewId ? String(body.crewId) : null;
    const resolution = Number.isFinite(body.resolution)
      ? Number(body.resolution)
      : H3_RES_DEFAULT;
    const route = Array.isArray(body.route) ? body.route : [];

    if (!userId || route.length < 2) {
      return {
        accepted: false,
        reason: "invalid_input",
        tilesConquered: [],
        xpGained: 0,
      };
    }

    const actorId = actorIdFrom(userId, crewId);
    const influenceByCell = new Map();
    let distanceM = 0;
    let durationSec = 0;

    for (let i = 0; i < route.length - 1; i++) {
      const p0 = route[i];
      const p1 = route[i + 1];
      const a = { lat: Number(p0.lat), lng: Number(p0.lng) };
      const b = { lat: Number(p1.lat), lng: Number(p1.lng) };

      if (
        !Number.isFinite(a.lat) ||
        !Number.isFinite(a.lng) ||
        !Number.isFinite(b.lat) ||
        !Number.isFinite(b.lng)
      )
        continue;

      const t0ms = Number(p0.timestampEpochMs);
      const t1ms = Number(p1.timestampEpochMs);
      const dtSec =
        Number.isFinite(t0ms) && Number.isFinite(t1ms)
          ? Math.max(0, (t1ms - t0ms) / 1000.0)
          : 1;

      const segM = haversineMeters(a, b);
      distanceM += segM;
      durationSec += dtSec;

      const speedMps = dtSec > 0 ? segM / dtSec : 999;
      if (speedMps > MAX_SPEED_MPS) continue;

      const cell = latLngToCell(a.lat, a.lng, resolution);
      const add = clamp(segM, 0, SEGMENT_CAP_METERS);
      influenceByCell.set(cell, (influenceByCell.get(cell) || 0) + add);
    }

    if (durationSec < MIN_DURATION_SEC || distanceM < MIN_DISTANCE_M) {
      return {
        accepted: false,
        reason: "run_too_small",
        durationSec,
        distanceMeters: distanceM,
        tilesConquered: [],
        xpGained: 0,
      };
    }

    const cellIds = Array.from(influenceByCell.keys());
    if (cellIds.length === 0) {
      return {
        accepted: false,
        reason: "no_valid_cells",
        durationSec,
        distanceMeters: distanceM,
        tilesConquered: [],
        xpGained: 0,
      };
    }

    const tsNow = nowSec();
    const cellRefs = cellIds.map((id) => db.collection("cells").doc(id));
    const snaps = await db.getAll(...cellRefs);
    const batch = db.batch();

    const tilesConquered = [];
    const stolenTiles = [];
    let xpGained = 0;

    for (let idx = 0; idx < cellIds.length; idx++) {
      const cellId = cellIds[idx];
      const ref = cellRefs[idx];
      const snap = snaps[idx];
      let addInfluence = influenceByCell.get(cellId) || 0;

      const data = snap.exists ? snap.data() : null;
      const prevUpdatedAt = data?.updatedAt ? Number(data.updatedAt) : tsNow;
      const deltaT = Math.max(0, tsNow - prevUpdatedAt);

      // --- D: GRID_GUARDIAN ---
      // Se o dono atual tem streak alto, ele tem um "Guardian" (defesa maior contra ataques)
      const prevOwnerId = data?.ownerId || "neutral";
      const currentStreak =
        (data?.ownership && data.ownership[prevOwnerId]?.streak) || 0;
      let guardianActive = false;

      if (
        currentStreak >= GUARDIAN_STREAK_THRESHOLD &&
        prevOwnerId !== "neutral" &&
        prevOwnerId !== actorId
      ) {
        // Atacando uma célula protegida: influência do atacante conta menos (ou a do defensor conta mais)
        // Vamos reduzir a influência do atacante
        addInfluence = addInfluence / GUARDIAN_DEFENSE_MULTIPLIER;
        guardianActive = true;
      }
      // ------------------------

      const prevScores =
        data?.scores && typeof data.scores === "object" ? data.scores : {};
      const decayed = {};
      for (const [k, v] of Object.entries(prevScores)) {
        const dv = decay(Number(v), deltaT);
        if (dv > 0.01) decayed[k] = dv;
      }

      decayed[actorId] = (decayed[actorId] || 0) + addInfluence;
      const trimmed = topNScores(decayed);

      const prevOwnerScore =
        prevOwnerId !== "neutral" ? trimmed[prevOwnerId] || 0 : 0;
      const leaders = Object.entries(trimmed).sort((a, b) => b[1] - a[1]);
      const [leaderId, leaderScore] = leaders.length
        ? leaders[0]
        : ["neutral", 0];

      let nextOwnerId = prevOwnerId;
      if (prevOwnerId === "neutral") {
        nextOwnerId = leaderId;
        tilesConquered.push(cellId);
        xpGained += XP_BASE_CAPTURE; // C: XP por conquista neutra
      } else if (leaderId === prevOwnerId) {
        nextOwnerId = prevOwnerId;
        // Defesa bem sucedida (se eu sou o dono)
        if (prevOwnerId === actorId) {
          xpGained += XP_DEFENSE_PER_CELL;
        }
      } else {
        const ratioOk = leaderScore >= prevOwnerScore * FLIP_RATIO;
        const deltaOk = leaderScore - prevOwnerScore >= FLIP_DELTA_M;
        if (ratioOk || deltaOk) {
          nextOwnerId = leaderId;
          stolenTiles.push(cellId);
          tilesConquered.push(cellId);
          xpGained += XP_BASE_CAPTURE + XP_STEAL_BONUS; // C: XP por roubo
        }
      }

      // Atualiza ownership stats (streak, totalRuns)
      const ownership = data?.ownership || {};
      const actorStats = ownership[actorId] || { streak: 0, totalRuns: 0 };

      // Simples lógica de streak: se visitou há menos de 2 dias, mantém streak
      const lastVisit = actorStats.lastVisitEpochMs || 0;
      const daysSince = (Date.now() - lastVisit) / (1000 * 60 * 60 * 24);
      let newStreak = actorStats.streak || 0;

      if (daysSince < 2) {
        newStreak += 1;
      } else {
        newStreak = 1; // Reset ou start
      }

      ownership[actorId] = {
        streak: newStreak,
        totalRuns: (actorStats.totalRuns || 0) + 1,
        lastVisitEpochMs: Date.now(),
        influence: trimmed[actorId] || 0,
      };

      batch.set(
        ref,
        {
          ownerId: nextOwnerId,
          updatedAt: tsNow,
          scores: trimmed,
          ownership: ownership,
          isGuardianActive:
            nextOwnerId !== "neutral" && newStreak >= GUARDIAN_STREAK_THRESHOLD,
        },
        { merge: true },
      );
    }

    const runRef = db.collection("runs").doc();
    batch.set(runRef, {
      userId,
      crewId: crewId || null,
      actorId,
      resolution,
      durationSec,
      distanceMeters: distanceM,
      affectedCells: cellIds.length,
      tilesConqueredCount: tilesConquered.length,
      xpGained: xpGained,
      createdAt: tsNow,
    });

    await batch.commit();

    return {
      accepted: true,
      tilesConquered,
      stolenTiles,
      durationSec,
      distanceMeters: distanceM,
      xpGained: xpGained,
    };
  } catch (e) {
    logger.error(e);
    return { error: "internal_error", message: String(e?.message || e) };
  }
});

exports.getTerritoryNearby = onCall(async (request) => {
  try {
    const data = request.data || {};
    const lat = Number(data.lat);
    const lng = Number(data.lng);
    const resolution = Number(data.res || H3_RES_DEFAULT);
    const k = Number(data.k || NEARBY_DEFAULT_K); // Agora default é 4 (maior area visual)

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return { error: "lat/lng obrigatorios" };
    }

    const origin = latLngToCell(lat, lng, resolution);
    const kk = Math.max(0, Math.min(12, k));
    const cells = gridDisk(origin, kk);

    // Chunking se necessário (Firestore limita a 10/30 docs por vez no getAll?
    // Na verdade o limite é no tamanho da query 'in', mas getAll aceita varargs.
    // Se k for muito grande, getAll pode falhar. Para k=4 (~61 hexs) é tranquilo.
    const refs = cells.map((id) => db.collection("cells").doc(id));
    const snaps = await db.getAll(...refs);

    const outCells = [];
    for (let i = 0; i < cells.length; i++) {
      const cellId = cells[i];
      const snap = snaps[i];
      const data = snap.exists ? snap.data() : null;

      outCells.push({
        cellId,
        ownerId: data?.ownerId || "neutral",
        boundary: boundaryAsListOfMaps(cellId),
        // Passar infos extras se necessário para visualização (D: Guardian Shield visual)
        isGuardianActive: data?.isGuardianActive || false,
      });
    }

    return { cells: outCells };
  } catch (e) {
    logger.error(e);
    return { error: "internal_error", message: String(e?.message || e) };
  }
});
