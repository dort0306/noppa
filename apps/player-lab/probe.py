"""Inventory media without persisting private filenames or stream titles."""
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess as sp
import sys


def videos(root):
    # Indices are only valid for this directory snapshot. Re-probe after changes.
    return sorted(p for p in Path(root).rglob('*')
                  if p.suffix.lower() in {'.mp4', '.mkv'} and p.is_file() and not p.is_symlink())


def probe(entry):
    index, path = entry
    try:
        fields = 'stream=codec_type,codec_name,width,height,pix_fmt,color_transfer,extradata_size:format=duration'
        data = json.loads(sp.check_output(
            ['ffprobe', '-v', 'error', '-show_entries', fields, '-of', 'json', path],
            stderr=sp.DEVNULL, timeout=12))
        streams = data['streams']
        video = next(s for s in streams if s['codec_type'] == 'video')

        def codecs(kind):
            return '+'.join(s.get('codec_name', '?') for s in streams if s['codec_type'] == kind)

        # A filename prefix indicates a candidate sidecar only.
        sidecar = any(f.stem.startswith(path.stem) for f in path.parent.glob('*.ass'))
        attachments = [s.get('extradata_size', 0) for s in streams if s['codec_type'] == 'attachment']
        return [index, path.suffix, video['codec_name'], video['height'], video['pix_fmt'],
                video.get('color_transfer', '-'), codecs('audio'), codecs('subtitle'),
                len(attachments), sidecar, round(path.stat().st_size/1e6),
                round(float(data['format']['duration'])), max(attachments, default=0)]
    except (OSError, sp.SubprocessError, KeyError, ValueError, StopIteration):
        return [index, 'error']


if __name__ == '__main__':
    with ThreadPoolExecutor(4) as pool:
        rows = list(pool.map(probe, enumerate(videos(sys.argv[1]))))
    Path('.temp').mkdir(exist_ok=True)
    Path('.temp/probes.json').write_text(json.dumps(rows))
    groups = defaultdict(list)
    for row in rows:
        groups[tuple(row[1:10])].append(row)
    # Print the largest representative of each format combination.
    for key, group in groups.items():
        print(len(group), key, max(group, key=lambda row: row[10] if len(row)>2 else 0)[0])
