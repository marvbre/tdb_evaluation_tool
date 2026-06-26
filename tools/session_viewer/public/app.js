const SKELETON_EDGES = [
  [0, 1],
  [0, 2],
  [1, 3],
  [2, 4],
  [5, 6],
  [5, 7],
  [7, 9],
  [6, 8],
  [8, 10],
  [5, 11],
  [6, 12],
  [11, 12],
  [11, 13],
  [13, 15],
  [12, 14],
  [14, 16],
];

const GESTURE_COLORS = {
  Greet: "#7bc8ff",
  Neutral: "#95aaa5",
  Point: "#f6c45c",
  Proxy: "#90f3c8",
  Stop: "#ff7b72",
};

const state = {
  manifest: null,
  staticScene: null,
  session: null,
  phase: null,
  summary: [],
  currentFrameIndex: 0,
  currentFrame: null,
  lastFetchedFrameIndex: -1,
  lastFetchedAtMs: 0,
  frameRequestController: null,
  notes: [],
  playbackRaf: 0,
  view: {
    yaw: -1.45,
    pitch: 0.52,
    distance: 9,
    target: [0, 0, 0.8],
  },
  pointer: {
    active: false,
    lastX: 0,
    lastY: 0,
  },
  tuning: {
    depthNear: 1.0,
    depthFar: 8.0,
    fx: 700,
    fy: 700,
    pointStep: 12,
    invertDepth: true,
    showPointCloud: true,
    showSkeleton3d: true,
  },
  derived: {
    boxWorld: null,
    operatorWorld: null,
    operatorToBoxDistanceM: null,
  },
};

