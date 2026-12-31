"""Windows lab benchmark. Only anonymous sample indices and counters leave the runner."""
import argparse
import json
import os
from pathlib import Path
import re
import random
import subprocess
import time
import threading
import psutil
from gpu import GPU
from probe import videos


def run(movie, options):
    # A fresh process tree per clip. The OS file cache is deliberately not flushed.
    env = dict(os.environ, NOPPA_LAB=str(Path('.temp/attachment-control').resolve()),
               NOPPA_EDGE=r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe')
    for key in ['NOPPA_ASS','NOPPA_FONT','NOPPA_CAPTURE_DIR','NOPPA_TARGET_MS']:
        env.pop(key,None)
    targets = [30000+((i*7919+12345)%600000) for i in range(options.seeks-1)]+[158000]
    if options.seeks>3:
        # Repeatable random forward and backward jumps within the first ten minutes.
        targets = random.Random(42).sample(range(30000,600000),options.seeks-1)+[158000]
    binary = 'node' if options.engine=='edge' else '.temp/electron/electron.exe'
    command = [binary,'apps/player-lab/main.cjs',movie,'--smoke']
    if options.engine=='native':
        command = ['.temp/native/native-lab.exe',movie]
    if options.engine=='mpv':
        command = [os.getenv('NOPPA_MPV','C:/Program Files/BlueberryAirplay/mpv.exe'),
                   '--no-config','--no-osc','--volume=0','--hwdec=auto-safe','--geometry=960x540',
                   '--sub-auto=no','--msg-level=all=no,perf=info','--script=apps/player-lab/perf.lua',movie]
    gpu = GPU()
    next_gpu = 0
    start = time.monotonic()
    env['NOPPA_BENCH'] = json.dumps(dict(overlay=options.overlay,baseline=options.baseline,start=round(time.time()*1000),duration=options.seconds*1000,targets=targets))
    process = psutil.Popen(command,env=env,
                           stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    # Drain logs as they arrive to avoid blocking long seek runs on a full pipe.
    markers = []
    def collect():
        for line in process.stdout:
            if b'FIRST' in line or b'PASS ' in line or b'stage ' in line:
                markers.append((round((time.monotonic()-start)*1000),line))
    reader = threading.Thread(target=collect,daemon=True)
    reader.start()
    memory = []
    peak, cpu = 0, {}
    # Sample private committed bytes concurrently. Keep departed processes' last CPU totals.
    while process.poll() is None:
        total = 0
        try:
            tree = [process]+process.children(recursive=True)
        except psutil.Error:
            tree = [process]
        for child in tree:
            try:
                total += child.memory_info().private
                times = child.cpu_times()
                cpu[child.pid] = times.user+times.system
            except psutil.Error:
                continue
        if time.monotonic() >= next_gpu:
            gpu.sample(cpu)
            next_gpu = time.monotonic()+0.5
        memory.append(round(total/1048576))
        peak = max(peak,total)
        if time.monotonic()-start > 180+options.seconds+10*options.seeks:
            for child in reversed(tree):
                try:
                    child.kill()
                except psutil.Error:
                    pass
            break
        time.sleep(.1)
    gpu.close()
    elapsed = time.monotonic()-start
    process.wait(timeout=10)
    reader.join(timeout=5)
    log = b''.join(line for _,line in markers)
    result = re.search(rb'PASS (\{[^\r\n]+?\})',log)
    if not result or process.returncode:
        return dict(error=process.returncode, stages=re.findall(r'stage (\w+)',log.decode('ascii','ignore')),
                    peak=round(peak/1048576),elapsed=round(elapsed,1),
                    memorySamples=memory[::100])
    data = json.loads(result[1])
    if options.engine=='mpv':
        data['first'] = next((t for t,line in markers if b'FIRST' in line),None)
    if len(data['times'])>3:
        durations = sorted(data.pop('times'))
        data.update(seeks=len(durations),p95=durations[(len(durations)*95-1)//100],
                    worst=max(durations),over1s=sum(t>=1000 for t in durations),
                    memorySamples=[memory[int(len(memory)*q/10)] for q in range(1,10)])
    return dict(data,decodePeak=gpu.peak,MiB=round(peak/1048576),cpu=round(100*sum(cpu.values())/elapsed,1))


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('root')
    parser.add_argument('engine',choices=['edge','electron','mpv','native'])
    parser.add_argument('cases',type=int,nargs='+')
    parser.add_argument('--baseline',action='store_true')
    parser.add_argument('--overlay',action='store_true')
    parser.add_argument('--seconds',type=int,default=6)
    parser.add_argument('--seeks',type=int,default=3)
    args=parser.parse_args()
    if not 1<=args.seeks<=1000 or args.seconds<1:
        parser.error('Use 1 to 1000 seeks and a positive duration')
    files=videos(args.root)
    failed=False
    for index in args.cases:
        result=run(files[index],args)
        print(index,json.dumps(result),flush=True)
        failed |= 'error' in result
    raise SystemExit(int(failed))


