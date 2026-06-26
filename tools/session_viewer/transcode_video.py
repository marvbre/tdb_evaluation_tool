import argparse
import json
import os
import sys
from pathlib import Path

import cv2


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Transcode a local video into a browser-safe WebM copy.")
    parser.add_argument("--source", required=True, help="Source video path.")
    parser.add_argument("--output", required=True, help="Destination WebM path.")
    parser.add_argument("--codec", default="VP80", help="FOURCC codec to use for the output container.")
    return parser.parse_args()


def transcode_video(source_path: Path, output_path: Path, codec: str = "VP80") -> dict:
    temp_path = output_path.with_name(f"{output_path.stem}.part{output_path.suffix}")
    output_path.parent.mkdir(parents=True, exist_ok=True)

    capture = cv2.VideoCapture(str(source_path))
    if not capture.isOpened():
        raise RuntimeError(f"Could not open source video: {source_path}")

    fps = capture.get(cv2.CAP_PROP_FPS)
    width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
    height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    if not fps or fps <= 0:
        fps = 30.0
    if width <= 0 or height <= 0:
        raise RuntimeError(f"Invalid source dimensions: {width}x{height}")

    if temp_path.exists():
        temp_path.unlink()

    writer = cv2.VideoWriter(
        str(temp_path),
        cv2.VideoWriter_fourcc(*codec),
        float(fps),
        (width, height),
    )
    if not writer.isOpened():
        raise RuntimeError(f"Could not open destination writer for codec {codec}")

    frame_count = 0
    try:
        while True:
            ok, frame = capture.read()
            if not ok:
                break
            writer.write(frame)
            frame_count += 1
    finally:
        capture.release()
        writer.release()

    if frame_count <= 0:
        raise RuntimeError("The transcoder did not emit any frames.")

    if output_path.exists():
        output_path.unlink()
    os.replace(temp_path, output_path)

    return {
        "source": str(source_path),
        "output": str(output_path),
        "codec": codec,
        "fps": fps,
        "width": width,
        "height": height,
        "frame_count": frame_count,
    }


def main() -> int:
    args = parse_args()
    result = transcode_video(Path(args.source), Path(args.output), codec=args.codec)
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # pragma: no cover
        print(str(exc), file=sys.stderr)
        raise SystemExit(1)
