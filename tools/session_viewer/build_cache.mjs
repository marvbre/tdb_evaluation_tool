import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  browserMediaFullPathForSource,
  sessionRoot as getSessionRoot,
  toPosixRelativePath,
} from "./browser_media_paths.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TOOL_ROOT = __dirname;
const REPO_ROOT = path.resolve(TOOL_ROOT, "..", "..");
const SESSION_ROOT = getSessionRoot(REPO_ROOT);
const CACHE_ROOT = path.join(TOOL_ROOT, "cache");
const CACHE_SESSIONS_ROOT = path.join(CACHE_ROOT, "sessions");
const STATIC_SCENE_CACHE_NAME = "static_scene.json";
const STATIC_SCENE_POINT_STEP = 8;

const DEFAULT_INTRINSICS = {
  width: 1280,
  height: 720,
  fx: 700,
  fy: 700,
  cx: 640,
  cy: 360,
  source: "assumed_zed_hd720",
};

const PHASES = ["session", "prebuffer"];

async function fileExists(targetPath) {
  try {
    await fsp.access(targetPath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function roundNumber(value, digits = 4) {
  if (!Number.isFinite(value)) {
    return null;
  }
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function roundArray(values, digits = 4) {
  if (!Array.isArray(values)) {
    return null;
  }
  return values.map((value) =>
    Array.isArray(value) ? roundArray(value, digits) : roundNumber(Number(value), digits),
  );
}

function centroidFromBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) {
    return null;
  }
  return [
    roundNumber((Number(bbox[0]) + Number(bbox[2])) / 2, 3),
    roundNumber((Number(bbox[1]) + Number(bbox[3])) / 2, 3),
  ];
}

function readJson(targetPath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(targetPath, "utf8"));
  } catch {
    return fallback;
  }
}

function splitJsonlBuffer(buffer) {
  const ranges = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) {
      let end = i;
      if (end > start && buffer[end - 1] === 0x0d) {
        end -= 1;
      }
      if (end > start) {
        ranges.push([start, end]);
      }
      start = i + 1;
    }
  }
  if (start < buffer.length) {
    ranges.push([start, buffer.length]);
  }
  return ranges;
}

function readFirstJsonlObject(targetPath) {
  const buffer = fs.readFileSync(targetPath);
  const [firstRange] = splitJsonlBuffer(buffer);
  if (!firstRange) {
    return null;
  }
  return JSON.parse(buffer.subarray(firstRange[0], firstRange[1]).toString("utf8"));
}

function summarizeFrame(rawFrame, frameIndex, firstTimestampMs) {
  const gestureState = rawFrame.gesture_state ?? {};
  const persons = Array.isArray(gestureState.persons) ? gestureState.persons : [];
  const operatorTrackId = gestureState.operator?.track_id ?? null;
  const operatorPerson =
    operatorTrackId == null ? null : persons.find((person) => person.track_id === operatorTrackId) ?? null;
  const samMask = rawFrame.sam3?.mask ?? null;
  const samBbox = Array.isArray(samMask?.bbox_xyxy) ? roundArray(samMask.bbox_xyxy, 2) : null;
  const timestampMs = Date.parse(rawFrame.timestamp_wall_utc);

  return {
    frameId: rawFrame.frame_id ?? null,
    zedFrameIndex: rawFrame.zed_frame_index ?? null,
    timeS:
      Number.isFinite(timestampMs) && Number.isFinite(firstTimestampMs)
        ? roundNumber((timestampMs - firstTimestampMs) / 1000, 3)
        : frameIndex / 30,
    gesture: gestureState.last_gesture ?? null,
    rawGesture: gestureState.last_raw_gesture ?? null,
    controlType: gestureState.last_control_type ?? null,
    operatorDetected: Boolean(gestureState.operator?.detected),
    operatorTrackId,
    personsCount: persons.length,
    cargoDetected: Boolean(rawFrame.cargo?.detected),
    samBox: samBbox,
    samBoxCentroid: centroidFromBbox(samBbox),
    samBoxAreaPx: samMask?.area_px ?? null,
    operatorBox: Array.isArray(operatorPerson?.bbox_xyxy) ? roundArray(operatorPerson.bbox_xyxy, 2) : null,
  };
}

