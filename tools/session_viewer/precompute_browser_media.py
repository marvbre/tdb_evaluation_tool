import argparse
import json
from pathlib import Path
from typing import Iterable

from transcode_video import transcode_video


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Precompute browser-safe WebM copies for all session MP4 files.")
    parser.add_argument("--repo-root", default=None, help="Repository root. Defaults to two levels above this script.")
    parser.add_argument("--codec", default="VP80", help="FOURCC codec for the output WebM files.")
    parser.add_argument("--force", action="store_true", help="Overwrite existing browser media files.")
    parser.add_argument("--limit", type=int, default=0, help="Optional maximum number of videos to process.")
    return parser.parse_args()


def iter_source_videos(session_root: Path) -> Iterable[Path]:
    yield from sorted(session_root.rglob("*.mp4"))


def browser_output_path(browser_root: Path, session_root: Path, source_path: Path) -> Path:
    relative_path = source_path.relative_to(session_root)
    return (browser_root / relative_path).with_suffix(".webm")


def should_skip(source_path: Path, output_path: Path, force: bool) -> bool:
    if force or not output_path.exists():
        return False
    if output_path.stat().st_size <= 0:
        return False
    return output_path.stat().st_mtime_ns >= source_path.stat().st_mtime_ns


def main() -> int:
    args = parse_args()
    script_path = Path(__file__).resolve()
    repo_root = Path(args.repo_root).resolve() if args.repo_root else script_path.parents[2]
    dataset_root = repo_root / "tdb_recordings_mp4s+depth"
    session_root = dataset_root / "sessions"
    browser_root = dataset_root / "browser_media"
    browser_root.mkdir(parents=True, exist_ok=True)

    processed = 0
    skipped = 0
    failures = []
    source_videos = list(iter_source_videos(session_root))
    if args.limit and args.limit > 0:
        source_videos = source_videos[: args.limit]

    total = len(source_videos)
    for index, source_path in enumerate(source_videos, start=1):
        output_path = browser_output_path(browser_root, session_root, source_path)
        if should_skip(source_path, output_path, args.force):
            skipped += 1
            print(f"[{index}/{total}] skip {source_path.name}")
            continue

        try:
            output_path.parent.mkdir(parents=True, exist_ok=True)
            result = transcode_video(source_path, output_path, codec=args.codec)
            processed += 1
            print(
                f"[{index}/{total}] ok {source_path.name} -> {output_path.relative_to(browser_root)} "
                f"({result['frame_count']} frames)"
            )
        except Exception as error:  # pragma: no cover
            failures.append({"source": str(source_path), "error": str(error)})
            print(f"[{index}/{total}] fail {source_path}: {error}")

    summary = {
        "repo_root": str(repo_root),
        "session_root": str(session_root),
        "browser_root": str(browser_root),
        "total": total,
        "processed": processed,
        "skipped": skipped,
        "failed": len(failures),
        "failures": failures,
    }
    print(json.dumps(summary))
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
