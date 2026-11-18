using System.IO;
using UnityEditor;
using UnityEditor.Build;
using UnityEditor.SceneManagement;
using UnityEditor.XR.Management;
using UnityEditor.XR.Management.Metadata;
using UnityEngine;
using UnityEngine.SceneManagement;
using UnityEngine.XR.Management;

// QuestMdm SDK 테스트 앱 빌드.  메뉴: QuestMdm ▸ Build Android APK
// 배치: Unity.exe -batchmode -nographics -quit -projectPath <dir> -executeMethod SdkTestBuild.BuildAndroid
public static class SdkTestBuild
{
    const string PackageId = "com.questmdm.sdktest";
    const string OutApk = "Builds/sdktest.apk";

    [MenuItem("QuestMdm/Build Android APK")]
    public static void BuildAndroid()
    {
        SyncSdk();
        Directory.CreateDirectory("Assets/Scenes");
        var s0 = MakeScene("Assets/Scenes/Scene0.unity", new Color(0.1f, 0.2f, 0.6f), withProbe: true);
        var s1 = MakeScene("Assets/Scenes/Scene1.unity", new Color(0.6f, 0.15f, 0.15f), withProbe: false);

        PlayerSettings.SetApplicationIdentifier(NamedBuildTarget.Android, PackageId);
        PlayerSettings.productName = "QuestMdm SDK Test";
        PlayerSettings.Android.targetArchitectures = AndroidArchitecture.ARM64;
        PlayerSettings.SetScriptingBackend(NamedBuildTarget.Android, ScriptingImplementation.IL2CPP);
        PlayerSettings.Android.minSdkVersion = AndroidSdkVersions.AndroidApiLevel29;
        PlayerSettings.insecureHttpOption = InsecureHttpOption.AlwaysAllowed;
        // Internet Access = Require (INTERNET 권한 필수)
        PlayerSettings.Android.forceInternetPermission = true;

        EditorBuildSettings.scenes = new[]
        {
            new EditorBuildSettingsScene(s0, true),
            new EditorBuildSettingsScene(s1, true),
        };
        EditorUserBuildSettings.SwitchActiveBuildTarget(BuildTargetGroup.Android, BuildTarget.Android);
        EnableOculusXr();

        Directory.CreateDirectory("Builds");
        var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions
        {
            scenes = new[] { s0, s1 },
            locationPathName = OutApk,
            target = BuildTarget.Android,
            options = BuildOptions.Development, // logcat 에 Debug.Log 출력
        });
        Debug.Log($"[SdkTestBuild] result={report.summary.result} size={report.summary.totalSize} -> {OutApk}");
        if (Application.isBatchMode)
            EditorApplication.Exit(report.summary.result == UnityEditor.Build.Reporting.BuildResult.Succeeded ? 0 : 1);
    }

    // ../unity-sdk/QuestMdmClient.cs 를 항상 최신으로 복사 (원본 단일화)
    [InitializeOnLoadMethod]
    static void SyncSdk()
    {
        var src = Path.GetFullPath("../unity-sdk/QuestMdmClient.cs");
        var dst = "Assets/QuestMdm/QuestMdmClient.cs";
        if (!File.Exists(src)) return;
        if (!File.Exists(dst) || File.ReadAllText(src) != File.ReadAllText(dst))
        {
            Directory.CreateDirectory("Assets/QuestMdm");
            File.Copy(src, dst, true);
            AssetDatabase.Refresh();
        }
    }

    static void EnableOculusXr()
    {
        var general = XRGeneralSettingsPerBuildTarget.XRGeneralSettingsForBuildTarget(BuildTargetGroup.Android);
        if (general == null)
        {
            Directory.CreateDirectory("Assets/XR");
            var perTarget = ScriptableObject.CreateInstance<XRGeneralSettingsPerBuildTarget>();
            AssetDatabase.CreateAsset(perTarget, "Assets/XR/XRGeneralSettings.asset");
            general = ScriptableObject.CreateInstance<XRGeneralSettings>();
            general.Manager = ScriptableObject.CreateInstance<XRManagerSettings>();
            perTarget.SetSettingsForBuildTarget(BuildTargetGroup.Android, general);
            AssetDatabase.AddObjectToAsset(general, perTarget);
            AssetDatabase.AddObjectToAsset(general.Manager, perTarget);
            EditorBuildSettings.AddConfigObject(XRGeneralSettings.k_SettingsKey, perTarget, true);
        }
        general.InitManagerOnStart = true;
        XRPackageMetadataStore.AssignLoader(general.Manager, "Unity.XR.Oculus.OculusLoader", BuildTargetGroup.Android);
        EditorUtility.SetDirty(general);
        AssetDatabase.SaveAssets();
    }

    static string MakeScene(string path, Color bg, bool withProbe)
    {
        var scene = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
        var camGo = new GameObject("Main Camera") { tag = "MainCamera" };
        var cam = camGo.AddComponent<Camera>();
        cam.clearFlags = CameraClearFlags.SolidColor;
        cam.backgroundColor = bg;

        var lightGo = new GameObject("Directional Light");
        var light = lightGo.AddComponent<Light>();
        light.type = LightType.Directional;
        lightGo.transform.rotation = Quaternion.Euler(40f, -30f, 0f);

        // 360도 주변에 배치된 기준 오브젝트 (XR 헤드 트래킹 시 시점 이동 확인용)
        var cube = GameObject.CreatePrimitive(PrimitiveType.Cube);
        cube.name = "SpinCube";
        cube.transform.position = new Vector3(0f, 0f, 3.5f);

        var left = GameObject.CreatePrimitive(PrimitiveType.Sphere);
        left.transform.position = new Vector3(-3.5f, 0f, 0f);

        var right = GameObject.CreatePrimitive(PrimitiveType.Cylinder);
        right.transform.position = new Vector3(3.5f, 0f, 0f);

        var back = GameObject.CreatePrimitive(PrimitiveType.Capsule);
        back.transform.position = new Vector3(0f, 0f, -3.5f);

        if (withProbe) new GameObject("SdkProbe").AddComponent<SdkProbe>();
        EditorSceneManager.SaveScene(scene, path);
        return path;
    }
}