function createSessionEntry(sessionDirName, metadata) {
  return {
    sessionId: metadata?.session_id ?? sessionDirName,
    sessionBaseId: metadata?.session_base_id ?? sessionDirName,
    directoryName: sessionDirName,
    status: metadata?.status ?? "unknown",
    missionSuccess: metadata?.mission_success ?? null,
    startedAt: metadata?.started_at ?? null,
    updatedAt: metadata?.updated_at ?? null,
    stopReason: metadata?.stop_reason ?? null,
    trigger: metadata?.trigger ?? null,
    recordBeforeS: metadata?.record_before_s ?? null,
    fps: metadata?.fps ?? 30,
    resolution: metadata?.resolution ?? "HD720",
    depthMode: metadata?.depth_mode ?? null,
    frameCountSession: metadata?.frame_count_session ?? null,
    phases: {},
  };
}

function normalizePoseMatrix(matrix) {
  if (!Array.isArray(matrix) || matrix.length !== 4) {
    return null;
  }
  return matrix.map((row) => (Array.isArray(row) ? row.map((value) => Number(value)) : row));
}

function invertRigidPose(matrix) {
  const pose = normalizePoseMatrix(matrix);
  if (!pose) {
    return null;
  }

  const rotation = [
    [pose[0][0], pose[0][1], pose[0][2]],
    [pose[1][0], pose[1][1], pose[1][2]],
    [pose[2][0], pose[2][1], pose[2][2]],
  ];
  const translation = [pose[0][3], pose[1][3], pose[2][3]];
  const rotationT = [
    [rotation[0][0], rotation[1][0], rotation[2][0]],
    [rotation[0][1], rotation[1][1], rotation[2][1]],
    [rotation[0][2], rotation[1][2], rotation[2][2]],
  ];
  const invTranslation = [
    -(rotationT[0][0] * translation[0] + rotationT[0][1] * translation[1] + rotationT[0][2] * translation[2]),
    -(rotationT[1][0] * translation[0] + rotationT[1][1] * translation[1] + rotationT[1][2] * translation[2]),
    -(rotationT[2][0] * translation[0] + rotationT[2][1] * translation[1] + rotationT[2][2] * translation[2]),
  ];

  return [
    [rotationT[0][0], rotationT[0][1], rotationT[0][2], invTranslation[0]],
    [rotationT[1][0], rotationT[1][1], rotationT[1][2], invTranslation[1]],
    [rotationT[2][0], rotationT[2][1], rotationT[2][2], invTranslation[2]],
    [0, 0, 0, 1],
  ];
}

function applyPose(matrix, point) {
  if (!matrix) {
    return [...point];
  }
  return [
    matrix[0][0] * point[0] + matrix[0][1] * point[1] + matrix[0][2] * point[2] + matrix[0][3],
    matrix[1][0] * point[0] + matrix[1][1] * point[1] + matrix[1][2] * point[2] + matrix[1][3],
    matrix[2][0] * point[0] + matrix[2][1] * point[1] + matrix[2][2] * point[2] + matrix[2][3],
  ];
}

function unprojectPixel(u, v, depthM, intrinsics) {
  return [
    ((u - intrinsics.cx) * depthM) / intrinsics.fx,
    ((v - intrinsics.cy) * depthM) / intrinsics.fy,
    depthM,
  ];
}

function normalizeVec3(vector) {
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  if (length < 1e-9) {
    return [0, 0, 1];
  }
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function parseNpyFloat32(buffer) {
  const magic = buffer.subarray(0, 6).toString("latin1");
  if (magic !== "\x93NUMPY") {
    throw new Error("Unsupported NPY file: missing magic header.");
  }

  const major = buffer[6];
  const headerLength = major === 1 ? buffer.readUInt16LE(8) : buffer.readUInt32LE(8);
  const headerOffset = major === 1 ? 10 : 12;
  const header = buffer.subarray(headerOffset, headerOffset + headerLength).toString("latin1").trim();

  const descrMatch = /'descr':\s*'([^']+)'/.exec(header);
  const fortranMatch = /'fortran_order':\s*(True|False)/.exec(header);
  const shapeMatch = /'shape':\s*\(([^)]*)\)/.exec(header);

  if (!descrMatch || !fortranMatch || !shapeMatch) {
    throw new Error("Unsupported NPY header structure.");
  }
  if (descrMatch[1] !== "<f4") {
    throw new Error(`Unsupported NPY dtype ${descrMatch[1]}; expected <f4.`);
  }
  if (fortranMatch[1] !== "False") {
    throw new Error("Fortran-ordered NPY arrays are not supported.");
  }

  const shape = shapeMatch[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => Number(part));

  const count = shape.reduce((product, value) => product * value, 1);
  const dataOffset = headerOffset + headerLength;
  const data = new Float32Array(buffer.buffer, buffer.byteOffset + dataOffset, count);
  return { shape, data };
}

