using System.Runtime.InteropServices;
using System.Globalization;

// Thin x64 libmpv C-ABI adapter. Keep names, handles and event processing out of Vue.
sealed class Mpv : IDisposable {
    const string Lib = "libmpv-2.dll";
    [DllImport(Lib)] static extern IntPtr mpv_create();
    [DllImport(Lib)] static extern int mpv_initialize(IntPtr h);
    [DllImport(Lib)] static extern int mpv_set_option_string(IntPtr h,string name,string value);
    [DllImport(Lib)] static extern IntPtr mpv_get_property_string(IntPtr h,string name);
    [DllImport(Lib)] static extern int mpv_command(IntPtr h,IntPtr[] args);
    [DllImport(Lib)] static extern IntPtr mpv_wait_event(IntPtr h,double seconds);
    [DllImport(Lib)] static extern void mpv_free(IntPtr p);
    [DllImport(Lib)] static extern void mpv_terminate_destroy(IntPtr h);
    IntPtr handle = mpv_create();

    public Mpv(IntPtr parent,bool muted,bool capture,bool idle=false) {
        if(handle==0) throw new Exception("mpv_create");
        // WID binds the video output to a child of the WinForms panel.
        Option("wid",parent.ToInt64().ToString());
        Option("config","no"); Option("osc","no"); Option("input-default-bindings","no");
        Option("sub-auto","no"); Option("vo","gpu"); Option("gpu-api","d3d11");
        Option("hwdec",capture?"no":"auto-safe"); Option("volume",muted?"0":"50");
        if(idle) {
            // The bridge creates the decoder before loading and keeps the file
            // paused until the requested resume position is confirmed.
            Option("idle","yes"); Option("pause","yes");
        }
        if(capture) {
            Option("pause","yes"); Option("audio","no"); Option("hr-seek-demuxer-offset","8");
        }
        if(mpv_initialize(handle)<0) throw new Exception("mpv_initialize");
    }
    void Option(string name,string value) {
        if(mpv_set_option_string(handle,name,value)<0) throw new Exception(name);
    }
    public string Get(string key) {
        var p=mpv_get_property_string(handle,key);
        if(p==0) return "";
        try { return Marshal.PtrToStringUTF8(p)??""; }
        finally { mpv_free(p); }
    }
    public double Number(string key) => double.TryParse(Get(key),NumberStyles.Float,CultureInfo.InvariantCulture,out var x)?x:0;
    // Keep "property unavailable" distinct from a real zero media clock sample.
    public bool TryNumber(string key,out double value) =>
        double.TryParse(Get(key),NumberStyles.Float,CultureInfo.InvariantCulture,out value) &&
        double.IsFinite(value);
    public int Time => (int)Math.Round(Number("time-pos")*1000);
    // Use separate UTF-8 arguments for arbitrary filenames, never command text.
    public void Command(params string[] words) {
        var args=new IntPtr[words.Length+1];
        try {
            for(int i=0;i<words.Length;i++) args[i]=Marshal.StringToCoTaskMemUTF8(words[i]);
            if(mpv_command(handle,args)<0) throw new Exception(words[0]);
        } finally { foreach(var p in args) Marshal.FreeCoTaskMem(p); }
    }
    public void Seek(long ms) => Command("seek",(ms/1000.0).ToString(CultureInfo.InvariantCulture),"absolute+exact");
    public int Poll() => PollEvent(out _,out _);
    // Expose the event payload needed to distinguish EOF, stop and decode errors
    // without letting the rest of the host depend on libmpv's C structs.
    public int PollEvent(out IntPtr data,out int error) {
        var p=mpv_wait_event(handle,0);
        int id=Marshal.ReadInt32(p);
        error=Marshal.ReadInt32(p,4);
        data=Marshal.ReadIntPtr(p,16);
        return id;
    }
    public int EndReason(IntPtr data) => data==0 ? -1 : Marshal.ReadInt32(data,0);
    public void Dispose() {
        if(handle!=0) mpv_terminate_destroy(handle);
        handle=0;
    }
}
