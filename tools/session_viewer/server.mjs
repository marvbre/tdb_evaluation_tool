import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { browserMediaFullPathForSource, toPosixRelativePath } from "./browser_media_paths.mjs";
import { buildCache } from "./build_cache.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TOOL_ROOT = __dirname;
const REPO_ROOT = path.resolve(TOOL_ROOT, "..", "..");
const CACHE_ROOT = path.join(TOOL_ROOT, "cache");
const PUBLIC_ROOT = path.join(TOOL_ROOT, "public");
const TRANSCODE_SCRIPT = path.join(TOOL_ROOT, "transcode_video.py");
const PYTHON_CANDIDATES = [
  process.env.FLYPOSE_PYTHON,
  "C:\\opt\\anaconda3\\envs\\flypose\\python.exe",
].filter(Boolean);

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webm": "video/webm",
};

const state = {
  manifest: null,
  phaseCache: new Map(),
  staticSceneCache: null,
  sourceBuffers: new Map(),
  transcodePromises: new Map(),
};

function parseArgs(argv) {
  const args = {
    port: 8765,
    rebuild: false,
  };

  for (let index = 2; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--rebuild") {
      args.rebuild = true;
      continue;
    }
    if (value === "--port") {
      const nextValue = Number(argv[index + 1]);
      if (Number.isFinite(nextValue) && nextValue > 0) {
        args.port = nextValue;
        index += 1;
      }
    }
  }

  return args;
}

function jsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": MIME_TYPES[".json"],
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function textResponse(res, statusCode, body) {
  res.writeHead(statusCode, {
    "Content-Type": MIME_TYPES[".txt"],
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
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

function centroidFromBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) {
    return null;
  }
  return [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];
}

function sanitizePoints(points) {
  if (!Array.isArray(points)) {
    return null;
  }
  return points.map((point) =>
    Array.isArray(point)
      ? point.map((value) => (Number.isFinite(Number(value)) ? Number(value) : null))
      : point,
  );
}

function createFramePayload(rawFrame, frameIndex) {
  const gestureState = rawFrame.gesture_state ?? {};
  const persons = Array.isArray(gestureState.persons) ? gestureState.persons : [];
  const operatorTrackId = gestureState.operator?.track_id ?? null;
  const tagOriginPoseCamera = normalizePoseMatrix(rawFrame.tag36?.origin_pose_camera);
  const cameraToWorldPose = invertRigidPose(tagOriginPoseCamera);
  const samMask = rawFrame.sam3?.mask ?? null;
  const samBox = Array.isArray(samMask?.bbox_xyxy) ? samMask.bbox_xyxy.map(Number) : null;

  return {
    frameIndex,
    frameId: rawFrame.frame_id ?? null,
    zedFrameIndex: rawFrame.zed_frame_index ?? null,
    timestampWallUtc: rawFrame.timestamp_wall_utc ?? null,
    image: rawFrame.image ?? null,
    gestureState: {
      lastGesture: gestureState.last_gesture ?? null,
      lastRawGesture: gestureState.last_raw_gesture ?? null,
      lastControlType: gestureState.last_control_type ?? null,
      pointDetectionFrames: gestureState.point_detection_frames ?? null,
      operatorDetected: Boolean(gestureState.operator?.detected),
      operatorTrackId,
    },
    box2d: {
      present: Boolean(samMask?.present),
      areaPx: samMask?.area_px ?? null,
      bboxXYXY: samBox,
      centroidXY: centroidFromBbox(samBox),
    },
    world: {
      frame: tagOriginPoseCamera ? "tag36" : "camera",
      tagOriginPoseCamera,
      cameraToWorldPose,
    },
    cargo: {
      detected: Boolean(rawFrame.cargo?.detected),
      cameraPose: normalizePoseMatrix(rawFrame.cargo?.camera_pose),
      tag36RelativePose: normalizePoseMatrix(rawFrame.cargo?.tag36_relative_pose),
    },
    persons: persons.map((person) => ({
      trackId: person.track_id ?? null,
      isOperator: Boolean(person.is_operator) || person.track_id === operatorTrackId,
      bboxXYXY: Array.isArray(person.bbox_xyxy) ? person.bbox_xyxy.map(Number) : null,
      gesture: person.gesture ?? null,
      rawGesture: person.raw_gesture ?? null,
      skeleton2d: sanitizePoints(person.kapao_pose),
      denseSkeleton2d: sanitizePoints(person.rtmw_keypoints_2d),
    })),
    uav: rawFrame.uav ?? null,
    svo: rawFrame.svo ?? null,
  };
}

async function ensureManifest(rebuild = false) {
  const manifestPath = path.join(CACHE_ROOT, "manifest.json");
  if (rebuild || !fs.existsSync(manifestPath)) {
    state.phaseCache.clear();
    state.staticSceneCache = null;
    state.sourceBuffers.clear();
    state.manifest = await buildCache();
    return state.manifest;
  }

  if (!state.manifest) {
    state.manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
  }

  return state.manifest;
}

function getSession(sessionId) {
  return state.manifest?.sessions?.find((session) => session.sessionId === sessionId) ?? null;
}

async function getPhaseCache(sessionId, phase) {
  const cacheKey = `${sessionId}:${phase}`;
  if (state.phaseCache.has(cacheKey)) {
    return state.phaseCache.get(cacheKey);
  }

  const sessionEntry = getSession(sessionId);
  const phaseEntry = sessionEntry?.phases?.[phase];
  if (!phaseEntry?.cachePath) {
    return null;
  }

  const fullCachePath = path.join(REPO_ROOT, phaseEntry.cachePath);
  const cache = JSON.parse(await fsp.readFile(fullCachePath, "utf8"));
  state.phaseCache.set(cacheKey, cache);
  return cache;
}

async function getStaticSceneCache() {
  if (state.staticSceneCache) {
    return state.staticSceneCache;
  }
  const cachePath = state.manifest?.staticScene?.cachePath;
  if (!cachePath) {
    return null;
  }
  const fullCachePath = path.join(REPO_ROOT, cachePath);
  state.staticSceneCache = JSON.parse(await fsp.readFile(fullCachePath, "utf8"));
  return state.staticSceneCache;
}

async function getSourceBuffer(relativePath) {
  if (state.sourceBuffers.has(relativePath)) {
    return state.sourceBuffers.get(relativePath);
  }

  const fullPath = path.join(REPO_ROOT, relativePath);
  const buffer = await fsp.readFile(fullPath);
  state.sourceBuffers.set(relativePath, buffer);
  return buffer;
}

function getMimeType(targetPath) {
  return MIME_TYPES[path.extname(targetPath).toLowerCase()] ?? "application/octet-stream";
}

function safeResolveUnder(rootPath, relativePath) {
  const fullPath = path.resolve(rootPath, relativePath);
  if (!fullPath.startsWith(rootPath)) {
    return null;
  }
  return fullPath;
}

function parseRange(rangeHeader, size) {
  if (!rangeHeader) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2])) {
    return "invalid";
  }

  let start = null;
  let end = null;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return "invalid";
    }
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return "invalid";
    }
    if (start < 0 || start >= size || end < start) {
      return "invalid";
    }
    end = Math.min(end, size - 1);
  }

  return { start, end };
}