function averageDepthFrames(npy) {
  const shape = npy.shape;
  if (shape.length === 2) {
    return {
      frameCount: 1,
      height: shape[0],
      width: shape[1],
      meanDepth: Float32Array.from(npy.data),
    };
  }
  if (shape.length !== 3) {
    throw new Error(`Unsupported depth array shape ${JSON.stringify(shape)}.`);
  }

  const [frameCount, height, width] = shape;
  const pixelCount = height * width;
  const meanDepth = new Float32Array(pixelCount);
  const counts = new Uint16Array(pixelCount);

  for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
    const frameOffset = frameIndex * pixelCount;
    for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
      const value = npy.data[frameOffset + pixelIndex];
      if (Number.isFinite(value)) {
        meanDepth[pixelIndex] += value;
        counts[pixelIndex] += 1;
      }
    }
  }

  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    meanDepth[pixelIndex] = counts[pixelIndex] ? meanDepth[pixelIndex] / counts[pixelIndex] : Number.NaN;
  }

  return { frameCount, height, width, meanDepth };
}

function quantile(values, q) {
  if (!values.length) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return sorted[index];
}

function solve3x3(matrix, vector) {
  const augmented = matrix.map((row, index) => [...row, vector[index]]);
  for (let pivot = 0; pivot < 3; pivot += 1) {
    let maxRow = pivot;
    for (let row = pivot + 1; row < 3; row += 1) {
      if (Math.abs(augmented[row][pivot]) > Math.abs(augmented[maxRow][pivot])) {
        maxRow = row;
      }
    }
    if (Math.abs(augmented[maxRow][pivot]) < 1e-10) {
      return null;
    }
    if (maxRow !== pivot) {
      [augmented[pivot], augmented[maxRow]] = [augmented[maxRow], augmented[pivot]];
    }
    const pivotValue = augmented[pivot][pivot];
    for (let column = pivot; column < 4; column += 1) {
      augmented[pivot][column] /= pivotValue;
    }
    for (let row = 0; row < 3; row += 1) {
      if (row === pivot) {
        continue;
      }
      const factor = augmented[row][pivot];
      for (let column = pivot; column < 4; column += 1) {
        augmented[row][column] -= factor * augmented[pivot][column];
      }
    }
  }
  return augmented.map((row) => row[3]);
}

function fitGroundPlane(points) {
  if (!points.length) {
    return null;
  }

  const zThreshold = quantile(
    points
      .map((point) => point[2])
      .filter((value) => Number.isFinite(value)),
    0.35,
  );
  const selected = points.filter((point) => Number.isFinite(point[2]) && point[2] <= zThreshold);
  if (selected.length < 3) {
    return null;
  }

  const ata = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const atb = [0, 0, 0];

  for (const point of selected) {
    const [x, y, z] = point;
    ata[0][0] += x * x;
    ata[0][1] += x * y;
    ata[0][2] += x;
    ata[1][0] += x * y;
    ata[1][1] += y * y;
    ata[1][2] += y;
    ata[2][0] += x;
    ata[2][1] += y;
    ata[2][2] += 1;

    atb[0] += x * z;
    atb[1] += y * z;
    atb[2] += z;
  }

  const coefficients = solve3x3(ata, atb);
  if (!coefficients) {
    return null;
  }

  const [a, b, c] = coefficients;
  let residualSquared = 0;
  let maxResidual = 0;
  for (const point of selected) {
    const predicted = a * point[0] + b * point[1] + c;
    const residual = point[2] - predicted;
    residualSquared += residual * residual;
    maxResidual = Math.max(maxResidual, Math.abs(residual));
  }

  return {
    model: "z = a*x + b*y + c",
    coefficients: [roundNumber(a, 6), roundNumber(b, 6), roundNumber(c, 6)],
    point: [0, 0, roundNumber(c, 6)],
    normal: roundArray(normalizeVec3([-a, -b, 1]), 6),
    sampleCount: selected.length,
    zThreshold: roundNumber(zThreshold, 6),
    residualStd: roundNumber(Math.sqrt(residualSquared / selected.length), 6),
    residualMaxAbs: roundNumber(maxResidual, 6),
    source: "static_scene_fit",
  };
}

