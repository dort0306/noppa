"""Local calibration using the original attachment set and a regular-weight cue."""
from pathlib import Path
import os, subprocess as sp, sys, tempfile
from compare import compare
from probe import videos

# The real cue selects bold. Use a separate synthetic cue to isolate the regular face.
ASS = r"""[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,微软雅黑,72,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,70,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:09.00,Default,,0,0,0,,字幕对照测试 日本語 Noppa 012345
"""

if __name__ == '__main__':
    source = videos(sys.argv[1])[306]
    with tempfile.TemporaryDirectory(dir='.temp') as tmp:
        path = Path(tmp)
        track = path/'regular.ass'
        movie = path/'control.mkv'
        track.write_text(ASS,encoding='utf8')
        # Stream copy only. Never overwrite the original, even on a failed test.
        sp.run(['ffmpeg','-v','error','-nostdin','-n','-i',source,'-i',track,
                '-map','0:v:0','-map','0:a:0','-map','1:s:0','-map','0:t','-c','copy','-t','10',movie],
               check=True,stderr=sp.DEVNULL)
        for mode in ['0','1']:
            print('omit-large',mode,flush=True)
            os.environ['NOPPA_OMIT_LARGE']=mode
            compare(movie,[[0,4200]],path,sys.argv[2])
