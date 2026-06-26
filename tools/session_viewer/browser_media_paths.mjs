import path from "node:path";

const DATASET_ROOT_NAME = "tdb_recordings_mp4s+depth";
const SESSION_DIR_NAME = "sessions";
const BROWSER_MEDIA_DIR_NAME = "browser_media";

export function toPosixRelativePath(repoRoot, targetPath) {
  return path.relative(repoRoot, targetPath).split(path.sep).join("/");
}

export function datasetRoot(repoRoot) {
  return path.join(repoRoot, DATASET_ROOT_NAME);
}

export function sessionRoot(repoRoot) {
  return path.join(datasetRoot(repoRoot), SESSION_DIR_NAME);
}

export function browserMediaRoot(repoRoot) {
  return path.join(datasetRoot(repoRoot), BROWSER_MEDIA_DIR_NAME);
}

export function browserMediaFullPathForSource(repoRoot, sourceFullPath) {
  const sessionsRoot = sessionRoot(repoRoot);
  const relativeToSessions = path.relative(sessionsRoot, sourceFullPath);
  if (relativeToSessions.startsWith("..") || path.isAbsolute(relativeToSessions)) {
    throw new Error(`Source path is outside the session root: ${sourceFullPath}`);
  }

  const parsed = path.parse(relativeToSessions);
  return path.join(browserMediaRoot(repoRoot), parsed.dir, `${parsed.name}.webm`);
}

export function browserMediaRelativePathForSource(repoRoot, sourceRelativePath) {
  const sourceFullPath = path.join(repoRoot, sourceRelativePath);
  return toPosixRelativePath(repoRoot, browserMediaFullPathForSource(repoRoot, sourceFullPath));
}