function computeBounds(points) {
  if (!points.length) {
    return null;
  }
  const mins = [...points[0]];
  const maxs = [...points[0]];
  for (const point of points) {
    for (let axis = 0; axis < 3; axis += 1) {
      mins[axis] = Math.min(mins[axis], point[axis]);
      maxs[axis] = Math.max(maxs[axis], point[axis]);
    }
  }
  return {
    min: roundArray(mins, 4),
    max: roundArray(maxs, 4),
  };
}

async function buildStaticSceneCache(source) {
  if (!source?.rawDepthPath || !source?.sourceFramesPath) {
    return null;
  }

  const rawDepthFullPath = path.join(REPO_ROOT, source.rawDepthPath);
  const sourceFramesFullPath = path.join(REPO_ROOT, source.sourceFramesPath);
  const npy = parseNpyFloat32(await fsp.readFile(rawDepthFullPath));
  const averagedDepth = averageDepthFrames(npy);
  const referenceFrame = readFirstJsonlObject(sourceFramesFullPath);
  const tagOriginPoseCamera = normalizePoseMatrix(referenceFrame?.tag36?.origin_pose_camera);
  const cameraToWorldPose = invertRigidPose(tagOriginPoseCamera);

  const intrinsics = {
    ...DEFAULT_INTRINSICS,
    width: averagedDepth.width,
    height: averagedDepth.height,
    cx: roundNumber(averagedDepth.width / 2, 3),
    cy: roundNumber(averagedDepth.height / 2, 3),
  };

  const worldPoints = [];
  const worldPointCloud = [];
  let depthMin = Number.POSITIVE_INFINITY;
  let depthMax = Number.NEGATIVE_INFINITY;
  let depthSum = 0;
  let depthCount = 0;

  for (let v = 0; v < averagedDepth.height; v += STATIC_SCENE_POINT_STEP) {
    for (let u = 0; u < averagedDepth.width; u += STATIC_SCENE_POINT_STEP) {
      const depthM = averagedDepth.meanDepth[v * averagedDepth.width + u];
      if (!Number.isFinite(depthM)) {
        continue;
      }
      depthMin = Math.min(depthMin, depthM);
      depthMax = Math.max(depthMax, depthM);
      depthSum += depthM;
      depthCount += 1;

      const cameraPoint = unprojectPixel(u, v, depthM, intrinsics);
      const worldPoint = applyPose(cameraToWorldPose, cameraPoint);
      worldPointCloud.push(roundArray(worldPoint, 4));

      if (
        v >= Math.floor(averagedDepth.height * 0.69) &&
        u >= Math.floor(averagedDepth.width * 0.1) &&
        u <= Math.floor(averagedDepth.width * 0.77)
      ) {
        worldPoints.push(worldPoint);
      }
    }
  }

  const groundPlane = fitGroundPlane(worldPoints);
  const staticScene = {
    referenceSessionId: source.sessionId,
    referencePhase: source.phase,
    sourceRawDepthPath: source.rawDepthPath,
    sourceFramesPath: source.sourceFramesPath,
    frameCountAveraged: averagedDepth.frameCount,
    width: averagedDepth.width,
    height: averagedDepth.height,
    intrinsics,
    tagOriginPoseCamera,
    cameraToWorldPose,
    groundPlane,
    depthStats: {
      min: roundNumber(depthMin, 6),
      max: roundNumber(depthMax, 6),
      mean: roundNumber(depthCount ? depthSum / depthCount : Number.NaN, 6),
      sampleCount: depthCount,
    },
    pointCloud: {
      step: STATIC_SCENE_POINT_STEP,
      pointCount: worldPointCloud.length,
      bounds: computeBounds(worldPointCloud),
      points: worldPointCloud,
    },
    notes: [
      "Static scene point cloud built from averaged ZED prebuffer depth exported in prebuffer_depth.npy.",
      "Ground plane is fitted from the lower scene subset and used for metric box/operator ground intersections.",
    ],
  };

  const staticSceneCachePath = path.join(CACHE_ROOT, STATIC_SCENE_CACHE_NAME);
  await fsp.writeFile(staticSceneCachePath, JSON.stringify(staticScene));

  return {
    cachePath: toPosixRelativePath(REPO_ROOT, staticSceneCachePath),
    referenceSessionId: source.sessionId,
    referencePhase: source.phase,
    pointCount: worldPointCloud.length,
    groundPlane,
    sourceRawDepthPath: source.rawDepthPath,
  };
}

