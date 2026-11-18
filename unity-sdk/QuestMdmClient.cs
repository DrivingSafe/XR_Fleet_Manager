// Quest MDM — Unity SDK
//
// 콘텐츠 앱 ↔ Quest MDM Agent(com.questmdm.agent) 루프백 연동.
//   · 127.0.0.1:29000 TCP, 줄 단위(\n) JSON  (프로토콜: docs/ARCHITECTURE.md 4.3)
//   · 연결 직후 HELLO, 이후 2초 주기 PING → Agent 가 PONG 응답
//   · Agent → 앱: LOAD_SCENE(씬 전환) / QUIT(Application.Quit)
//   · Agent 는 6초간 PING 이 없으면 연결을 끊고 sdkConnected=false 로 보고한다.
//
// 사용법
//   1) 이 파일을 Assets/ 아래 아무 곳에 넣으면 끝 — Android 실기 빌드에서 앱 시작 시 자동 기동된다.
//   2) Player Settings ▸ Other Settings ▸ Internet Access = Require  (INTERNET 권한 필수)
//   3) (선택) 씬 전환/종료 직전 처리가 필요하면 아래 훅을 설정:
//        QuestMdmClient.SceneHandler = idx => MySceneLoader.Load(idx);
//        QuestMdmClient.QuitHandler  = () => { SaveProgress(); return true; }; // false 반환 시 종료 취소
//
// 스레딩: 소켓 I/O 는 백그라운드 스레드, Unity API 호출(씬 전환/종료/이벤트)은 전부 메인 스레드(Update)에서 수행.

using System;
using System.Collections;
using System.Collections.Concurrent;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using UnityEngine;
using UnityEngine.Experimental.Rendering;
using UnityEngine.Rendering;
using UnityEngine.SceneManagement;

namespace QuestMdm
{
    [DefaultExecutionOrder(-1000)]
    public sealed class QuestMdmClient : MonoBehaviour
    {
        public const string SdkVersion = "1.0";
        public const string Host = "127.0.0.1";
        public const int Port = 29000;               // 9000 은 Horizon OS SELinux 가 일반 앱 bind 를 차단
        const int PingIntervalMs = 2000;
        const int PongTimeoutMs = 6000;              // Agent 측 타임아웃과 동일
        const int ConnectTimeoutMs = 1000;
        const int ReconnectDelayMs = 2000;

        // ───────────── 공개 API ─────────────

        /// <summary>Agent 와 연결되어 있고 최근 6초 내 PONG 을 받았는가</summary>
        public static bool IsConnected => _instance != null && _instance._connected;

        /// <summary>연결 상태 변화 (메인 스레드에서 호출)</summary>
        public static event Action<bool> ConnectionChanged;

        /// <summary>씬 전환 요청 처리기. null 이면 SceneManager.LoadScene(index)</summary>
        public static Action<int> SceneHandler;

        /// <summary>종료 요청 처리기. false 를 반환하면 종료하지 않는다. null 이면 즉시 종료</summary>
        public static Func<bool> QuitHandler;

        /// <summary>수동 기동 (자동 기동을 끈 경우 / 에디터 테스트용)</summary>
        public static void Begin()
        {
            if (_instance != null) return;
            var go = new GameObject("[QuestMdmClient]");
            DontDestroyOnLoad(go);
            _instance = go.AddComponent<QuestMdmClient>();
        }

#if UNITY_ANDROID && !UNITY_EDITOR
        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
        static void AutoStart() => Begin();
#endif

        // ───────────── 내부 구현 ─────────────

        static QuestMdmClient _instance;

        readonly ConcurrentQueue<Action> _mainThread = new ConcurrentQueue<Action>();
        readonly ConcurrentQueue<string> _outboundFrames = new ConcurrentQueue<string>();
        Thread _worker;
        volatile bool _running;
        volatile bool _connected;
        bool _lastReportedConnected;
        TcpClient _client;
        long _lastPongTicks;
        string _packageName;

        // ── 미러링 상태 ──
        volatile bool _mirrorEnabled;
        volatile int _mirrorFps = 1;
        volatile int _mirrorWidth = 320;
        volatile int _mirrorHeight = 180;
        volatile int _mirrorQuality = 50;
        RenderTexture _captureRt;
        bool _readbackInFlight;
        long _nextCaptureMs;

