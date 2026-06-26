# TDB Session Viewer

This viewer parses every session folder under `tdb_recordings_mp4s+depth/sessions`, builds a lightweight cache, and serves a browser tool for:

- synchronized RGB and depth video playback
- per-frame 2D person boxes and skeletons
- gesture/state inspection
- a simple 3D world view with camera frustum, point cloud, grounded 3D skeleton estimates, and target box placement

It also supports a mirrored `browser_media` tree with browser-safe `webm` copies of the RGB and depth videos.

## Run

From `F:\TDB_interaction`:

```powershell
.\tools\session_viewer\start_viewer.ps1
```

Open `http://127.0.0.1:8765`.

To precompute browser-safe `webm` copies for every session video and rebuild the cache metadata:

```powershell
.\tools\session_viewer\precompute_browser_media.ps1
```

To force a full cache rebuild:

```powershell
.\tools\session_viewer\start_viewer.ps1 -Rebuild
```

## Notes

- The viewer now uses `20260606_084143_439773_mission_success/prebuffer_depth.npy` as a shared static-scene metric reference.
- That raw ZED depth stack is averaged into a world-space point cloud and a fitted ground plane, which are reused across all sessions.
- The exported depth MP4 is still used for dynamic 3D skeleton depth, but the operator and target box are grounded against the fitted scene plane for more stable metric placement.
- The viewer uses an assumed HD720 pinhole model by default. `FX`, `FY`, and the depth range can be tuned live in the UI.
- When `cargo.tag36_relative_pose` is available, the box is shown from that 3D pose directly. Otherwise the viewer falls back to estimating a ground-plane position from the 2D target box centroid.
- Precomputed browser media is mirrored under `tdb_recordings_mp4s+depth/browser_media/<session>/<phase>.webm`.
- When those `webm` files exist, the browser viewer loads them by default and only falls back to the original `mp4` metadata path if needed.
