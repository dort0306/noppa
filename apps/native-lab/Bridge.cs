using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

// Production bridge mode for the native lab host. It owns one playback session
// per process, speaks only v1 JSONL on stdin/stdout, and keeps all diagnostics
// off stdout. Vue messages are mapped through a fixed command whitelist.
sealed class BridgeHost : Form {
    const int MaxLineBytes = 65536;
    const long MaxSafeInteger = 9007199254740991L;
    const int SeekToleranceMs = 1000;
    const int SeekTimeoutMs = 15000;
    const int StopTimeoutMs = 5000;
    const int ProgressIntervalMs = 100;
    const int StateIntervalMs = 45;

    readonly Panel video = new() { Dock = DockStyle.Fill, BackColor = Color.Black };
    // The owned overlay keeps Vue controls above libmpv's native child HWND.
    readonly Form layer = new() {
        FormBorderStyle = FormBorderStyle.None, ShowInTaskbar = false,
        StartPosition = FormStartPosition.Manual, BackColor = Color.Black
    };
    readonly WebView2 view = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.Transparent };
    readonly System.Windows.Forms.Timer timer = new() { Interval = 15 };
    readonly Stopwatch clock = Stopwatch.StartNew();
    static readonly bool Observe = Environment.GetEnvironmentVariable("NOPPA_OBSERVE") == "1";
    Mpv mpv = null!;
    bool coreCreated;
    bool uiReady;
    bool readySent;
    bool allowClose;
    bool disposed;
    bool full;
    bool opening;
    bool fileLoaded;
    bool seekIssued;
    bool restartSeen;
    bool started;
    bool pausedState = true;
    bool stopping;
    bool stopRequested;
    bool terminal;
    string session = "";
    string loadId = "";
    long seq;
    long lastValidMs = -1;
    long openResumeMs;
    long seekDeadline;
    long stopDeadline;
    long stopFinalMs;
    long lastProgressAt;
    long lastStateAt;
    Rectangle normal;
    readonly HashSet<string> seenRequests = new();
    public int Result;

    public BridgeHost() {
        Text = "Noppa · libmpv / Vue";
        ClientSize = new Size(960, 540);
        StartPosition = FormStartPosition.CenterScreen;
        Controls.Add(video);
        layer.Controls.Add(view);
        layer.FormClosed += (_, _) => {
            if (!allowClose && !disposed) BeginInvoke(new Action(Close));
        };
        Move += (_, _) => Align();
        Resize += (_, _) => Align();
        timer.Tick += (_, _) => Tick();
    }

    [DllImport("dwmapi.dll")]
    static extern int DwmExtendFrameIntoClientArea(IntPtr hwnd, int[] margins);

    void Align() {
        if (WindowState != FormWindowState.Minimized && IsHandleCreated)
            layer.Bounds = RectangleToScreen(ClientRectangle);
    }

    void Diagnostic(string text) => Console.Error.WriteLine("bridge: " + text);

    // Test-only sanitized property tap: track ids and decoder facts only, never
    // paths or history. It keeps stdout reserved for the JSONL protocol.
    void ObserveState(string action) {
        if (!Observe || mpv == null) return;
        try {
            Console.Error.WriteLine("observe " + JsonSerializer.Serialize(new Dictionary<string, object?> {
                ["action"] = action,
                ["aid"] = mpv.Get("aid"),
                ["sid"] = mpv.Get("sid"),
                ["hwdec"] = mpv.Get("hwdec-current")
            }));
        } catch { /* diagnostics must not affect playback */ }
    }

    // Serialize every protocol line to stdout. A broken parent pipe ends the
    // host quietly; it must never corrupt stdout with a diagnostic line.
    void WriteJson(object value) {
        try {
            Console.Out.WriteLine(JsonSerializer.Serialize(value));
            Console.Out.Flush();
        } catch (Exception ex) when (ex is IOException or ObjectDisposedException) {
            Diagnostic("parent pipe closed");
            allowClose = true;
            BeginInvoke(new Action(Close));
        }
    }

    void SendAck(string requestId, bool ok) =>
        WriteJson(new Dictionary<string, object?> {
            ["v"] = 1, ["type"] = "ack", ["requestId"] = requestId, ["ok"] = ok
        });

    void SendFact(string type, long positionMs, string? reason = null, string? error = null) {
        if (session.Length == 0 || loadId.Length == 0) return;
        var message = new Dictionary<string, object?> {
            ["v"] = 1, ["type"] = type, ["session"] = session, ["loadId"] = loadId,
            ["seq"] = ++seq, ["positionMs"] = Math.Clamp(positionMs, 0, MaxSafeInteger)
        };
        if (reason != null) message["reason"] = reason;
        if (error != null) message["error"] = error;
        WriteJson(message);
    }

    void PostVue(object value) {
        if (!coreCreated || view.CoreWebView2 == null) return;
        try { view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(value)); }
        catch { /* the UI is optional after playback has produced its terminal fact */ }
    }

    void MaybeReady() {
        if (readySent || !coreCreated || !uiReady || mpv == null) return;
        readySent = true;
        WriteJson(new Dictionary<string, object?> { ["v"] = 1, ["type"] = "ready" });
        timer.Start();
        _ = Task.Run(ReadParentInput);
    }

    protected override async void OnShown(EventArgs e) {
        base.OnShown(e);
        try {
            foreach (var name in new[] { "index.html", "overlay.js", "vue.global.prod.js" }) {
                if (!File.Exists(Path.Combine(AppContext.BaseDirectory, "ui", name)))
                    throw new FileNotFoundException("ui resource", name);
            }
            mpv = new Mpv(video.Handle, false, false, true);
            Align();
            layer.Show(this);
            if (DwmExtendFrameIntoClientArea(layer.Handle, [-1, -1, -1, -1]) != 0)
                throw new InvalidOperationException("composition");
            var env = await CoreWebView2Environment.CreateAsync(
                null, Path.Combine(AppContext.BaseDirectory, "webview-profile"));
            await view.EnsureCoreWebView2Async(env);
            var core = view.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.SetVirtualHostNameToFolderMapping(
                "noppa.invalid", Path.Combine(AppContext.BaseDirectory, "ui"),
                CoreWebView2HostResourceAccessKind.Deny);
            const string url = "https://noppa.invalid/index.html";
            core.NavigationStarting += (_, a) => a.Cancel = a.Uri != url;
            core.NewWindowRequested += (_, a) => a.Handled = true;
            core.WebMessageReceived += (_, a) => {
                if (a.Source == url) MessageFromVue(a.WebMessageAsJson);
            };
            core.ProcessFailed += (_, _) => Fail("webProcess");
            coreCreated = true;
            core.Navigate(url);
            MaybeReady();
        } catch (Exception ex) {
            Diagnostic("startup " + ex.GetType().Name);
            Result = 1;
            allowClose = true;
            Close();
        }
    }

    void Fail(string reason) {
        Diagnostic(reason);
        Result = 1;
        allowClose = true;
        Close();
    }

    // Fixed Vue vocabulary only. Paths, scripts and raw mpv commands are
    // intentionally absent, so a compromised page cannot escape the host.
    void MessageFromVue(string json) {
        try {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return;
            if (!root.TryGetProperty("cmd", out var cmdValue) || cmdValue.ValueKind != JsonValueKind.String)
                return;
            var cmd = cmdValue.GetString();
            switch (cmd) {
                case "ready":
                    uiReady = true;
                    MaybeReady();
                    break;
                case "pause":
                    if (!started || terminal) return;
                    mpv.Command("cycle", "pause");
                    ObserveState("pause");
                    break;
                case "audio":
                    if (terminal) return;
                    mpv.Command("cycle", "audio");
                    ObserveState("audio");
                    break;
                case "sub":
                    if (terminal) return;
                    mpv.Command("cycle", "sub");
                    ObserveState("sub");
                    break;
                case "seek":
                    if (terminal || !root.TryGetProperty("value", out var seekValue) ||
                        seekValue.ValueKind != JsonValueKind.Number || !seekValue.TryGetDouble(out var seekMs))
                        return;
                    var durationMs = mpv.TryNumber("duration", out var duration) && duration > 0
                        ? duration * 1000 : double.MaxValue;
                    mpv.Seek((long)Math.Clamp(seekMs, 0, durationMs));
                    ObserveState("seek");
                    break;
                case "volume":
                    if (!root.TryGetProperty("value", out var volumeValue) ||
                        volumeValue.ValueKind != JsonValueKind.Number || !volumeValue.TryGetDouble(out var volume))
                        return;
                    mpv.Command("set", "volume", Math.Clamp((int)Math.Round(volume), 0, 100).ToString());
                    break;
                case "full":
                    if (!full) normal = Bounds;
                    full = !full;
                    FormBorderStyle = full ? FormBorderStyle.None : FormBorderStyle.Sizable;
                    Bounds = full ? Screen.FromControl(this).Bounds : normal;
                    Align();
                    ObserveState("full");
                    break;
            }
        } catch (JsonException) {
            // Malformed UI messages are ignored; they never reach the protocol.
        } catch (Exception ex) {
            Diagnostic("ui command " + ex.GetType().Name);
        }
    }

    // Read stdin as bytes so a UTF-8 character split across chunks is decoded
    // only after the complete line has been bounded and assembled.
    void ReadParentInput() {
        try {
            using var input = Console.OpenStandardInput();
            var buffer = new byte[MaxLineBytes];
            var chunk = new byte[4096];
            var length = 0;
            int read;
            while ((read = input.Read(chunk, 0, chunk.Length)) > 0) {
                for (var i = 0; i < read; i++) {
                    var b = chunk[i];
                    if (b == (byte)'\n') {
                        var lineLength = length;
                        if (lineLength > 0 && buffer[lineLength - 1] == (byte)'\r') lineLength--;
                        if (lineLength > MaxLineBytes) throw new InvalidDataException("line too long");
                        string line;
                        try {
                            line = new UTF8Encoding(false, true).GetString(buffer, 0, lineLength);
                        } catch (DecoderFallbackException) {
                            throw new InvalidDataException("invalid utf8");
                        }
                        length = 0;
                        if (line.Length > 0) BeginInvoke(new Action(() => ProcessLine(line)));
                    } else {
                        if (length >= MaxLineBytes) throw new InvalidDataException("line too long");
                        buffer[length++] = b;
                    }
                }
            }
            // A trailing line without LF is a truncated protocol frame.
            if (length > 0) throw new InvalidDataException("truncated line");
            Post(() => ParentEof(), false);
        } catch (Exception ex) when (ex is IOException or InvalidDataException or ObjectDisposedException) {
            Diagnostic(ex is InvalidDataException ? "protocol " + ex.Message : "stdin closed");
            Post(() => {
                if (terminal) {
                    allowClose = true;
                    Close();
                } else if (session.Length > 0) {
                    ProtocolFailure();
                } else {
                    allowClose = true;
                    Close();
                }
            }, true);
        }
    }

    void Post(Action action, bool allowAfterClose) {
        try {
            if (IsHandleCreated && !disposed) BeginInvoke(action);
            else if (allowAfterClose) { /* the host is already shutting down */ }
        } catch (InvalidOperationException) {
            // The form may close between the background read and dispatch.
        }
    }

    void ParentEof() {
        if (terminal) {
            allowClose = true;
            Close();
            return;
        }
        if (session.Length > 0) {
            RequestStop();
            return;
        }
        allowClose = true;
        Close();
    }

    public void HostCancel() {
        if (!IsHandleCreated || disposed) return;
        BeginInvoke(new Action(() => {
            if (terminal) {
                allowClose = true;
                Close();
            } else if (session.Length > 0) {
                RequestStop();
            } else {
                allowClose = true;
                Close();
            }
        }));
    }

    void ProtocolFailure() {
        Diagnostic("protocol rejected");
        if (session.Length > 0 && !terminal) {
            EmitEnd("error", lastValidMs >= 0 ? lastValidMs : 0, "protocol");
            return;
        }
        allowClose = true;
        Close();
    }

    bool TryLong(JsonElement value, out long result) {
        result = 0;
        return value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out result) &&
            result >= 0 && result <= MaxSafeInteger;
    }

    bool TryString(JsonElement root, string name, out string value) {
        value = "";
        if (!root.TryGetProperty(name, out var element) || element.ValueKind != JsonValueKind.String)
            return false;
        value = element.GetString() ?? "";
        return value.Length > 0;
    }

    void ProcessLine(string line) {
        if (disposed) return;
        try {
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !root.TryGetProperty("v", out var version) || version.ValueKind != JsonValueKind.Number ||
                !version.TryGetInt32(out var versionNumber) || versionNumber != 1 ||
                !root.TryGetProperty("type", out var typeElement) || typeElement.ValueKind != JsonValueKind.String)
                throw new InvalidDataException("envelope");
            var type = typeElement.GetString();
            if (!TryString(root, "requestId", out var requestId))
                throw new InvalidDataException("requestId");
            // Duplicate commands are dropped without emitting a second ack.
            if (!seenRequests.Add(requestId)) return;
            switch (type) {
                case "open": {
                    if (!TryString(root, "session", out var nextSession) ||
                        !TryString(root, "loadId", out var nextLoadId) ||
                        !TryString(root, "path", out var path) ||
                        !root.TryGetProperty("resumeMs", out var resumeValue) ||
                        !TryLong(resumeValue, out var resumeMs))
                        throw new InvalidDataException("open fields");
                    if (opening || started || terminal || session.Length > 0) {
                        SendAck(requestId, false);
                        return;
                    }
                    session = nextSession;
                    loadId = nextLoadId;
                    seq = 0;
                    lastValidMs = -1;
                    openResumeMs = resumeMs;
                    opening = true;
                    fileLoaded = false;
                    seekIssued = false;
                    restartSeen = false;
                    started = false;
                    pausedState = true;
                    stopping = false;
                    stopRequested = false;
                    terminal = false;
                    lastProgressAt = 0;
                    seekDeadline = clock.ElapsedMilliseconds + SeekTimeoutMs;
                    try {
                        mpv.Command("set", "pause", "yes");
                        // Limit playback to the selected half-open file range.
                        if (root.TryGetProperty("endMs", out var endValue) && TryLong(endValue, out var endMs))
                            mpv.Command("set", "end", (endMs / 1000.0).ToString(System.Globalization.CultureInfo.InvariantCulture));
                        mpv.Command("loadfile", path, "replace");
                        SendAck(requestId, true);
                    } catch {
                        SendAck(requestId, false);
                        EmitEnd("error", 0, "load command failed");
                    }
                    break;
                }
                case "seek": {
                    if (!root.TryGetProperty("ms", out var msValue) || !TryLong(msValue, out var ms))
                        throw new InvalidDataException("seek fields");
                    if (!started || terminal) {
                        SendAck(requestId, false);
                        return;
                    }
                    mpv.Seek(ms);
                    SendAck(requestId, true);
                    break;
                }
                case "stop": {
                    SendAck(requestId, true);
                    RequestStop();
                    break;
                }
                default:
                    throw new InvalidDataException("type");
            }
        } catch (Exception ex) when (ex is JsonException or InvalidDataException) {
            ProtocolFailure();
        } catch (Exception ex) {
            Diagnostic("command " + ex.GetType().Name);
            ProtocolFailure();
        }
    }

    // Convert the media clock to integer milliseconds exactly once per sample.
    long PositionNow() {
        if (mpv != null && mpv.TryNumber("time-pos", out var seconds) && seconds >= 0) {
            var ms = (long)Math.Round(seconds * 1000);
            lastValidMs = ms;
            return ms;
        }
        return lastValidMs;
    }

    void RequestStop() {
        if (terminal || stopping) return;
        stopRequested = true;
        stopping = true;
        stopDeadline = clock.ElapsedMilliseconds + StopTimeoutMs;
        stopFinalMs = PositionNow();
        try { mpv.Command("stop"); }
        catch { EmitEnd("error", lastValidMs >= 0 ? lastValidMs : 0, "stop failed"); }
    }

    void EmitEnd(string reason, long positionMs, string? error = null) {
        if (terminal) return;
        terminal = true;
        stopping = false;
        opening = false;
        SendFact("end", positionMs, reason, error);
        allowClose = true;
        // Exit only after stdout has been flushed, so the parent observes the end.
        BeginInvoke(new Action(Close));
    }

    void HandleMpvEvent(int id, IntPtr data, int error) {
        if (id == 8) { // MPV_EVENT_FILE_LOADED
            fileLoaded = true;
            if (!seekIssued) {
                seekIssued = true;
                mpv.Seek(openResumeMs);
            }
            return;
        }
        if (id == 21) { // MPV_EVENT_PLAYBACK_RESTART
            if (seekIssued) restartSeen = true;
            return;
        }
        if (id != 7) return; // MPV_EVENT_END_FILE
        var reason = mpv.EndReason(data);
        if (reason == 0) {
            // EOF is the only path that may mark an item watched.
            EmitEnd("eof", lastValidMs >= 0 ? lastValidMs : 0);
        } else if (reason == 1 || reason == 2) {
            EmitEnd("stop", stopRequested && stopFinalMs >= 0 ? stopFinalMs :
                (lastValidMs >= 0 ? lastValidMs : 0));
        } else {
            EmitEnd("error", lastValidMs >= 0 ? lastValidMs : 0,
                error != 0 || reason == 3 ? "decode failed" : "unexpected end");
        }
    }

    void Tick() {
        if (disposed || mpv == null) return;
        var now = clock.ElapsedMilliseconds;
        for (int id; (id = mpv.PollEvent(out var data, out var error)) != 0;)
            HandleMpvEvent(id, data, error);
        if (terminal) return;
        if (opening) {
            if (!fileLoaded || !seekIssued) {
                if (now > seekDeadline) EmitEnd("error", lastValidMs >= 0 ? lastValidMs : 0, "seek timeout");
                return;
            }
            if (restartSeen && mpv.TryNumber("time-pos", out var seconds) && seconds >= 0) {
                var position = (long)Math.Round(seconds * 1000);
                if (Math.Abs(position - openResumeMs) <= SeekToleranceMs) {
                    lastValidMs = position;
                    mpv.Command("set", "pause", "no");
                    opening = false;
                    started = true;
                    pausedState = false;
                    SendFact("started", position);
                    SendFact("progress", position);
                    lastProgressAt = now;
                    ObserveState("started");
                }
            }
            if (now > seekDeadline) EmitEnd("error", lastValidMs >= 0 ? lastValidMs : 0, "seek timeout");
            return;
        }
        if (started && !stopping) {
            var pausedNow = mpv.Get("pause") == "yes";
            if (pausedNow != pausedState) {
                pausedState = pausedNow;
                var position = PositionNow();
                if (position >= 0) SendFact(pausedNow ? "paused" : "started", position);
            }
            if (now - lastProgressAt >= ProgressIntervalMs &&
                mpv.TryNumber("time-pos", out var seconds) && seconds >= 0) {
                lastProgressAt = now;
                var position = PositionNow();
                if (position >= 0) SendFact("progress", position);
            }
        }
        if (stopping && now > stopDeadline)
            EmitEnd("error", lastValidMs >= 0 ? lastValidMs : 0, "stop timeout");
        if (started && now - lastStateAt >= StateIntervalMs) {
            lastStateAt = now;
            var position = PositionNow();
            var durationMs = mpv.TryNumber("duration", out var duration) && duration > 0
                ? (long)Math.Round(duration * 1000) : 0;
            PostVue(new {
                time = position >= 0 ? position : 0,
                duration = durationMs,
                paused = mpv.Get("pause") == "yes"
            });
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e) {
        if (!allowClose) {
            e.Cancel = true;
            if (terminal) {
                allowClose = true;
                BeginInvoke(new Action(Close));
            } else if (session.Length > 0) {
                RequestStop();
            } else {
                allowClose = true;
                BeginInvoke(new Action(Close));
            }
            return;
        }
        base.OnFormClosing(e);
    }

    protected override void OnFormClosed(FormClosedEventArgs e) {
        disposed = true;
        timer.Stop();
        if (!layer.IsDisposed) layer.Close();
        mpv?.Dispose();
        base.OnFormClosed(e);
    }
}