        void Awake()
        {
            if (_instance != null && _instance != this)
            {
                Destroy(gameObject);
                return;
            }
            _instance = this;
            _packageName = Application.identifier; // 메인 스레드에서만 접근 가능
            _running = true;
            _worker = new Thread(WorkerLoop) { IsBackground = true, Name = "QuestMdmClient" };
            _worker.Start();
            StartCoroutine(CaptureLoop());
        }

        void Update()
        {
            while (_mainThread.TryDequeue(out var action))
            {
                try { action(); }
                catch (Exception e) { Debug.LogException(e); }
            }

            if (_connected != _lastReportedConnected)
            {
                _lastReportedConnected = _connected;
                Debug.Log($"[QuestMdm] agent {(_connected ? "connected" : "disconnected")}");
                try { ConnectionChanged?.Invoke(_connected); }
                catch (Exception e) { Debug.LogException(e); }
            }
        }

        void OnDestroy()
        {
            _running = false;
            _mirrorEnabled = false;
            CloseClient();
            ReleaseCaptureRt();
            if (_instance == this) _instance = null;
        }

        void OnApplicationQuit()
        {
            _running = false;
            _mirrorEnabled = false;
            CloseClient();
        }

        void ReleaseCaptureRt()
        {
            if (_captureRt != null)
            {
                _captureRt.Release();
                Destroy(_captureRt);
                _captureRt = null;
            }
        }

        // ── 백그라운드: 연결 → HELLO → PING 루프 (끊기면 재연결) ──

        void WorkerLoop()
        {
            while (_running)
            {
                try { RunSession(); }
                catch (Exception) { /* Agent 미기동/끊김: 조용히 재시도 */ }
                finally
                {
                    _connected = false;
                    CloseClient();
                }
                SleepWhileRunning(ReconnectDelayMs);
            }
        }

        void RunSession()
        {
            var client = new TcpClient { NoDelay = true };
            var connect = client.BeginConnect(Host, Port, null, null);
            if (!connect.AsyncWaitHandle.WaitOne(ConnectTimeoutMs) || !client.Connected)
            {
                client.Close();
                return;
            }
            client.EndConnect(connect);
            _client = client;

            var stream = client.GetStream();
            Volatile.Write(ref _lastPongTicks, NowMs());

            Send(stream, "{\"type\":\"HELLO\",\"packageName\":\"" + Escape(_packageName) +
                         "\",\"sdkVersion\":\"" + SdkVersion + "\"}");

            var reader = new Thread(() => ReadLoop(stream)) { IsBackground = true, Name = "QuestMdmClient.Read" };
            reader.Start();
            _connected = true;

            long nextPingMs = 0;
            while (_running && _client == client && client.Connected)
            {
                var now = NowMs();
                if (now >= nextPingMs)
                {
                    Send(stream, "{\"type\":\"PING\",\"timestamp\":" + DateTimeOffset.UtcNow.ToUnixTimeSeconds() + "}");
                    nextPingMs = now + PingIntervalMs;
                }

                while (_outboundFrames.TryDequeue(out var frameJson))
                {
                    Send(stream, frameJson);
                }

                if (NowMs() - Volatile.Read(ref _lastPongTicks) > PongTimeoutMs)
                    break; // PONG 끊김 → 재연결

                Thread.Sleep(10);
            }
            _mirrorEnabled = false;
        }

        void ReadLoop(NetworkStream stream)
        {
            try
            {
                var sr = new StreamReader(stream, Encoding.UTF8);
                string line;
                while (_running && (line = sr.ReadLine()) != null)
                {
                    Volatile.Write(ref _lastPongTicks, NowMs()); // 어떤 수신이든 생존 신호
                    HandleLine(line);
                }
            }
            catch (Exception) { /* 소켓 종료 */ }
            finally { _connected = false; CloseClient(); }
        }

        void HandleLine(string line)
        {
            if (string.IsNullOrWhiteSpace(line)) return;
            Envelope msg;
            try { msg = JsonUtility.FromJson<Envelope>(line); }
            catch { return; }
            if (msg == null) return;

            switch (msg.type)
            {
                case "LOAD_SCENE":
                    var index = msg.sceneIndex;
                    _mainThread.Enqueue(() => LoadScene(index));
                    break;
                case "SET_MIRROR":
                    _mirrorEnabled = msg.enabled;
                    if (msg.enabled)
                    {
                        _mirrorFps = Mathf.Clamp(msg.fps > 0 ? msg.fps : 1, 1, 60);
                        _mirrorWidth = Mathf.Clamp(msg.width > 0 ? msg.width : 320, 160, 1280);
                        _mirrorHeight = Mathf.Clamp(msg.height > 0 ? msg.height : 180, 90, 720);
                        _mirrorQuality = Mathf.Clamp(msg.quality > 0 ? msg.quality : 50, 10, 95);
                        _nextCaptureMs = 0;
                    }
                    break;
                case "QUIT":
                    _mainThread.Enqueue(DoQuit);
                    break;
                // PONG: 위에서 생존 신호로 처리됨
            }
        }