async function resolvePythonExecutable() {
  for (const candidate of PYTHON_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function runTranscode(pythonExe, sourceFullPath, outputFullPath) {
  await fsp.mkdir(path.dirname(outputFullPath), { recursive: true });

  await new Promise((resolve, reject) => {
    const child = spawn(
      pythonExe,
      [TRANSCODE_SCRIPT, "--source", sourceFullPath, "--output", outputFullPath, "--codec", "VP80"],
      {
        cwd: TOOL_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 && fs.existsSync(outputFullPath)) {
        resolve();
        return;
      }
      reject(
        new Error(
          `Browser media transcode failed (${code ?? "unknown"}).\n${stdout.trim()}\n${stderr.trim()}`.trim(),
        ),
      );
    });
  });
}

async function ensureBrowserMedia(relativePath) {
  const sourceFullPath = safeResolveUnder(REPO_ROOT, relativePath);
  if (!sourceFullPath || !fs.existsSync(sourceFullPath)) {
    throw new Error(`Media file not found: ${relativePath}`);
  }

  const sourceExt = path.extname(sourceFullPath).toLowerCase();
  if (sourceExt === ".webm") {
    return {
      mediaPath: relativePath,
      mode: "original_webm",
      modeLabel: "original webm",
      sourcePath: relativePath,
    };
  }

  if (sourceExt !== ".mp4") {
    return {
      mediaPath: relativePath,
      mode: "original_media",
      modeLabel: "original media",
      sourcePath: relativePath,
    };
  }

  const targetFullPath = browserMediaFullPathForSource(REPO_ROOT, sourceFullPath);
  const targetRelativePath = toPosixRelativePath(REPO_ROOT, targetFullPath);
  if (fs.existsSync(targetFullPath)) {
    return {
      mediaPath: targetRelativePath,
      mode: "precomputed_webm",
      modeLabel: "cached webm",
      sourcePath: relativePath,
    };
  }

  const pythonExe = await resolvePythonExecutable();
  if (!pythonExe) {
    throw new Error(
      "Could not find a Python interpreter for browser fallback. Set FLYPOSE_PYTHON or install C:\\opt\\anaconda3\\envs\\flypose\\python.exe.",
    );
  }

  if (!state.transcodePromises.has(targetRelativePath)) {
    const promise = runTranscode(pythonExe, sourceFullPath, targetFullPath).finally(() => {
      state.transcodePromises.delete(targetRelativePath);
    });
    state.transcodePromises.set(targetRelativePath, promise);
  }

  await state.transcodePromises.get(targetRelativePath);
  return {
    mediaPath: targetRelativePath,
    mode: "transcoded_webm",
    modeLabel: "generated webm",
    sourcePath: relativePath,
  };
}

function serveFile(req, res, fullPath) {
  const stat = fs.statSync(fullPath);
  const mimeType = getMimeType(fullPath);
  const range = parseRange(req.headers.range, stat.size);
  const baseHeaders = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Type": mimeType,
  };

  if (range === "invalid") {
    res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
    res.end();
    return;
  }

  if (!range) {
    res.writeHead(200, {
      ...baseHeaders,
      "Content-Length": stat.size,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(fullPath).pipe(res);
    return;
  }

  res.writeHead(206, {
    ...baseHeaders,
    "Content-Length": range.end - range.start + 1,
    "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(fullPath, { start: range.start, end: range.end }).pipe(res);
}

async function handleApiRequest(req, res, url) {
  if (url.pathname === "/api/manifest") {
    const manifest = await ensureManifest(false);
    jsonResponse(res, 200, manifest);
    return true;
  }

  if (url.pathname === "/api/rebuild") {
    const manifest = await ensureManifest(true);
    jsonResponse(res, 200, manifest);
    return true;
  }

  if (url.pathname === "/api/session") {
    const sessionId = url.searchParams.get("sessionId");
    const phase = url.searchParams.get("phase");
    if (!sessionId || !phase) {
      jsonResponse(res, 400, { error: "Missing sessionId or phase." });
      return true;
    }

    await ensureManifest(false);
    const sessionEntry = getSession(sessionId);
    const phaseCache = await getPhaseCache(sessionId, phase);
    if (!sessionEntry || !phaseCache) {
      jsonResponse(res, 404, { error: "Session or phase not found." });
      return true;
    }

    jsonResponse(res, 200, {
      session: sessionEntry,
      phase: {
        phase: phaseCache.phase,
        frameCount: phaseCache.frameCount,
        width: phaseCache.width,
        height: phaseCache.height,
        fps: phaseCache.fps,
        intrinsics: phaseCache.intrinsics,
        notes: phaseCache.notes,
        rgbVideoPath: phaseCache.rgbVideoPath,
        depthVideoPath: phaseCache.depthVideoPath,
        preferredRgbVideoPath: phaseCache.preferredRgbVideoPath,
        preferredDepthVideoPath: phaseCache.preferredDepthVideoPath,
        browserRgbVideoPath: phaseCache.browserRgbVideoPath,
        browserDepthVideoPath: phaseCache.browserDepthVideoPath,
        rawDepthPath: phaseCache.rawDepthPath,
        summary: phaseCache.summary,
      },
    });
    return true;
  }

  if (url.pathname === "/api/static-scene") {
    await ensureManifest(false);
    const staticSceneCache = await getStaticSceneCache();
    if (!staticSceneCache) {
      jsonResponse(res, 404, { error: "Static scene cache not available." });
      return true;
    }
    jsonResponse(res, 200, staticSceneCache);
    return true;
  }

  if (url.pathname === "/api/browser-media") {
    const relativePath = url.searchParams.get("relativePath");
    if (!relativePath) {
      jsonResponse(res, 400, { error: "Missing relativePath." });
      return true;
    }

    const payload = await ensureBrowserMedia(relativePath);
    jsonResponse(res, 200, payload);
    return true;
  }

  if (url.pathname === "/api/frame") {
    const sessionId = url.searchParams.get("sessionId");
    const phase = url.searchParams.get("phase");
    const index = Number(url.searchParams.get("index"));

    if (!sessionId || !phase || !Number.isInteger(index)) {
      jsonResponse(res, 400, { error: "Missing or invalid sessionId, phase, or index." });
      return true;
    }

    await ensureManifest(false);
    const phaseCache = await getPhaseCache(sessionId, phase);
    if (!phaseCache) {
      jsonResponse(res, 404, { error: "Phase not found." });
      return true;
    }

    if (index < 0 || index >= phaseCache.frameCount) {
      jsonResponse(res, 400, { error: "Frame index out of range." });
      return true;
    }

    const ranges = phaseCache.lineRanges;
    const start = ranges[index * 2];
    const end = ranges[index * 2 + 1];
    const sourceBuffer = await getSourceBuffer(phaseCache.sourceFramesPath);
    const rawFrame = JSON.parse(sourceBuffer.subarray(start, end).toString("utf8"));
    jsonResponse(res, 200, createFramePayload(rawFrame, index));
    return true;
  }

  return false;
}

async function requestListener(req, res) {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (await handleApiRequest(req, res, url)) {
      return;
    }

    if (url.pathname.startsWith("/media/")) {
      const relativePath = decodeURIComponent(url.pathname.slice("/media/".length));
      const fullPath = safeResolveUnder(REPO_ROOT, relativePath);
      if (!fullPath || !fs.existsSync(fullPath)) {
        textResponse(res, 404, "Media file not found.");
        return;
      }
      serveFile(req, res, fullPath);
      return;
    }

    const staticRelativePath =
      url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const staticPath = safeResolveUnder(PUBLIC_ROOT, staticRelativePath);
    if (!staticPath || !fs.existsSync(staticPath)) {
      textResponse(res, 404, "Not found.");
      return;
    }
    serveFile(req, res, staticPath);
  } catch (error) {
    console.error(error);
    textResponse(res, 500, String(error?.stack ?? error));
  }
}

async function main() {
  const args = parseArgs(process.argv);
  await ensureManifest(args.rebuild);

  const server = http.createServer(requestListener);
  server.listen(args.port, "127.0.0.1", () => {
    console.log(`Session viewer ready on http://127.0.0.1:${args.port}`);
  });
}

if (process.argv[1] === __filename) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