async function buildPhaseCache(sessionDirPath, sessionEntry, phaseName) {
  const framesPath = path.join(sessionDirPath, `${phaseName}.frames.jsonl`);
  if (!(await fileExists(framesPath))) {
    return null;
  }

  const rgbVideoPath = path.join(sessionDirPath, `${phaseName}.mp4`);
  const depthVideoPath = path.join(sessionDirPath, `${phaseName}_depth.mp4`);
  const svoPath = path.join(sessionDirPath, `${phaseName}.svo2`);
  const rawDepthPath = path.join(sessionDirPath, `${phaseName}_depth.npy`);

  const framesBuffer = await fsp.readFile(framesPath);
  const lineRanges = splitJsonlBuffer(framesBuffer);
  const summary = [];
  const gestureCounts = {};
  let firstTimestampMs = null;
  let width = DEFAULT_INTRINSICS.width;
  let height = DEFAULT_INTRINSICS.height;
  let cargoFrameCount = 0;
  let operatorDetectedFrameCount = 0;

  for (let index = 0; index < lineRanges.length; index += 1) {
    const [start, end] = lineRanges[index];
    const line = framesBuffer.subarray(start, end).toString("utf8");
    if (!line.trim()) {
      continue;
    }

    const rawFrame = JSON.parse(line);
    if (firstTimestampMs == null) {
      firstTimestampMs = Date.parse(rawFrame.timestamp_wall_utc);
      width = rawFrame.image?.width ?? width;
      height = rawFrame.image?.height ?? height;
    }

    const frameSummary = summarizeFrame(rawFrame, summary.length, firstTimestampMs);
    summary.push(frameSummary);

    if (frameSummary.gesture) {
      gestureCounts[frameSummary.gesture] = (gestureCounts[frameSummary.gesture] ?? 0) + 1;
    }
    if (frameSummary.cargoDetected) {
      cargoFrameCount += 1;
    }
    if (frameSummary.operatorDetected) {
      operatorDetectedFrameCount += 1;
    }
  }

  const intrinsics = {
    ...DEFAULT_INTRINSICS,
    width,
    height,
    cx: roundNumber(width / 2, 3),
    cy: roundNumber(height / 2, 3),
  };

  const rgbVideoRelativePath = (await fileExists(rgbVideoPath)) ? toPosixRelativePath(REPO_ROOT, rgbVideoPath) : null;
  const depthVideoRelativePath = (await fileExists(depthVideoPath))
    ? toPosixRelativePath(REPO_ROOT, depthVideoPath)
    : null;
  const browserRgbVideoFullPath = rgbVideoRelativePath
    ? browserMediaFullPathForSource(REPO_ROOT, rgbVideoPath)
    : null;
  const browserDepthVideoFullPath = depthVideoRelativePath
    ? browserMediaFullPathForSource(REPO_ROOT, depthVideoPath)
    : null;
  const browserRgbVideoPath =
    browserRgbVideoFullPath && (await fileExists(browserRgbVideoFullPath))
      ? toPosixRelativePath(REPO_ROOT, browserRgbVideoFullPath)
      : null;
  const browserDepthVideoPath =
    browserDepthVideoFullPath && (await fileExists(browserDepthVideoFullPath))
      ? toPosixRelativePath(REPO_ROOT, browserDepthVideoFullPath)
      : null;

  const phaseCache = {
    sessionId: sessionEntry.sessionId,
    phase: phaseName,
    sourceFramesPath: toPosixRelativePath(REPO_ROOT, framesPath),
    rgbVideoPath: rgbVideoRelativePath,
    depthVideoPath: depthVideoRelativePath,
    preferredRgbVideoPath: browserRgbVideoPath ?? rgbVideoRelativePath,
    preferredDepthVideoPath: browserDepthVideoPath ?? depthVideoRelativePath,
    browserRgbVideoPath,
    browserDepthVideoPath,
    svoPath: (await fileExists(svoPath)) ? toPosixRelativePath(REPO_ROOT, svoPath) : null,
    rawDepthPath: (await fileExists(rawDepthPath)) ? toPosixRelativePath(REPO_ROOT, rawDepthPath) : null,
    frameCount: summary.length,
    width,
    height,
    fps: sessionEntry.fps ?? 30,
    intrinsics,
    gestureCounts,
    cargoFrameCount,
    operatorDetectedFrameCount,
    notes: [
      "3D skeleton depth is still inferred from the exported depth video for dynamic actors.",
      "Static scene geometry and ground plane come from the shared averaged ZED prebuffer depth reference when available.",
      "Camera intrinsics default to an HD720 ZED-like pinhole model and can be tuned in the viewer.",
      "When available, the browser viewer prefers precomputed WebM copies mirrored under tdb_recordings_mp4s+depth/browser_media.",
    ],
    lineRanges: lineRanges.flat(),
    summary,
  };

  const cacheFilePath = path.join(CACHE_SESSIONS_ROOT, `${sessionEntry.sessionId}.${phaseName}.json`);
  await fsp.writeFile(cacheFilePath, JSON.stringify(phaseCache));

  return {
    phase: phaseName,
    frameCount: summary.length,
    width,
    height,
    fps: sessionEntry.fps ?? 30,
    rgbVideoPath: phaseCache.rgbVideoPath,
    depthVideoPath: phaseCache.depthVideoPath,
    preferredRgbVideoPath: phaseCache.preferredRgbVideoPath,
    preferredDepthVideoPath: phaseCache.preferredDepthVideoPath,
    browserRgbVideoPath: phaseCache.browserRgbVideoPath,
    browserDepthVideoPath: phaseCache.browserDepthVideoPath,
    sourceFramesPath: phaseCache.sourceFramesPath,
    rawDepthPath: phaseCache.rawDepthPath,
    cachePath: toPosixRelativePath(REPO_ROOT, cacheFilePath),
    cargoFrameCount,
    operatorDetectedFrameCount,
    gestureCounts,
  };
}

