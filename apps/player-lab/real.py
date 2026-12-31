"""Read-only playback checks. Log anonymous indices and counters only."""
from probe import videos
from pathlib import Path
import json, os, re, subprocess as sp, sys, tempfile

def timestamp(value):
    h,m,s = value.split(':')
    return round((int(h)*3600+int(m)*60+float(s))*1000)

def dialogue(data):
    # Choose a long cue away from the opening. Keep original styles and event timing.
    for line in data.decode('utf-8-sig','replace').splitlines():
        if line.startswith('Dialogue:'):
            fields = line.split(',',9)
            start,end = map(timestamp,fields[1:3])
            if start>120000 and end-start>=2200:
                return start
    return None

def check(i,p,engine,temp):
    env=os.environ.copy()
    env.pop('NOPPA_ASS',None)
    target=180000
    side=next((f for f in sorted(p.parent.glob('*.ass')) if f.stem.startswith(p.stem)),None)
    # Extract a single embedded ASS track into a short-lived private directory.
    if not side and p.suffix.lower()=='.mkv':
        info=sp.check_output(['ffprobe','-v','error','-select_streams','s:0','-show_entries','stream=codec_name','-of','csv=p=0',p],stderr=sp.DEVNULL)
        if info.strip()==b'ass':
            side=Path(temp)/'track.ass'
            sp.run(['ffmpeg','-v','error','-nostdin','-i',p,'-map','0:s:0','-c','copy',side],check=True,stderr=sp.DEVNULL)
    if side:
        target=dialogue(side.read_bytes())
        if not target: raise ValueError('cue')
        # Embedded tracks must travel through the player's extraction path.
        if side.parent==p.parent: env['NOPPA_ASS']=str(side)
    env['NOPPA_TARGET_MS']=str(target)
    if engine=='mpv':
        # Built-in track selection and fonts remain native for the control.
        args=[env['NOPPA_MPV'],'--no-config','--volume=0','--hwdec=auto-safe','--geometry=960x540','--sub-auto=no',
              '--script=apps/player-lab/real.lua','--msg-level=all=error,real=info']
        if side and side.parent==p.parent: args+=['--sub-file='+str(side)]
        args+=[p]
    else:
        args=['node' if engine=='edge' else '.temp/electron/electron.exe','apps/player-lab/main.cjs',p,'--smoke']
    result=sp.run(args,env=env,stdout=sp.PIPE,stderr=sp.DEVNULL,timeout=150)
    # Strip engine diagnostics that may contain private titles or full paths.
    output=result.stdout.decode('utf8','replace')
    match=re.search(r'(PASS|FAIL) (\{[^\n]+?\}|native [\d. ]+)',output)
    assets=re.search(r'assets (\d+ \d+ \d+)',output)
    if assets: print('tracks/fonts/largest',assets[1],flush=True)
    stages=re.findall(r'stage (load|tracks|play|clock|seek|verify)',output)
    reason=next((s for s in ('open stream failed','decode','wasm','AudioContext','TypeError','AbortError','NotSupportedError','NetworkError') if s in output),'unknown')
    summary=match.group() if match else f"{stages[-1] if stages else 'startup'} / {reason}"
    print(i,target,bool(side),result.returncode,summary,flush=True)
    return result.returncode==0 and match and match[1]=='PASS'

if __name__=='__main__':
    files=videos(sys.argv[1])
    failed=False
    for index in map(int,sys.argv[3:]):
        try:
            with tempfile.TemporaryDirectory(dir='.temp') as tmp:
                if not check(index,files[index],sys.argv[2],tmp): failed=True
        except Exception as exc:
            print(index,type(exc).__name__,flush=True)
            failed=True
    sys.exit(int(failed))

