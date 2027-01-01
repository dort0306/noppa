using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Web.WebView2.Core;

sealed class Player : Form {
    readonly Panel video = new(){Dock=DockStyle.Fill,BackColor=Color.Black};
    // The owned surface keeps HTML input above mpv's native child HWND.
    readonly Form layer = new(){FormBorderStyle=FormBorderStyle.None,ShowInTaskbar=false,
        StartPosition=FormStartPosition.Manual,BackColor=Color.Black};
    readonly WebView2 view = new(){Dock=DockStyle.Fill,DefaultBackgroundColor=Color.Transparent};
    readonly System.Windows.Forms.Timer timer = new(){Interval=15};
    readonly string movie;
    readonly JsonElement? bench;
    readonly int[][]? points;
    readonly int[] targets;
    readonly Stopwatch clock = Stopwatch.StartNew();
    readonly List<long> delays = new();
    Mpv mpv = null!;
    bool ready, loaded, full, waiting, finishing, closing;
    Rectangle normal;
    long lastState, started, next, first, uiReady, sample;
    int index, drops, position;
    public int Result;
    public Player(string path) {
        movie=Path.GetFullPath(path);
        if(Environment.GetEnvironmentVariable("NOPPA_BENCH") is string json)
            bench=JsonSerializer.Deserialize<JsonElement>(json);
        if(Environment.GetEnvironmentVariable("NOPPA_POINTS") is string frames)
            points=JsonSerializer.Deserialize<int[][]>(frames);
        targets=bench?.GetProperty("targets").Deserialize<int[]>()??[];
        Text="Noppa · libmpv / Vue"; ClientSize=new Size(960,540);
        StartPosition=FormStartPosition.CenterScreen;
        Controls.Add(video); layer.Controls.Add(view);
        // Alt+F4 can reach the owned overlay while a Vue control has focus.
        layer.FormClosed+=(_,_)=>{if(!closing) BeginInvoke(Close);};
        Move+=(_,_)=>Align(); Resize+=(_,_)=>Align();
        timer.Tick+=(_,_)=>Tick();
    }
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    static extern int DwmExtendFrameIntoClientArea(IntPtr hwnd,int[] margins);
    void Align() {
        if(WindowState!=FormWindowState.Minimized && IsHandleCreated)
            layer.Bounds=RectangleToScreen(ClientRectangle);
    }
    void Stage(string s) => Console.WriteLine("stage "+s);
    protected override async void OnShown(EventArgs e) {
        base.OnShown(e);
        try {
            mpv=new Mpv(video.Handle,bench!=null||points!=null||Environment.GetEnvironmentVariable("NOPPA_UI_CHECK")=="1",points!=null);
            Stage("open");
            mpv.Command("loadfile",movie,"replace");
            timer.Start();
            // A color key alone left an opaque browser background over the child HWND.
            Align(); layer.Show(this);
            if(DwmExtendFrameIntoClientArea(layer.Handle,[-1,-1,-1,-1])!=0) {Fail("composition");return;}
            // Serve only the three local application resources. Never pass paths to JS.
            var env=await CoreWebView2Environment.CreateAsync(null,Path.GetFullPath(".temp/native-profile"));
            await view.EnsureCoreWebView2Async(env);
            var core=view.CoreWebView2;
            core.Settings.AreDevToolsEnabled=false;
            core.Settings.AreDefaultContextMenusEnabled=false;
            core.SetVirtualHostNameToFolderMapping("noppa.invalid",Path.Combine(AppContext.BaseDirectory,"ui"),CoreWebView2HostResourceAccessKind.Deny);
            const string url="https://noppa.invalid/index.html";
            core.NavigationStarting+=(_,a)=>a.Cancel=a.Uri!=url;
            core.NewWindowRequested+=(_,a)=>a.Handled=true;
            core.WebMessageReceived+=(_,a)=>{if(a.Source==url) MessageFromVue(a.WebMessageAsJson);};
            core.ProcessFailed+=(_,_)=>Fail("webProcess");
            core.Navigate(url);
        } catch(Exception ex) { Fail(ex.GetType().Name+"_"+ex.HResult); }
    }
    void Fail(string reason) {
        Stage(reason); Result=1; Close();
    }
    void Post(object value) => view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(value));
    long SinceLaunch() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()-(bench?.GetProperty("start").GetInt64()??0);
    void MessageFromVue(string json) {
        var msg=JsonSerializer.Deserialize<JsonElement>(json);
        var cmd=msg.GetProperty("cmd").GetString();
        switch(cmd) {
            case "ready":
                ready=true;uiReady=SinceLaunch();Stage("vue");
                if(Environment.GetEnvironmentVariable("NOPPA_UI_CHECK")=="1") CheckControls();
                break;
            case "pause": mpv.Command("cycle","pause");break;
            case "audio": mpv.Command("cycle","audio");break;
            case "sub": mpv.Command("cycle","sub");break;
            case "seek": mpv.Seek(Math.Clamp(msg.GetProperty("value").GetInt32(),0,(int)(mpv.Number("duration")*1000)));break;
            case "volume": mpv.Command("set","volume",Math.Clamp(msg.GetProperty("value").GetInt32(),0,100).ToString());break;
            case "full":
                if(!full) normal=Bounds;
                full=!full;
                FormBorderStyle=full?FormBorderStyle.None:FormBorderStyle.Sizable;
                Bounds=full?Screen.FromControl(this).Bounds:normal;Align();break;
            case "stats" when finishing:
                var delta=mpv.Time-position;
                var frames=msg.GetProperty("frames").GetInt32();
                var result=new {first,uiReady,times=delays,delta,overlayFrames=frames,
                    gaps=msg.GetProperty("gaps").GetInt32(),drops=(int)mpv.Number("frame-drop-count")-drops,
                    hwdec=mpv.Get("hwdec-current"),version=mpv.Get("mpv-version")};
                if(delta<bench!.Value.GetProperty("duration").GetInt32()*0.9 || frames==0) Fail("stalled");
                else { Console.WriteLine("PASS "+JsonSerializer.Serialize(result));Close(); }
                break;
        }
    }
    // Drive actual Vue events and check native state on the two-audio test clip.
    async void CheckControls() {
        try {
            while(!loaded) await Task.Delay(50);
            async Task Click(string js) {
                await view.ExecuteScriptAsync(js);
                await Task.Delay(450);
            }
            void Require(bool condition,string name) {
                if(!condition) throw new Exception(name);
                Stage(name);
            }
            await Click("document.getElementById('pauseButton').click()");
            Require(mpv.Get("pause")=="yes","pause");
            await Click("(()=>{const r=document.querySelector('#bar input');r.value=5000;r.dispatchEvent(new Event('change'))})()");
            Require(Math.Abs(mpv.Time-5000)<200,"seek");
            var aid=mpv.Get("aid");
            await Click("document.querySelectorAll('#bar button')[1].click()");
            Require(mpv.Get("aid")!=aid,"audio");
            var sid=mpv.Get("sid");
            await Click("document.querySelectorAll('#bar button')[2].click()");
            Require(mpv.Get("sid")!=sid,"subtitle");
            await Click("document.getElementById('comments').click()");
            Require(await view.ExecuteScriptAsync("document.getElementById('comments').classList.contains('on')")=="false","toggle");
            await Click("document.querySelector('#bar button:last-child').click()");
            Require(full && layer.Bounds==RectangleToScreen(ClientRectangle),"fullscreen");
            await Click("document.querySelector('#bar button:last-child').click()");
            Require(!full && layer.Bounds==RectangleToScreen(ClientRectangle),"restore");
            await Click("document.getElementById('pauseButton').click()");
            Require(mpv.Get("pause")=="no" && mpv.Time>5100,"resume");
            Console.WriteLine("PASS controls");Close();
        } catch(Exception ex) {Fail("control_"+ex.Message);}
    }
    void Tick() {
        long now=clock.ElapsedMilliseconds;
        // MPV_EVENT_PLAYBACK_RESTART is emitted after the initial load and each seek.
        for(int id;(id=mpv.Poll())!=0;) {
            if(id==7) { if(bench!=null||points!=null) Fail("end"); else Close();return; }
            if(id!=21) continue;
            if(!loaded) { loaded=true;first=SinceLaunch();Stage("video");next=now+250; }
            else if(waiting) {
                if(Math.Abs(mpv.Time-lastTarget)>1500) {Fail("seekPosition");return;}
                waiting=false;
                delays.Add(now-started);
                next=now+250;
                if(points==null) index++;
            }
        }
        if(now>30000 && (!ready||!loaded)) { Fail("startupTimeout");return; }
        if(!ready||!loaded) return;
        if(now-lastState>=45) {
            lastState=now;
            Post(new {time=mpv.Time,duration=(int)(mpv.Number("duration")*1000),paused=mpv.Get("pause")=="yes"});
        }
        if(waiting && now-started>12000) { Fail("seekTimeout");return; }
        if(waiting||finishing||now<next) return;
        if(points!=null) {
            // Pair native and clean frames at the real paused PTS for the shared comparator.
            if(delays.Count>index) {
                int pts=mpv.Time;
                var folder=Environment.GetEnvironmentVariable("NOPPA_CAPTURE_DIR")!;
                mpv.Command("screenshot-to-file",Path.Combine(folder,$"native-{index}.png"),"subtitles");
                mpv.Command("screenshot-to-file",Path.Combine(folder,$"base-{index}.png"),"video");
                Console.WriteLine($"[compare] PTS {index+1} {pts} {mpv.Get("sid")}");
                if(++index==points.Length) {Close();return;}
            }
            mpv.Command("set","sid",(points[index][0]+1).ToString());
            BeginSeek(points[index][1]);return;
        }
        if(bench==null) return;
        if(index<targets.Length) {BeginSeek(targets[index]);return;}
        if(sample==0) {
            sample=now;drops=(int)mpv.Number("frame-drop-count");position=mpv.Time;
            Post(new{cmd="reset"});
        } else if(now-sample>=bench.Value.GetProperty("duration").GetInt32()) {
            finishing=true;Post(new{cmd="stats"});
        }
    }
    int lastTarget;
    void BeginSeek(int target) {
        lastTarget=target;
        waiting=true;started=clock.ElapsedMilliseconds;mpv.Seek(target);
    }
    protected override void OnFormClosing(FormClosingEventArgs e) {
        closing=true;
        timer.Stop();layer.Close();mpv?.Dispose();base.OnFormClosing(e);
    }
}

static class Program {
    [STAThread]
    static int Main(string[] args) {
        // Independent production bridge entry: no media path is accepted here,
        // and stdout is reserved exclusively for the JSONL protocol.
        if(args.Length==1 && args[0]=="--bridge") {
            Console.OutputEncoding=new System.Text.UTF8Encoding(false);
            ApplicationConfiguration.Initialize();
            Application.ThreadException+=(_,e)=>{
                Console.Error.WriteLine("bridge: ui "+e.Exception.GetType().Name);
                Environment.Exit(1);
            };
            using var bridge=new BridgeHost();
            Console.CancelKeyPress+=(_,e)=>{e.Cancel=true;bridge.HostCancel();};
            Application.Run(bridge);
            return bridge.Result;
        }
        if(args.Length!=1 || !File.Exists(args[0])) return 2;
        ApplicationConfiguration.Initialize();
        Application.ThreadException+=(_,e)=>{Console.WriteLine("stage "+e.Exception.GetType().Name);Environment.Exit(1);};
        using var form=new Player(args[0]);
        Application.Run(form);
        return form.Result;
    }
}