export async function buildCache() {
  await fsp.mkdir(CACHE_SESSIONS_ROOT, { recursive: true });

  const dirEntries = await fsp.readdir(SESSION_ROOT, { withFileTypes: true });
  const sessionDirs = dirEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();

  const manifest = {
    generatedAt: new Date().toISOString(),
    sourceRoot: toPosixRelativePath(REPO_ROOT, SESSION_ROOT),
    sessionCount: sessionDirs.length,
    defaultIntrinsics: DEFAULT_INTRINSICS,
    staticScene: null,
    sessions: [],
  };

  let staticSceneSource = null;

  for (const sessionDirName of sessionDirs) {
    const sessionDirPath = path.join(SESSION_ROOT, sessionDirName);
    const sessionMetadata = readJson(path.join(sessionDirPath, "session.json"), null);
    const sessionEntry = createSessionEntry(sessionDirName, sessionMetadata);

    for (const phaseName of PHASES) {
      const phaseEntry = await buildPhaseCache(sessionDirPath, sessionEntry, phaseName);
      if (phaseEntry) {
        sessionEntry.phases[phaseName] = phaseEntry;
        if (!staticSceneSource && phaseEntry.rawDepthPath) {
          staticSceneSource = {
            sessionId: sessionEntry.sessionId,
            phase: phaseName,
            rawDepthPath: phaseEntry.rawDepthPath,
            sourceFramesPath: phaseEntry.sourceFramesPath,
          };
        }
      }
    }

    manifest.sessions.push(sessionEntry);
  }

  if (staticSceneSource) {
    manifest.staticScene = await buildStaticSceneCache(staticSceneSource);
  }

  await fsp.writeFile(path.join(CACHE_ROOT, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

async function main() {
  const manifest = await buildCache();
  console.log(
    `Built session viewer cache for ${manifest.sessionCount} sessions at ${path.join(CACHE_ROOT, "manifest.json")}`,
  );
}

if (process.argv[1] === __filename) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
