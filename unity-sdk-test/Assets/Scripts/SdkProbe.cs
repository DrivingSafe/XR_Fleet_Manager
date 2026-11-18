using QuestMdm;
using UnityEngine;
using UnityEngine.SceneManagement;

// QuestMdmClient 런타임 검증용 프로브.
// logcat 태그 "SDKPROBE" 로 연결 상태/LOAD_SCENE/QUIT 수신을 남기고, 화면(OnGUI)에도 표시한다.
public sealed class SdkProbe : MonoBehaviour
{
    string _last = "boot";
    int _frames;
    Transform _cube;

    void Awake()
    {
        DontDestroyOnLoad(gameObject);
        QuestMdmClient.ConnectionChanged += c => Log($"connection -> {c}");
        QuestMdmClient.QuitHandler = () => { Log("QUIT handler called -> quitting"); return true; };
        // SceneHandler 는 설정하지 않음 → 기본 SceneManager.LoadScene(index) 경로를 검증
        SceneManager.sceneLoaded += (s, m) =>
        {
            Log($"sceneLoaded name={s.name} index={s.buildIndex}");
            var go = GameObject.Find("SpinCube");
            _cube = go != null ? go.transform : null;
        };
    }

    void Start()
    {
        var go = GameObject.Find("SpinCube");
        _cube = go != null ? go.transform : null;
        Log($"start id={Application.identifier} scene={SceneManager.GetActiveScene().name} connected={QuestMdmClient.IsConnected}");
    }

    void Update()
    {
        if (_cube != null)
            _cube.Rotate(45f * Time.deltaTime, 90f * Time.deltaTime, 30f * Time.deltaTime);
        if (++_frames % 300 == 0) Log($"alive scene={SceneManager.GetActiveScene().name} connected={QuestMdmClient.IsConnected}");
    }

    void Log(string m) { _last = m; Debug.Log("SDKPROBE " + m); }

    void OnGUI()
    {
        GUI.matrix = Matrix4x4.Scale(Vector3.one * 3f);
        GUI.Label(new Rect(10, 10, 600, 140),
            $"QuestMdm SDK probe\nscene: {SceneManager.GetActiveScene().name}\ntime: {Time.realtimeSinceStartup:F1}s\nconnected: {QuestMdmClient.IsConnected}\nlast: {_last}");
    }
}
