"""Compare mpv's native ASS composite against an isolated JASSUB canvas."""
from pathlib import Path
import json, os, re, subprocess as sp, sys, tempfile
from PIL import Image
import numpy as np
from probe import videos

# Test points refer to the inventory in docs/M2.5.md, in milliseconds.
CASES = {
    294: [[0,158000],[0,161000],[0,162000],[0,163500],[0,277000],[0,564800],
          [1,162000],[2,162000],[0,162000]],
    306: [[0,1706000],[0,1779900],[1,1779900],[2,1779900]],
    0: [[0,382000],[0,1205550],[0,1335000]],
    7: [[0,1302100],[0,1395900]],
    26: [[0,379000],[0,1022000]]
}


def metrics(folder, index):
    # Compare only the union of visibly changed pixels. Identical backgrounds
    # otherwise dominate a whole-frame metric and hide missing glyphs.
    def rgb(kind):
        return np.asarray(Image.open(folder / f'{kind}-{index}.png').convert('RGB'),dtype=np.int16)
    base, native = rgb('base'), rgb('native')
    layer = np.asarray(Image.open(folder / f'web-{index}.png').convert('RGBA'),dtype=np.int32)
    alpha = layer[:,:,3:]
    web = (layer[:,:,:3]*alpha + base*(255-alpha)+127)//255
    a = np.abs(native-base).max(axis=2)>24
    b = np.abs(web-base).max(axis=2)>24
    union = a | b
    if not union.any():
        return [0,0,None,None]
    return [int(a.sum()),int(b.sum()),round(float((a & b).sum()/union.sum()),4),
            round(float(np.abs(native[union]-web[union]).mean()),2)]


def compare(movie, points, folder, engine):
    env = dict(os.environ,NOPPA_CAPTURE_DIR=str(folder.resolve()),NOPPA_POINTS=json.dumps(points))
    for key in ['NOPPA_ASS','NOPPA_FONT','NOPPA_TARGET_MS']:
        env.pop(key,None)
    # Two mpv screenshots per timestamp remove background uncertainty without
    # inserting filters that can alter subtitle geometry or block paused playback.
    command = [env['NOPPA_MPV'],'--no-config','--pause','--no-audio','--no-osc',
        '--sub-auto=no','--geometry=640x360','--hwdec=no','--hr-seek-demuxer-offset=8',
        '--script=apps/player-lab/compare.lua',movie]
    if os.getenv('NOPPA_EMBEDDED')=='1':
        command = ['.temp/native/native-lab.exe',movie]
    native = sp.run(command,env=env,capture_output=True,timeout=90)
    matches = re.findall(rb'\[compare\] PTS (\d+) (\d+) (\d+)',native.stdout)
    if native.returncode or len(matches)!=len(points):
        raise RuntimeError('native capture failed')
    actual = []
    for idx,pts,sid in matches:
        track,requested = points[len(actual)]
        if int(idx)!=len(actual)+1 or int(sid)!=track+1 or abs(requested-int(pts))>100:
            raise RuntimeError('reference PTS or track mismatch')
        actual.append([track,int(pts)])
    env['NOPPA_POINTS']=json.dumps(actual)
    binary = 'node' if engine=='edge' else '.temp/electron/electron.exe'
    result = sp.run([binary,'apps/player-lab/main.cjs',movie,'--smoke'],env=env,capture_output=True,timeout=190)
    if result.returncode or b'PASS captures' not in result.stdout:
        raise RuntimeError('renderer capture failed')
    for index,(track,pts) in enumerate(actual):
        print(track,pts,*metrics(folder,index),flush=True)


if __name__=='__main__':
    files=videos(sys.argv[1])
    failed=False
    for i in map(int,sys.argv[3:]):
        print('case',i,flush=True)
        try:
            with tempfile.TemporaryDirectory(dir='.temp') as tmp:
                compare(files[i],CASES[i],Path(tmp),sys.argv[2])
        except (RuntimeError,sp.TimeoutExpired,OSError) as error:
            print(str(error) if isinstance(error,RuntimeError) else type(error).__name__,flush=True)
            failed=True
    sys.exit(int(failed))