        // ── 화면 캡처 (VR 프레임레이트 영향 최소화: GPU 비동기 리드백 + 백그라운드 JPEG 인코딩) ──

        IEnumerator CaptureLoop()
        {
            var eof = new WaitForEndOfFrame();
            while (_running)
            {
                yield return eof;
                if (!_connected || !_mirrorEnabled || _readbackInFlight || _outboundFrames.Count >= 2)
                    continue;

                var now = NowMs();
                if (now < _nextCaptureMs) continue;
                _nextCaptureMs = now + (1000 / Math.Max(1, _mirrorFps));

                int w = _mirrorWidth;
                int h = _mirrorHeight;
                int q = _mirrorQuality;
                if (_captureRt == null || _captureRt.width != w || _captureRt.height != h)
                {
                    ReleaseCaptureRt();
                    _captureRt = new RenderTexture(w, h, 0, RenderTextureFormat.ARGB32) { name = "QuestMdmCapture" };
                    _captureRt.Create();
                }

                ScreenCapture.CaptureScreenshotIntoRenderTexture(_captureRt);
                _readbackInFlight = true;
                AsyncGPUReadback.Request(_captureRt, 0, TextureFormat.RGBA32, req =>
                {
                    _readbackInFlight = false;
                    if (req.hasError || !_running || !_connected || !_mirrorEnabled) return;
                    var raw = req.GetData<byte>().ToArray();
                    ThreadPool.QueueUserWorkItem(_ =>
                    {
                        try
                        {
                            var jpg = ImageConversion.EncodeArrayToJPG(raw, GraphicsFormat.R8G8B8A8_UNorm, (uint)w, (uint)h, 0, q);
                            if (jpg == null || jpg.Length == 0) return;
                            var b64 = Convert.ToBase64String(jpg);
                            var ts = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                            var json = "{\"type\":\"FRAME\",\"timestamp\":" + ts + ",\"width\":" + w + ",\"height\":" + h + ",\"data\":\"" + b64 + "\"}";
                            if (_outboundFrames.Count < 2) _outboundFrames.Enqueue(json);
                        }
                        catch { /* ignore frame encode error */ }
                    });
                });
            }
        }

        // ── 메인 스레드 동작 ──

        static void LoadScene(int index)
        {
            Debug.Log($"[QuestMdm] LOAD_SCENE {index}");
            if (SceneHandler != null) { SceneHandler(index); return; }
            if (index < 0 || index >= SceneManager.sceneCountInBuildSettings)
            {
                Debug.LogWarning($"[QuestMdm] scene index {index} is not in Build Settings (count={SceneManager.sceneCountInBuildSettings})");
                return;
            }
            SceneManager.LoadScene(index);
        }

        static void DoQuit()
        {
            Debug.Log("[QuestMdm] QUIT requested");
            if (QuitHandler != null && !QuitHandler()) return;
            Application.Quit();
#if UNITY_EDITOR
            UnityEditor.EditorApplication.isPlaying = false;
#endif
        }

        // ── 유틸 ──

        static void Send(NetworkStream stream, string json)
        {
            var bytes = Encoding.UTF8.GetBytes(json + "\n");
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush();
        }

        void CloseClient()
        {
            var c = _client;
            _client = null;
            try { c?.Close(); } catch { /* ignore */ }
        }

        void SleepWhileRunning(int ms)
        {
            var end = NowMs() + ms;
            while (_running && NowMs() < end) Thread.Sleep(50);
        }

        // 단조 증가 ms 시계 (Environment.TickCount64 는 구버전 Unity 에서 미지원)
        static readonly System.Diagnostics.Stopwatch Clock = System.Diagnostics.Stopwatch.StartNew();
        static long NowMs() => Clock.ElapsedMilliseconds;

        static string Escape(string s) => (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");

#pragma warning disable 0649 // JsonUtility 가 리플렉션으로 채우는 필드
        [Serializable]
        class Envelope
        {
            public string type;
            public long timestamp;
            public int sceneIndex;
            public bool enabled;
            public int fps;
            public int width;
            public int height;
            public int quality;
        }
#pragma warning restore 0649
    }

}