const elements = {
  sessionSelect: document.querySelector("#session-select"),
  phaseSelect: document.querySelector("#phase-select"),
  gestureFilter: document.querySelector("#gesture-filter"),
  playPauseButton: document.querySelector("#play-pause-button"),
  frameBackButton: document.querySelector("#frame-back-button"),
  frameForwardButton: document.querySelector("#frame-forward-button"),
  rebuildCacheButton: document.querySelector("#rebuild-cache-button"),
  frameSlider: document.querySelector("#frame-slider"),
  frameReadout: document.querySelector("#frame-readout"),
  timeReadout: document.querySelector("#time-readout"),
  timelineCanvas: document.querySelector("#timeline-canvas"),
  rgbVideo: document.querySelector("#rgb-video"),
  depthVideo: document.querySelector("#depth-video"),
  rgbOverlay: document.querySelector("#rgb-overlay"),
  depthOverlay: document.querySelector("#depth-overlay"),
  rgbStatus: document.querySelector("#rgb-status"),
  depthStatus: document.querySelector("#depth-status"),
  viewer3dCanvas: document.querySelector("#viewer3d-canvas"),
  worldFrameReadout: document.querySelector("#world-frame-readout"),
  frameInfo: document.querySelector("#frame-info"),
  sessionInfo: document.querySelector("#session-info"),
  notesList: document.querySelector("#notes-list"),
  rgbSampleCanvas: document.querySelector("#rgb-sample-canvas"),
  depthSampleCanvas: document.querySelector("#depth-sample-canvas"),
  depthNearInput: document.querySelector("#depth-near-input"),
  depthFarInput: document.querySelector("#depth-far-input"),
  fxInput: document.querySelector("#fx-input"),
  fyInput: document.querySelector("#fy-input"),
  pointStepInput: document.querySelector("#point-step-input"),
  depthInvertInput: document.querySelector("#depth-invert-input"),
  pointcloudToggleInput: document.querySelector("#pointcloud-toggle-input"),
  skeleton3dToggleInput: document.querySelector("#skeleton3d-toggle-input"),
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function mediaUrl(relativePath) {
  if (!relativePath) {
    return "";
  }
  return `/media/${relativePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;
}

function gestureColor(gesture) {
  return GESTURE_COLORS[gesture] ?? "#d0d7de";
}

function resizeCanvasToDisplay(canvas) {
  const rect = canvas.getBoundingClientRect();
  const nextWidth = Math.max(1, Math.round(rect.width * window.devicePixelRatio));
  const nextHeight = Math.max(1, Math.round(rect.height * window.devicePixelRatio));
  if (canvas.width !== nextWidth || canvas.height !== nextHeight) {
    canvas.width = nextWidth;
    canvas.height = nextHeight;
  }
  return { width: nextWidth, height: nextHeight };
}

function ctx2d(canvas) {
  return canvas.getContext("2d");
}

function createOption(value, label) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  return option;
}

function setStatus(target, message) {
  target.textContent = message;
}

function formatNumber(value, digits = 2) {
  if (value == null || Number.isNaN(Number(value))) {
    return "n/a";
  }
  return Number(value).toFixed(digits);
}

function formatVec3(vector, digits = 2) {
  if (!Array.isArray(vector)) {
    return "n/a";
  }
  return vector.map((value) => formatNumber(value, digits)).join(", ");
}

function populateKeyValueList(target, rows) {
  target.replaceChildren();
  for (const [label, value] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    target.append(dt, dd);
  }
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }
  return response.json();
}

async function loadManifest() {
  state.manifest = await fetchJson("/api/manifest");
  elements.sessionSelect.replaceChildren();
  for (const session of state.manifest.sessions) {
    const successMarker = session.missionSuccess === true ? " [success]" : "";
    elements.sessionSelect.append(createOption(session.sessionId, `${session.sessionId}${successMarker}`));
  }
}

async function loadStaticScene() {
  if (!state.manifest?.staticScene?.cachePath) {
    state.staticScene = null;
    return;
  }
  try {
    state.staticScene = await fetchJson("/api/static-scene");
  } catch (error) {
    console.error(error);
    state.staticScene = null;
  }
}

function getSelectedGestureFilter() {
  return elements.gestureFilter.value;
}

function sessionPhaseNames(session) {
  return Object.keys(session?.phases ?? {});
}

function updatePhaseOptions(session, preferredPhase) {
  const availablePhases = sessionPhaseNames(session);
  elements.phaseSelect.replaceChildren();
  for (const phaseName of availablePhases) {
    elements.phaseSelect.append(createOption(phaseName, phaseName));
  }

  const nextPhase = preferredPhase && availablePhases.includes(preferredPhase) ? preferredPhase : availablePhases[0];
  if (nextPhase) {
    elements.phaseSelect.value = nextPhase;
  }
}

async function loadSessionAndPhase(sessionId, phaseName) {
  const payload = await fetchJson(
    `/api/session?sessionId=${encodeURIComponent(sessionId)}&phase=${encodeURIComponent(phaseName)}`,
  );
  state.session = payload.session;
  state.phase = payload.phase;
  state.summary = payload.phase.summary ?? [];
  state.notes = payload.phase.notes ?? [];
  state.currentFrame = null;
  state.currentFrameIndex = 0;
  state.lastFetchedFrameIndex = -1;
  state.derived.boxWorld = null;
  state.derived.operatorWorld = null;
  state.derived.operatorToBoxDistanceM = null;

  elements.frameSlider.max = String(Math.max(0, state.summary.length - 1));
  elements.frameSlider.value = "0";
  elements.depthNearInput.value = String(state.tuning.depthNear);
  elements.depthFarInput.value = String(state.tuning.depthFar);
  elements.fxInput.value = String(payload.phase.intrinsics?.fx ?? 700);
  elements.fyInput.value = String(payload.phase.intrinsics?.fy ?? 700);
  state.tuning.fx = Number(elements.fxInput.value);
  state.tuning.fy = Number(elements.fyInput.value);

  renderSessionInfo();
  renderNotes();
  renderTimeline();

  await Promise.all([
    loadVideo(
      elements.rgbVideo,
      {
        primaryPath: payload.phase.preferredRgbVideoPath ?? payload.phase.rgbVideoPath,
        sourcePath: payload.phase.rgbVideoPath,
      },
      elements.rgbStatus,
      "RGB video",
    ),
    loadVideo(
      elements.depthVideo,
      {
        primaryPath: payload.phase.preferredDepthVideoPath ?? payload.phase.depthVideoPath,
        sourcePath: payload.phase.depthVideoPath,
      },
      elements.depthStatus,
      "Depth video",
      true,
    ),
  ]);

  seekToFrame(0, { forceFetch: true, syncVideos: true });
}

function resetVideoElement(video) {
  video.pause();
  video.removeAttribute("src");
  video.load();
}

async function tryLoadVideo(video, targetUrl) {
  return new Promise((resolve) => {
    const cleanup = () => {
      video.onloadedmetadata = null;
      video.onerror = null;
    };

    video.onloadedmetadata = () => {
      cleanup();
      resolve({
        ok: true,
        width: video.videoWidth,
        height: video.videoHeight,
      });
    };
    video.onerror = () => {
      cleanup();
      resolve({ ok: false });
    };

    video.src = targetUrl;
    video.load();
  });
}

async function loadVideo(video, mediaPaths, statusElement, label, allowMissing = false) {
  resetVideoElement(video);
  const primaryPath = mediaPaths?.primaryPath ?? null;
  const sourcePath = mediaPaths?.sourcePath ?? primaryPath ?? null;

  if (!primaryPath) {
    statusElement.textContent = allowMissing ? `${label} missing for this phase` : `${label} unavailable`;
    return;
  }

  statusElement.textContent = `Loading ${label.toLowerCase()}...`;
  const directLoad = await tryLoadVideo(video, mediaUrl(primaryPath));
  if (directLoad.ok) {
    const modeLabel = primaryPath.toLowerCase().endsWith(".webm") ? " (cached webm)" : "";
    statusElement.textContent = `${label}: ${directLoad.width}x${directLoad.height}${modeLabel}`;
    return;
  }

  statusElement.textContent = `${label} codec unsupported, preparing browser copy...`;
  try {
    const browserMedia = await fetchJson(`/api/browser-media?relativePath=${encodeURIComponent(sourcePath)}`);
    resetVideoElement(video);
    const fallbackUrl = mediaUrl(browserMedia.mediaPath);
    const fallbackLoad = await tryLoadVideo(video, fallbackUrl);
    if (fallbackLoad.ok) {
      statusElement.textContent = `${label}: ${fallbackLoad.width}x${fallbackLoad.height} (${browserMedia.modeLabel})`;
      return;
    }
  } catch (error) {
    console.error(error);
  }

  statusElement.textContent = `${label} failed to load`;
}

function renderSessionInfo() {
  if (!state.session || !state.phase) {
    populateKeyValueList(elements.sessionInfo, []);
    return;
  }

  const phaseName = state.phase.phase;
  const phaseSummary = state.session.phases?.[phaseName];
  populateKeyValueList(elements.sessionInfo, [
    ["Session", state.session.sessionId],
    ["Status", state.session.status ?? "n/a"],
    ["Mission Success", String(state.session.missionSuccess)],
    ["Phase", phaseName],
    ["Frames", String(state.phase.frameCount ?? 0)],
    ["FPS", String(state.phase.fps ?? "n/a")],
    ["Resolution", `${state.phase.width} x ${state.phase.height}`],
    ["Stop Reason", state.session.stopReason ?? "n/a"],
    ["Trigger", state.session.trigger ?? "n/a"],
    ["Depth Mode", state.session.depthMode ?? "n/a"],
    ["Cargo Frames", String(phaseSummary?.cargoFrameCount ?? 0)],
    ["Static Scene", state.staticScene ? `${state.staticScene.pointCloud?.pointCount ?? 0} pts` : "none"],
  ]);
}

function renderNotes() {
  elements.notesList.replaceChildren();
  const combinedNotes = [...state.notes, ...(state.staticScene?.notes ?? [])];
  for (const note of combinedNotes) {
    const item = document.createElement("li");
    item.textContent = note;
    elements.notesList.append(item);
  }
}

function renderFrameInfo() {
  const summary = state.summary[state.currentFrameIndex] ?? null;
  const frame = state.currentFrame;
  const boxWorldLabel = state.derived.boxWorld
    ? `${formatVec3(state.derived.boxWorld.center, 2)} (${state.derived.boxWorld.source})`
    : "n/a";
  const operatorWorldLabel = state.derived.operatorWorld
    ? `${formatVec3(state.derived.operatorWorld.center, 2)} (${state.derived.operatorWorld.source})`
    : "n/a";

  populateKeyValueList(elements.frameInfo, [
    ["Frame", `${state.currentFrameIndex + 1} / ${state.summary.length}`],
    ["Time", `${formatNumber(summary?.timeS ?? 0, 2)} s`],
    ["Gesture", frame?.gestureState?.lastGesture ?? summary?.gesture ?? "n/a"],
    ["Raw Gesture", frame?.gestureState?.lastRawGesture ?? summary?.rawGesture ?? "n/a"],
    ["Control Type", frame?.gestureState?.lastControlType ?? summary?.controlType ?? "n/a"],
    ["Operator Track", String(frame?.gestureState?.operatorTrackId ?? summary?.operatorTrackId ?? "n/a")],
    ["Persons", String(frame?.persons?.length ?? summary?.personsCount ?? 0)],
    ["Cargo Detected", String(frame?.cargo?.detected ?? summary?.cargoDetected ?? false)],
    ["Box 2D", summary?.samBox ? summary.samBox.join(", ") : "n/a"],
    ["Operator 3D", operatorWorldLabel],
    ["Box 3D", boxWorldLabel],
    ["Op->Box", state.derived.operatorToBoxDistanceM == null ? "n/a" : `${formatNumber(state.derived.operatorToBoxDistanceM, 2)} m`],
    ["UAV NED", frame?.uav?.position_ned ? formatVec3(frame.uav.position_ned, 2) : "n/a"],
  ]);
}

function renderTimeline() {
  const canvas = elements.timelineCanvas;
  const context = ctx2d(canvas);
  const { width, height } = resizeCanvasToDisplay(canvas);
  context.clearRect(0, 0, width, height);
  context.fillStyle = "#081015";
  context.fillRect(0, 0, width, height);

  if (!state.summary.length) {
    return;
  }

  const filterValue = getSelectedGestureFilter();
  const barWidth = width / state.summary.length;
  for (let index = 0; index < state.summary.length; index += 1) {
    const summary = state.summary[index];
    const matchesFilter = filterValue === "all" || summary.gesture === filterValue;
    context.fillStyle = gestureColor(summary.gesture);
    context.globalAlpha = matchesFilter ? 0.95 : 0.16;
    context.fillRect(index * barWidth, 0, Math.ceil(barWidth), height - 18);

    if (summary.cargoDetected) {
      context.globalAlpha = 1;
      context.fillStyle = "#ffffff";
      context.fillRect(index * barWidth, height - 18, Math.ceil(barWidth), 6);
    }
    if (summary.operatorDetected) {
      context.globalAlpha = 1;
      context.fillStyle = "#90f3c8";
      context.fillRect(index * barWidth, height - 10, Math.ceil(barWidth), 10);
    }
  }

  context.globalAlpha = 1;
  context.strokeStyle = "#ffffff";
  context.lineWidth = 2 * window.devicePixelRatio;
  const markerX = (state.currentFrameIndex + 0.5) * barWidth;
  context.beginPath();
  context.moveTo(markerX, 0);
  context.lineTo(markerX, height);
  context.stroke();
}

function indexFromTime(timeS) {
  if (!state.summary.length) {
    return 0;
  }
  let low = 0;
  let high = state.summary.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((state.summary[mid]?.timeS ?? 0) <= timeS) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low < state.summary.length - 1) {
    const leftDistance = Math.abs((state.summary[low]?.timeS ?? 0) - timeS);
    const rightDistance = Math.abs((state.summary[low + 1]?.timeS ?? 0) - timeS);
    return rightDistance < leftDistance ? low + 1 : low;
  }
  return low;
}

function timeForFrame(index) {
  return state.summary[index]?.timeS ?? index / (state.phase?.fps ?? 30);
}

function syncDepthVideo() {
  if (!elements.depthVideo.src || Number.isNaN(elements.rgbVideo.currentTime)) {
    return;
  }
  const drift = Math.abs((elements.depthVideo.currentTime ?? 0) - (elements.rgbVideo.currentTime ?? 0));
  if (drift > 0.04) {
    elements.depthVideo.currentTime = elements.rgbVideo.currentTime;
  }
}

function setPlaybackButtonLabel() {
  elements.playPauseButton.textContent = elements.rgbVideo.paused ? "Play" : "Pause";
}

function schedulePlaybackLoop() {
  cancelAnimationFrame(state.playbackRaf);
  if (elements.rgbVideo.paused) {
    return;
  }

  const tick = () => {
    syncDepthVideo();
    const index = indexFromTime(elements.rgbVideo.currentTime ?? 0);
    handleFrameIndexChanged(index, { allowThrottledFetch: true });
    if (!elements.rgbVideo.paused) {
      state.playbackRaf = requestAnimationFrame(tick);
    }
  };

  state.playbackRaf = requestAnimationFrame(tick);
}

function drawSkeleton2d(context, points, scaleX, scaleY, color, lineWidth) {
  if (!Array.isArray(points)) {
    return;
  }

  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineWidth = lineWidth;

  for (const [startIndex, endIndex] of SKELETON_EDGES) {
    const start = points[startIndex];
    const end = points[endIndex];
    if (!start || !end || start[0] == null || start[1] == null || end[0] == null || end[1] == null) {
      continue;
    }
    context.beginPath();
    context.moveTo(start[0] * scaleX, start[1] * scaleY);
    context.lineTo(end[0] * scaleX, end[1] * scaleY);
    context.stroke();
  }

  for (const point of points) {
    if (!point || point[0] == null || point[1] == null) {
      continue;
    }
    context.beginPath();
    context.arc(point[0] * scaleX, point[1] * scaleY, 2.4 * window.devicePixelRatio, 0, Math.PI * 2);
    context.fill();
  }
}

function drawOverlays() {
  const frame = state.currentFrame;
  const phase = state.phase;
  if (!frame || !phase) {
    return;
  }

  const rgbCtx = ctx2d(elements.rgbOverlay);
  const depthCtx = ctx2d(elements.depthOverlay);
  const rgbCanvasSize = resizeCanvasToDisplay(elements.rgbOverlay);
  const depthCanvasSize = resizeCanvasToDisplay(elements.depthOverlay);
  rgbCtx.clearRect(0, 0, rgbCanvasSize.width, rgbCanvasSize.height);
  depthCtx.clearRect(0, 0, depthCanvasSize.width, depthCanvasSize.height);

  const scaleX = rgbCanvasSize.width / phase.width;
  const scaleY = rgbCanvasSize.height / phase.height;
  const depthScaleX = depthCanvasSize.width / phase.width;
  const depthScaleY = depthCanvasSize.height / phase.height;

  for (const person of frame.persons ?? []) {
    const color = person.isOperator ? "#90f3c8" : "#f6c45c";
    if (Array.isArray(person.bboxXYXY)) {
      const [x1, y1, x2, y2] = person.bboxXYXY;
      rgbCtx.strokeStyle = color;
      rgbCtx.lineWidth = (person.isOperator ? 3 : 2) * window.devicePixelRatio;
      rgbCtx.strokeRect(x1 * scaleX, y1 * scaleY, (x2 - x1) * scaleX, (y2 - y1) * scaleY);

      rgbCtx.fillStyle = color;
      rgbCtx.font = `${12 * window.devicePixelRatio}px Segoe UI`;
      const label = person.isOperator ? `Operator ${person.trackId}` : `Track ${person.trackId}`;
      rgbCtx.fillText(label, x1 * scaleX, Math.max(14 * window.devicePixelRatio, y1 * scaleY - 6));

      depthCtx.strokeStyle = color;
      depthCtx.lineWidth = 2 * window.devicePixelRatio;
      depthCtx.strokeRect(
        x1 * depthScaleX,
        y1 * depthScaleY,
        (x2 - x1) * depthScaleX,
        (y2 - y1) * depthScaleY,
      );
    }
    drawSkeleton2d(rgbCtx, person.skeleton2d, scaleX, scaleY, color, 2.5 * window.devicePixelRatio);
  }

  if (frame.box2d?.present && Array.isArray(frame.box2d.bboxXYXY)) {
    const [x1, y1, x2, y2] = frame.box2d.bboxXYXY;
    rgbCtx.strokeStyle = "#ff7b72";
    rgbCtx.lineWidth = 3 * window.devicePixelRatio;
    rgbCtx.strokeRect(x1 * scaleX, y1 * scaleY, (x2 - x1) * scaleX, (y2 - y1) * scaleY);

    const [cx, cy] = frame.box2d.centroidXY ?? [null, null];
    if (cx != null && cy != null) {
      rgbCtx.fillStyle = "#ff7b72";
      rgbCtx.beginPath();
      rgbCtx.arc(cx * scaleX, cy * scaleY, 5 * window.devicePixelRatio, 0, Math.PI * 2);
      rgbCtx.fill();

      depthCtx.fillStyle = "#ff7b72";
      depthCtx.beginPath();
      depthCtx.arc(cx * depthScaleX, cy * depthScaleY, 5 * window.devicePixelRatio, 0, Math.PI * 2);
      depthCtx.fill();
    }
  }
}

function syncSampleCanvas(video, canvas) {
  if (!video.videoWidth || !video.videoHeight) {
    return null;
  }
  if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
  }
  const context = ctx2d(canvas);
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

function poseApply(pose, point) {
  if (!pose) {
    return [...point];
  }
  return [
    pose[0][0] * point[0] + pose[0][1] * point[1] + pose[0][2] * point[2] + pose[0][3],
    pose[1][0] * point[0] + pose[1][1] * point[1] + pose[1][2] * point[2] + pose[1][3],
    pose[2][0] * point[0] + pose[2][1] * point[1] + pose[2][2] * point[2] + pose[2][3],
  ];
}

function poseRotate(pose, vector) {
  if (!pose) {
    return [...vector];
  }
  return [
    pose[0][0] * vector[0] + pose[0][1] * vector[1] + pose[0][2] * vector[2],
    pose[1][0] * vector[0] + pose[1][1] * vector[1] + pose[1][2] * vector[2],
    pose[2][0] * vector[0] + pose[2][1] * vector[1] + pose[2][2] * vector[2],
  ];
}

function subtractVec3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function addVec3(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function scaleVec3(a, scale) {
  return [a[0] * scale, a[1] * scale, a[2] * scale];
}

function dotVec3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function crossVec3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalizeVec3(vector) {
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  if (length < 1e-6) {
    return [0, 0, 0];
  }
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function unprojectPixel(u, v, depthM, intrinsics) {
  return [
    ((u - intrinsics.cx) * depthM) / intrinsics.fx,
    ((v - intrinsics.cy) * depthM) / intrinsics.fy,
    depthM,
  ];
}

function depthFromPixel(imageData, x, y) {
  if (!imageData) {
    return null;
  }
  const u = clamp(Math.round(x), 0, imageData.width - 1);
  const v = clamp(Math.round(y), 0, imageData.height - 1);
  const index = (v * imageData.width + u) * 4;
  const r = imageData.data[index];
  const g = imageData.data[index + 1];
  const b = imageData.data[index + 2];
  const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  const normalized = state.tuning.invertDepth ? 1 - luma : luma;
  return state.tuning.depthNear + normalized * (state.tuning.depthFar - state.tuning.depthNear);
}

function getIntrinsics() {
  return {
    width: state.phase?.width ?? 1280,
    height: state.phase?.height ?? 720,
    fx: state.tuning.fx,
    fy: state.tuning.fy,
    cx: (state.phase?.width ?? 1280) / 2,
    cy: (state.phase?.height ?? 720) / 2,
  };
}

function activeGroundPlane() {
  if (state.staticScene?.groundPlane?.normal && state.staticScene?.groundPlane?.point) {
    return state.staticScene.groundPlane;
  }
  return {
    normal: [0, 0, 1],
    point: [0, 0, 0],
    source: "z0_fallback",
  };
}

function distanceVec3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function estimateGroundIntersection(pixel, cameraToWorldPose, plane = activeGroundPlane()) {
  if (!pixel || !cameraToWorldPose || !plane?.normal || !plane?.point) {
    return null;
  }
  const intrinsics = getIntrinsics();
  const rayCamera = normalizeVec3([
    (pixel[0] - intrinsics.cx) / intrinsics.fx,
    (pixel[1] - intrinsics.cy) / intrinsics.fy,
    1,
  ]);
  const worldOrigin = [cameraToWorldPose[0][3], cameraToWorldPose[1][3], cameraToWorldPose[2][3]];
  const worldDirection = normalizeVec3(poseRotate(cameraToWorldPose, rayCamera));
  const denominator = dotVec3(plane.normal, worldDirection);
  if (Math.abs(denominator) < 1e-5) {
    return null;
  }
  const scale = dotVec3(plane.normal, subtractVec3(plane.point, worldOrigin)) / denominator;
  if (!Number.isFinite(scale) || scale < 0) {
    return null;
  }
  return addVec3(worldOrigin, scaleVec3(worldDirection, scale));
}

function boxAnchorPixel(frame) {
  const bbox = frame?.box2d?.bboxXYXY ?? null;
  if (!bbox) {
    return frame?.box2d?.centroidXY ?? null;
  }
  return [(bbox[0] + bbox[2]) / 2, bbox[3]];
}

function personAnchorPixel(person) {
  if (Array.isArray(person?.skeleton2d)) {
    const leftAnkle = person.skeleton2d[15];
    const rightAnkle = person.skeleton2d[16];
    if (leftAnkle?.[0] != null && leftAnkle?.[1] != null && rightAnkle?.[0] != null && rightAnkle?.[1] != null) {
      return [(leftAnkle[0] + rightAnkle[0]) / 2, (leftAnkle[1] + rightAnkle[1]) / 2];
    }
    const validPoints = person.skeleton2d.filter((point) => point?.[0] != null && point?.[1] != null);
    if (validPoints.length) {
      const lowestPoint = validPoints.reduce((best, point) => (point[1] > best[1] ? point : best), validPoints[0]);
      return [lowestPoint[0], lowestPoint[1]];
    }
  }
  if (Array.isArray(person?.bboxXYXY)) {
    return [(person.bboxXYXY[0] + person.bboxXYXY[2]) / 2, person.bboxXYXY[3]];
  }
  return null;
}

function estimatePersonWorld(person, frame) {
  if (!person || !frame) {
    return null;
  }
  const cameraToWorldPose = frame.world?.cameraToWorldPose ?? null;
  const anchorPixel = personAnchorPixel(person);
  const groundPoint = estimateGroundIntersection(anchorPixel, cameraToWorldPose);
  if (!groundPoint) {
    return null;
  }
  return {
    center: groundPoint,
    source: "ground_plane_person_anchor",
  };
}

function estimateBoxWorld(frame, depthImageData) {
  if (!frame) {
    return null;
  }

  if (frame.cargo?.detected && Array.isArray(frame.cargo.tag36RelativePose)) {
    return {
      center: [
        frame.cargo.tag36RelativePose[0][3],
        frame.cargo.tag36RelativePose[1][3],
        frame.cargo.tag36RelativePose[2][3],
      ],
      pose: frame.cargo.tag36RelativePose,
      source: "cargo_pose",
    };
  }

  const anchorPixel = boxAnchorPixel(frame);
  if (!anchorPixel) {
    return null;
  }

  const cameraToWorldPose = frame.world?.cameraToWorldPose ?? null;
  const groundIntersection = estimateGroundIntersection(anchorPixel, cameraToWorldPose);
  if (groundIntersection) {
    return {
      center: groundIntersection,
      pose: null,
      source: "ground_plane_box_base",
    };
  }

  if (depthImageData) {
    const depthM = depthFromPixel(depthImageData, anchorPixel[0], anchorPixel[1]);
    if (depthM != null) {
      const cameraPoint = unprojectPixel(anchorPixel[0], anchorPixel[1], depthM, getIntrinsics());
      return {
        center: poseApply(cameraToWorldPose, cameraPoint),
        pose: null,
        source: "depth_box_anchor",
      };
    }
  }

  return null;
}

function orbitCamera() {
  const cp = Math.cos(state.view.pitch);
  const sp = Math.sin(state.view.pitch);
  const cy = Math.cos(state.view.yaw);
  const sy = Math.sin(state.view.yaw);
  const eye = [
    state.view.target[0] + state.view.distance * cp * cy,
    state.view.target[1] + state.view.distance * cp * sy,
    state.view.target[2] + state.view.distance * sp,
  ];
  const forward = normalizeVec3(subtractVec3(state.view.target, eye));
  const right = normalizeVec3(crossVec3(forward, [0, 0, 1]));
  const up = normalizeVec3(crossVec3(right, forward));
  return { eye, forward, right, up };
}

function projectWorldPoint(point, camera, canvas) {
  const relative = subtractVec3(point, camera.eye);
  const camX = dotVec3(relative, camera.right);
  const camY = dotVec3(relative, camera.up);
  const camZ = dotVec3(relative, camera.forward);
  if (camZ <= 0.01) {
    return null;
  }
  const focal = 0.5 * canvas.height / Math.tan((60 * Math.PI) / 360);
  return {
    x: canvas.width / 2 + (camX * focal) / camZ,
    y: canvas.height / 2 - (camY * focal) / camZ,
    z: camZ,
  };
}

function pushLine(scene, a, b, color, width = 1.5, alpha = 1) {
  scene.lines.push({ a, b, color, width, alpha });
}

function pushPoint(scene, point, color, size = 2, alpha = 1) {
  scene.points.push({ point, color, size, alpha });
}

function pushLabel(scene, point, text, color) {
  scene.labels.push({ point, text, color });
}

function planeBasis(normal) {
  const reference = Math.abs(normal[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const tangent1 = normalizeVec3(crossVec3(reference, normal));
  const tangent2 = normalizeVec3(crossVec3(normal, tangent1));
  return { tangent1, tangent2 };
}

function addGrid(scene) {
  const plane = activeGroundPlane();
  const normal = plane.normal ?? [0, 0, 1];
  const origin = plane.point ?? [0, 0, 0];
  const { tangent1, tangent2 } = planeBasis(normal);
  const extent = 5;

  for (let i = -5; i <= 5; i += 1) {
    const alpha = i === 0 ? 0.55 : 0.18;
    pushLine(
      scene,
      addVec3(origin, addVec3(scaleVec3(tangent1, -extent), scaleVec3(tangent2, i))),
      addVec3(origin, addVec3(scaleVec3(tangent1, extent), scaleVec3(tangent2, i))),
      "#5e7681",
      1,
      alpha,
    );
    pushLine(
      scene,
      addVec3(origin, addVec3(scaleVec3(tangent2, -extent), scaleVec3(tangent1, i))),
      addVec3(origin, addVec3(scaleVec3(tangent2, extent), scaleVec3(tangent1, i))),
      "#5e7681",
      1,
      alpha,
    );
  }
  pushLine(scene, [0, 0, 0], [1, 0, 0], "#ff7b72", 2.2, 1);
  pushLine(scene, [0, 0, 0], [0, 1, 0], "#90f3c8", 2.2, 1);
  pushLine(scene, [0, 0, 0], [0, 0, 1], "#7bc8ff", 2.2, 1);
  pushLabel(scene, origin, "Ground Plane", "#95aaa5");
}

function addCameraFrustum(scene, cameraToWorldPose) {
  const intrinsics = getIntrinsics();
  const near = 0.6;
  const far = Math.min(state.tuning.depthFar, 4.5);
  const corners = [];
  for (const depth of [near, far]) {
    corners.push([
      [0, 0],
      [intrinsics.width, 0],
      [intrinsics.width, intrinsics.height],
      [0, intrinsics.height],
    ].map(([u, v]) => poseApply(cameraToWorldPose, unprojectPixel(u, v, depth, intrinsics))));
  }
  const origin = poseApply(cameraToWorldPose, [0, 0, 0]);
  for (let i = 0; i < 4; i += 1) {
    pushLine(scene, corners[0][i], corners[0][(i + 1) % 4], "#a3d7c3", 1.2, 0.9);
    pushLine(scene, corners[1][i], corners[1][(i + 1) % 4], "#a3d7c3", 1.2, 0.4);
    pushLine(scene, origin, corners[1][i], "#a3d7c3", 1.2, 0.4);
  }
}

function addPointCloud(scene, rgbImageData, depthImageData, cameraToWorldPose) {
  if (!state.tuning.showPointCloud) {
    return;
  }

  if (state.staticScene?.pointCloud?.points?.length) {
    for (const point of state.staticScene.pointCloud.points) {
      if (!Array.isArray(point) || point.length < 3) {
        continue;
      }
      const z = point[2];
      const alpha = clamp(0.14 + (z + 0.8) * 0.08, 0.12, 0.45);
      pushPoint(scene, point, "#6f8791", 1.5, alpha);
    }
    return;
  }

  if (!rgbImageData || !depthImageData) {
    return;
  }

  const intrinsics = getIntrinsics();
  const step = clamp(Number(state.tuning.pointStep), 4, 40);
  for (let v = 0; v < depthImageData.height; v += step) {
    for (let u = 0; u < depthImageData.width; u += step) {
      const depthM = depthFromPixel(depthImageData, u, v);
      if (depthM == null || depthM < state.tuning.depthNear || depthM > state.tuning.depthFar) {
        continue;
      }
      const cameraPoint = unprojectPixel(u, v, depthM, intrinsics);
      const worldPoint = poseApply(cameraToWorldPose, cameraPoint);
      const pixelIndex = (v * rgbImageData.width + u) * 4;
      const color = `rgb(${rgbImageData.data[pixelIndex]}, ${rgbImageData.data[pixelIndex + 1]}, ${
        rgbImageData.data[pixelIndex + 2]
      })`;
      pushPoint(scene, worldPoint, color, 1.6, 0.42);
    }
  }
}

function addSkeletons(scene, frame, depthImageData, cameraToWorldPose) {
  if (!state.tuning.showSkeleton3d || !depthImageData) {
    return;
  }

  const intrinsics = getIntrinsics();
  for (const person of frame.persons ?? []) {
    if (!Array.isArray(person.skeleton2d)) {
      continue;
    }
    const points3d = person.skeleton2d.map((point) => {
      if (!point || point[0] == null || point[1] == null) {
        return null;
      }
      const depthM = depthFromPixel(depthImageData, point[0], point[1]);
      if (depthM == null) {
        return null;
      }
      const cameraPoint = unprojectPixel(point[0], point[1], depthM, intrinsics);
      return poseApply(cameraToWorldPose, cameraPoint);
    });

    const groundAnchor = estimatePersonWorld(person, frame)?.center ?? null;
    const leftAnkle = points3d[15];
    const rightAnkle = points3d[16];
    let translation = null;
    if (groundAnchor && leftAnkle && rightAnkle) {
      const ankleMid = [
        (leftAnkle[0] + rightAnkle[0]) / 2,
        (leftAnkle[1] + rightAnkle[1]) / 2,
        (leftAnkle[2] + rightAnkle[2]) / 2,
      ];
      translation = subtractVec3(groundAnchor, ankleMid);
    }
    if (translation) {
      for (let index = 0; index < points3d.length; index += 1) {
        if (points3d[index]) {
          points3d[index] = addVec3(points3d[index], translation);
        }
      }
    }

    const color = person.isOperator ? "#90f3c8" : "#f6c45c";
    for (const [startIndex, endIndex] of SKELETON_EDGES) {
      const a = points3d[startIndex];
      const b = points3d[endIndex];
      if (!a || !b) {
        continue;
      }
      pushLine(scene, a, b, color, person.isOperator ? 3 : 2, 1);
    }
    const head = points3d[0];
    if (head) {
      pushLabel(scene, head, person.isOperator ? `Operator ${person.trackId}` : `Track ${person.trackId}`, color);
    }
    if (groundAnchor) {
      pushPoint(scene, groundAnchor, color, person.isOperator ? 4.2 : 3.4, 0.95);
    }
  }
}

function addBox(scene, boxWorld) {
  if (!boxWorld?.center) {
    return;
  }

  if (boxWorld.pose) {
    const half = [0.24, 0.18, 0.14];
    const corners = [
      [-half[0], -half[1], 0],
      [half[0], -half[1], 0],
      [half[0], half[1], 0],
      [-half[0], half[1], 0],
      [-half[0], -half[1], half[2] * 2],
      [half[0], -half[1], half[2] * 2],
      [half[0], half[1], half[2] * 2],
      [-half[0], half[1], half[2] * 2],
    ].map((point) => poseApply(boxWorld.pose, point));

    const edges = [
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 0],
      [4, 5],
      [5, 6],
      [6, 7],
      [7, 4],
      [0, 4],
      [1, 5],
      [2, 6],
      [3, 7],
    ];
    for (const [aIndex, bIndex] of edges) {
      pushLine(scene, corners[aIndex], corners[bIndex], "#ff7b72", 2.4, 1);
    }
  } else {
    const size = 0.22;
    const [x, y, z] = boxWorld.center;
    const corners = [
      [x - size, y - size, z],
      [x + size, y - size, z],
      [x + size, y + size, z],
      [x - size, y + size, z],
    ];
    for (let i = 0; i < corners.length; i += 1) {
      pushLine(scene, corners[i], corners[(i + 1) % corners.length], "#ff7b72", 2.4, 1);
    }
  }
  pushLabel(scene, boxWorld.center, boxWorld.source === "cargo_pose" ? "Target Box" : "Target Box (est.)", "#ff7b72");
}

function draw3DScene(scene) {
  const canvas = elements.viewer3dCanvas;
  const context = ctx2d(canvas);
  resizeCanvasToDisplay(canvas);
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#091116";
  context.fillRect(0, 0, canvas.width, canvas.height);

  const camera = orbitCamera();

  const projectedLines = [];
  for (const line of scene.lines) {
    const a = projectWorldPoint(line.a, camera, canvas);
    const b = projectWorldPoint(line.b, camera, canvas);
    if (!a || !b) {
      continue;
    }
    projectedLines.push({ ...line, a, b, depth: (a.z + b.z) / 2 });
  }
  projectedLines.sort((left, right) => right.depth - left.depth);
  for (const line of projectedLines) {
    context.strokeStyle = line.color;
    context.globalAlpha = line.alpha;
    context.lineWidth = line.width * window.devicePixelRatio;
    context.beginPath();
    context.moveTo(line.a.x, line.a.y);
    context.lineTo(line.b.x, line.b.y);
    context.stroke();
  }

  const projectedPoints = [];
  for (const point of scene.points) {
    const projected = projectWorldPoint(point.point, camera, canvas);
    if (!projected) {
      continue;
    }
    projectedPoints.push({ ...point, projected });
  }
  projectedPoints.sort((left, right) => right.projected.z - left.projected.z);
  for (const point of projectedPoints) {
    context.globalAlpha = point.alpha;
    context.fillStyle = point.color;
    context.beginPath();
    context.arc(point.projected.x, point.projected.y, point.size * window.devicePixelRatio, 0, Math.PI * 2);
    context.fill();
  }

  context.globalAlpha = 1;
  context.font = `${12 * window.devicePixelRatio}px Segoe UI`;
  for (const label of scene.labels) {
    const projected = projectWorldPoint(label.point, camera, canvas);
    if (!projected) {
      continue;
    }
    context.fillStyle = label.color;
    context.fillText(label.text, projected.x + 8, projected.y - 8);
  }
}

function render3D() {
  const frame = state.currentFrame;
  if (!frame) {
    return;
  }

  const rgbImageData = syncSampleCanvas(elements.rgbVideo, elements.rgbSampleCanvas);
  const depthImageData = syncSampleCanvas(elements.depthVideo, elements.depthSampleCanvas);
  const cameraToWorldPose = frame.world?.cameraToWorldPose ?? [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];

  const scene = {
    lines: [],
    points: [],
    labels: [],
  };

  addGrid(scene);
  addCameraFrustum(scene, cameraToWorldPose);
  addPointCloud(scene, rgbImageData, depthImageData, cameraToWorldPose);
  addSkeletons(scene, frame, depthImageData, cameraToWorldPose);
  const operatorPerson = (frame.persons ?? []).find((person) => person.isOperator) ?? null;
  state.derived.operatorWorld = operatorPerson ? estimatePersonWorld(operatorPerson, frame) : null;
  state.derived.boxWorld = estimateBoxWorld(frame, depthImageData);
  state.derived.operatorToBoxDistanceM =
    state.derived.operatorWorld?.center && state.derived.boxWorld?.center
      ? distanceVec3(state.derived.operatorWorld.center, state.derived.boxWorld.center)
      : null;
  addBox(scene, state.derived.boxWorld);
  if (state.derived.operatorWorld?.center) {
    pushLabel(scene, state.derived.operatorWorld.center, "Operator Ground", "#90f3c8");
  }
  elements.worldFrameReadout.textContent = frame.world?.frame ?? "camera";
  draw3DScene(scene);
  renderFrameInfo();
}

function handleFrameIndexChanged(nextIndex, { allowThrottledFetch = false, forceFetch = false } = {}) {
  if (!state.summary.length) {
    return;
  }
  const clampedIndex = clamp(nextIndex, 0, state.summary.length - 1);
  state.currentFrameIndex = clampedIndex;
  elements.frameSlider.value = String(clampedIndex);
  elements.frameReadout.textContent = `Frame ${clampedIndex + 1} / ${state.summary.length}`;
  elements.timeReadout.textContent = `${formatNumber(state.summary[clampedIndex]?.timeS ?? 0, 2)} s`;
  renderTimeline();
  renderFrameInfo();

  const now = performance.now();
  const shouldThrottle =
    allowThrottledFetch && !forceFetch && !elements.rgbVideo.paused && now - state.lastFetchedAtMs < 120;
  if (!shouldThrottle || clampedIndex !== state.lastFetchedFrameIndex) {
    fetchFrame(clampedIndex).catch((error) => console.error(error));
  }
}

async function fetchFrame(frameIndex) {
  if (!state.session || !state.phase) {
    return;
  }

  state.frameRequestController?.abort();
  const controller = new AbortController();
  state.frameRequestController = controller;

  let payload;
  try {
    payload = await fetchJson(
      `/api/frame?sessionId=${encodeURIComponent(state.session.sessionId)}&phase=${encodeURIComponent(
        state.phase.phase,
      )}&index=${frameIndex}`,
      {
        signal: controller.signal,
      },
    );
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError") {
      return;
    }
    throw error;
  }

  if (controller.signal.aborted) {
    return;
  }

  state.currentFrame = payload;
  state.lastFetchedFrameIndex = frameIndex;
  state.lastFetchedAtMs = performance.now();
  drawOverlays();
  render3D();
}

function seekToFrame(frameIndex, { forceFetch = false, syncVideos = false } = {}) {
  if (!state.summary.length) {
    return;
  }
  const clampedIndex = clamp(frameIndex, 0, state.summary.length - 1);
  const targetTime = timeForFrame(clampedIndex);
  if (syncVideos && Number.isFinite(targetTime)) {
    elements.rgbVideo.currentTime = targetTime;
    if (elements.depthVideo.src) {
      elements.depthVideo.currentTime = targetTime;
    }
  }
  handleFrameIndexChanged(clampedIndex, { forceFetch });
}

function nextMatchingFrame(direction) {
  const filterValue = getSelectedGestureFilter();
  const start = state.currentFrameIndex + direction;
  if (filterValue === "all") {
    return clamp(start, 0, state.summary.length - 1);
  }
  for (
    let index = clamp(start, 0, state.summary.length - 1);
    index >= 0 && index < state.summary.length;
    index += direction
  ) {
    if (state.summary[index]?.gesture === filterValue) {
      return index;
    }
  }
  return state.currentFrameIndex;
}

function bindEvents() {
  elements.sessionSelect.addEventListener("change", async () => {
    const session = state.manifest.sessions.find((entry) => entry.sessionId === elements.sessionSelect.value);
    updatePhaseOptions(session, null);
    await loadSessionAndPhase(elements.sessionSelect.value, elements.phaseSelect.value);
  });

  elements.phaseSelect.addEventListener("change", async () => {
    await loadSessionAndPhase(elements.sessionSelect.value, elements.phaseSelect.value);
  });

  elements.gestureFilter.addEventListener("change", () => {
    renderTimeline();
  });

  elements.playPauseButton.addEventListener("click", async () => {
    if (elements.rgbVideo.paused) {
      await elements.rgbVideo.play().catch(() => {});
      if (elements.depthVideo.src) {
        await elements.depthVideo.play().catch(() => {});
      }
    } else {
      elements.rgbVideo.pause();
      elements.depthVideo.pause();
    }
    setPlaybackButtonLabel();
    schedulePlaybackLoop();
  });

  elements.frameBackButton.addEventListener("click", () => {
    elements.rgbVideo.pause();
    elements.depthVideo.pause();
    setPlaybackButtonLabel();
    const nextIndex = nextMatchingFrame(-1);
    seekToFrame(nextIndex, { forceFetch: true, syncVideos: true });
  });

  elements.frameForwardButton.addEventListener("click", () => {
    elements.rgbVideo.pause();
    elements.depthVideo.pause();
    setPlaybackButtonLabel();
    const nextIndex = nextMatchingFrame(1);
    seekToFrame(nextIndex, { forceFetch: true, syncVideos: true });
  });

  elements.frameSlider.addEventListener("input", () => {
    elements.rgbVideo.pause();
    elements.depthVideo.pause();
    setPlaybackButtonLabel();
    seekToFrame(Number(elements.frameSlider.value), { forceFetch: true, syncVideos: true });
  });

  elements.rgbVideo.addEventListener("timeupdate", () => {
    handleFrameIndexChanged(indexFromTime(elements.rgbVideo.currentTime ?? 0), { allowThrottledFetch: true });
  });
  elements.rgbVideo.addEventListener("play", () => {
    setPlaybackButtonLabel();
    schedulePlaybackLoop();
  });
  elements.rgbVideo.addEventListener("pause", () => {
    setPlaybackButtonLabel();
    cancelAnimationFrame(state.playbackRaf);
  });

  elements.rebuildCacheButton.addEventListener("click", async () => {
    elements.rebuildCacheButton.disabled = true;
    try {
      await fetchJson("/api/rebuild");
      await loadManifest();
      await loadStaticScene();
      const selectedSessionId = elements.sessionSelect.value;
      const nextSession =
        state.manifest.sessions.find((entry) => entry.sessionId === selectedSessionId) ?? state.manifest.sessions[0];
      elements.sessionSelect.value = nextSession.sessionId;
      updatePhaseOptions(nextSession, elements.phaseSelect.value);
      await loadSessionAndPhase(nextSession.sessionId, elements.phaseSelect.value);
    } finally {
      elements.rebuildCacheButton.disabled = false;
    }
  });

  const tuningInputs = [
    elements.depthNearInput,
    elements.depthFarInput,
    elements.fxInput,
    elements.fyInput,
    elements.pointStepInput,
    elements.depthInvertInput,
    elements.pointcloudToggleInput,
    elements.skeleton3dToggleInput,
  ];
  for (const input of tuningInputs) {
    input.addEventListener("input", () => {
      state.tuning.depthNear = Number(elements.depthNearInput.value);
      state.tuning.depthFar = Number(elements.depthFarInput.value);
      state.tuning.fx = Number(elements.fxInput.value);
      state.tuning.fy = Number(elements.fyInput.value);
      state.tuning.pointStep = Number(elements.pointStepInput.value);
      state.tuning.invertDepth = elements.depthInvertInput.checked;
      state.tuning.showPointCloud = elements.pointcloudToggleInput.checked;
      state.tuning.showSkeleton3d = elements.skeleton3dToggleInput.checked;
      render3D();
    });
  }

  const canvas = elements.viewer3dCanvas;
  canvas.addEventListener("pointerdown", (event) => {
    state.pointer.active = true;
    state.pointer.lastX = event.clientX;
    state.pointer.lastY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!state.pointer.active) {
      return;
    }
    const dx = event.clientX - state.pointer.lastX;
    const dy = event.clientY - state.pointer.lastY;
    state.pointer.lastX = event.clientX;
    state.pointer.lastY = event.clientY;
    state.view.yaw -= dx * 0.008;
    state.view.pitch = clamp(state.view.pitch + dy * 0.008, -1.2, 1.2);
    render3D();
  });
  canvas.addEventListener("pointerup", () => {
    state.pointer.active = false;
  });
  canvas.addEventListener("pointerleave", () => {
    state.pointer.active = false;
  });
  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      state.view.distance = clamp(state.view.distance * (event.deltaY > 0 ? 1.08 : 0.92), 2, 40);
      render3D();
    },
    { passive: false },
  );

  window.addEventListener("resize", () => {
    drawOverlays();
    renderTimeline();
    render3D();
  });
}

async function main() {
  bindEvents();
  await loadManifest();
  await loadStaticScene();
  const firstSession = state.manifest.sessions[0];
  elements.sessionSelect.value = firstSession.sessionId;
  updatePhaseOptions(firstSession, "session");
  await loadSessionAndPhase(firstSession.sessionId, elements.phaseSelect.value);
  setPlaybackButtonLabel();
}

main().catch((error) => {
  console.error(error);
  setStatus(elements.rgbStatus, `Error: ${error.message}`);
});
